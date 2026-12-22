import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { detailParam, project, projectList, truncate, type Projector } from "../detail.js";
import { apiPath, apiQuery } from "../apiPath.js";

/**
 * Brand Truth tools.
 *
 * Brand truths are atomic, durable facts/observations about a brand (hard facts,
 * audience truths, strategy notes, negative space, content insights, topics) that
 * PostKing mines from free-form text and reuses to ground generation.
 *
 * Canonical agent flow:
 *   1. Browse   → brand_truth_list
 *   2. Inspect  → brand_truth_get
 *   3. Add      → brand_truth_create (describe facts in plain language; an LLM
 *                 extraction pipeline decides which atomic truths to keep/skip)
 *   4. Correct  → brand_truth_update (LLM-mediated: describe a correction in
 *                 plain language, or toggle pinned; PostKing's own model
 *                 decides whether/how to rewrite the entry's content)
 *   5. Reject   → brand_truth_delete (SOFT delete — keeps the row with
 *                 deletedAt set AND records rejection memory so the system
 *                 stops re-suggesting that fact)
 *   6. Undo     → brand_truth_restore (clears deletedAt and the rejection
 *                 memory brand_truth_delete recorded)
 *
 * Read-only tools: brand_truth_list, brand_truth_get.
 * Write tools:     brand_truth_create, brand_truth_update,
 *                   brand_truth_delete, brand_truth_restore.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

// Taxonomy enums (shared between list filters and direct edits). The taxonomy is
// owned by PostKing's extraction pipeline — callers do NOT pre-classify on create.
const TRUTH_TYPES = [
  "hard_fact",
  "audience_truth",
  "strategy_note",
  "negative_space",
  "content_insight",
  "topic",
] as const;

const PERSONA_SCOPES = ["personal", "professional", "both"] as const;

// ── Projectors ────────────────────────────────────────────────────────────────

const truthProj: Projector<Record<string, unknown>> = {
  short: (r) => ({ id: r.id, name: r.name, type: r.type, pinned: r.pinned, deletedAt: r.deletedAt ?? null }),
  medium: (r) => ({
    id: r.id,
    name: r.name,
    type: r.type,
    personaScope: r.personaScope,
    pinned: r.pinned,
    tags: r.tags,
    summary: truncate(r.description as unknown, 160),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    deletedAt: r.deletedAt ?? null,
  }),
};

// ── Tool registration ─────────────────────────────────────────────────────────

export function registerBrandTruthTools(server: McpServer) {
  // ── brand_truth_list ─────────────────────────────────────────────────────────
  server.tool(
    "brand_truth_list",
    "List the brand's brand truths (atomic facts that ground generation). Soft-deleted ones (brand_truth_delete) are hidden unless includeDeleted; restore with brand_truth_restore.",
    {
      type: z.enum(TRUTH_TYPES).optional(),
      query: z.string().optional().describe("Free-text search of name/content."),
      personaScope: z.enum(PERSONA_SCOPES).optional(),
      tags: z
        .union([z.array(z.string()), z.string()])
        .optional()
        .describe("Array or comma-separated string, e.g. 'pricing,tone'."),
      limit: z.number().int().min(1).max(200).optional(),
      includeDeleted: z.boolean().optional().describe("Also return soft-deleted truths (deletedAt non-null). Default false."),
      detail: detailParam("short"),
      brandId: brandOpt,
    },
    async ({ type, query, personaScope, tags, limit, includeDeleted, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const qs = new URLSearchParams();
      if (type) qs.set("type", type);
      if (query) qs.set("query", query);
      if (personaScope) qs.set("personaScope", personaScope);
      if (tags !== undefined) {
        const csv = Array.isArray(tags) ? tags.join(",") : tags;
        if (csv) qs.set("tags", csv);
      }
      if (limit !== undefined) qs.set("limit", String(limit));
      if (includeDeleted) qs.set("includeDeleted", "true");
      const suffix = apiQuery(qs);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/brand-truth${suffix}`);
      // Defensive: endpoint returns { items: [...] }, but tolerate a raw array too.
      const rows: Record<string, unknown>[] = Array.isArray(data)
        ? (data as unknown[]).filter((r): r is Record<string, unknown> => !!r && typeof r === "object")
        : (() => {
            const raw = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
            return Array.isArray(raw.items)
              ? (raw.items as unknown[]).filter((r): r is Record<string, unknown> => !!r && typeof r === "object")
              : [];
          })();
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              count: rows.length,
              detail,
              items: projectList(detail, rows, truthProj),
            }),
          },
        ],
      };
    }
  );

  // ── brand_truth_get ──────────────────────────────────────────────────────────
  server.tool(
    "brand_truth_get",
    "Fetch one brand truth by id. Full by default, including the content body.",
    {
      id: z.string().describe("Brand truth id"),
      detail: detailParam("full"),
      brandId: brandOpt,
    },
    async ({ id: entryId, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/brand-truth/${entryId}`);
      // Tolerate either a bare entry or an { entry } envelope.
      const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const row =
        obj.entry && typeof obj.entry === "object" ? (obj.entry as Record<string, unknown>) : obj;
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(project(detail, row, truthProj)),
          },
        ],
      };
    }
  );

  // ── brand_truth_create ─────────────────────────────────────────────────────────
  server.tool(
    "brand_truth_create",
    "Capture brand truths from plain prose describing facts about the brand. Don't pre-classify or format: the server extracts atomic truths and skips duplicates, vague or previously rejected ones. Returns { addedCount, skippedCount, added, skipped }. Review both: added is what was stored, skipped gives each rejected quote with the reason it didn't make it in.",
    {
      text: z
        .string()
        .min(1)
        .max(8000)
        .describe(
          "Plain prose facts/observations."
        ),
      brandId: brandOpt,
    },
    async ({ text, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/brand-truth`, { text });
      const raw = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const added = Array.isArray(raw.added) ? raw.added : [];
      const skipped = Array.isArray(raw.skipped) ? raw.skipped : [];
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              addedCount: added.length,
              skippedCount: skipped.length,
              added,
              skipped,
              note:
                "PostKing's extraction pipeline decided which atomic brand truths to store. 'added' were persisted; each 'skipped' entry includes a reason (e.g. duplicate, too vague, or previously rejected). Use brand_truth_update to refine a stored truth, or brand_truth_delete to remove one and stop re-suggestion.",
            }),
          },
        ],
      };
    }
  );

  // ── brand_truth_update ─────────────────────────────────────────────────────────
  server.tool(
    "brand_truth_update",
    "Correct or pin/unpin one brand truth. You can't set its fields directly: describe the change in correction and PostKing's model rewrites the entry. It may refuse ({applied:false, reason}) if off-topic, speculative, marketing fluff, contradicted by evidence or a no-op. Pass correction and/or pinned (correction applied first). For a new fact use brand_truth_create.",
    {
      id: z.string().describe("Brand truth id."),
      correction: z
        .string()
        .min(1)
        .max(2000)
        .optional()
        .describe(
          "Plain-language change for this entry, e.g. 'pricing is $49 not $39'."
        ),
      pinned: z.boolean().optional().describe("Direct toggle; never refused."),
      brandId: brandOpt,
    },
    async ({ id: entryId, correction, pinned, brandId }) => {
      if (correction === undefined && pinned === undefined) {
        throw new Error("Pass at least one of `correction` or `pinned`.");
      }
      const id = requireBrandId(brandId);
      const result: Record<string, unknown> = {};

      if (correction !== undefined) {
        const data = await api.post<unknown>(
          apiPath`/api/agent/v1/brands/${id}/brand-truth/${entryId}/revise`,
          { correction }
        );
        const raw = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
        result.applied = raw.applied ?? false;
        if (raw.entry !== undefined) result.entry = raw.entry;
        if (raw.changed !== undefined) result.changed = raw.changed;
        if (raw.reason !== undefined) result.reason = raw.reason;
      }

      if (pinned !== undefined) {
        const data = await api.patch<unknown>(apiPath`/api/agent/v1/brands/${id}/brand-truth/${entryId}`, { pinned });
        const raw = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
        if (raw.entry !== undefined) result.entry = raw.entry;
        if (result.applied === undefined) result.applied = true;
        result.pinned = pinned;
      }

      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  // ── brand_truth_delete ─────────────────────────────────────────────────────────
  server.tool(
    "brand_truth_delete",
    "Soft-delete a brand truth: hidden from brand_truth_list/get (unless includeDeleted: true), no longer grounds generation, and PostKing stops re-suggesting that fact in later extractions. Use deliberately. brand_truth_restore undoes both.",
    {
      id: z.string().describe("Brand truth entry ID"),
      brandId: brandOpt,
    },
    async ({ id: entryId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.delete<unknown>(apiPath`/api/agent/v1/brands/${id}/brand-truth/${entryId}`);
      return { content: [{ type: "text" as const, text: JSON.stringify(data ?? { ok: true }) }] };
    }
  );

  // ── brand_truth_restore ────────────────────────────────────────────────────────
  server.tool(
    "brand_truth_restore",
    "Undo brand_truth_delete. The entry grounds generation again and is no longer suppressed from future extractions.",
    {
      id: z.string().describe("Entry id; find deleted ones with brand_truth_list(includeDeleted: true)."),
      brandId: brandOpt,
    },
    async ({ id: entryId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/brand-truth/${entryId}/restore`, {});
      const raw = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
      return { content: [{ type: "text" as const, text: JSON.stringify(raw.entry ?? raw) }] };
    }
  );
}
