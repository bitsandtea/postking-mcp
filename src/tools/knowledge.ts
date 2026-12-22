import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { detailParam, project, projectList, truncate, type Projector } from "../detail.js";
import { apiPath, apiQuery } from "../apiPath.js";

/**
 * Knowledge Base tools.
 *
 * Canonical agent flow (see `manage_knowledge_base` guided prompt):
 *   1. Browse   → knowledge_list
 *   2. Inspect  → knowledge_get
 *   3. Add      → knowledge_create (async; poll get_job until state=completed)
 *   4. Edit     → knowledge_update (sync for minor edits; async w/ get_job when content changed significantly)
 *   5. Retire   → knowledge_delete (soft-delete; item no longer appears in list)
 *
 * Read-only tools: knowledge_list, knowledge_get.
 * Write tools:     knowledge_create, knowledge_update, knowledge_delete.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

// ── Projectors ────────────────────────────────────────────────────────────────

const kbProj: Projector<Record<string, unknown>> = {
  short: (r) => ({ id: r.id, name: r.name, contentType: r.contentType }),
  medium: (r) => ({
    id: r.id,
    name: r.name,
    contentType: r.contentType,
    isGlobal: r.isGlobal,
    tags: r.tags,
    summary: truncate(r.description as unknown, 160),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  }),
};

// ── Tool registration ─────────────────────────────────────────────────────────

export function registerKnowledgeTools(server: McpServer) {
  // ── knowledge_list ───────────────────────────────────────────────────────────
  server.tool(
    "knowledge_list",
    "List the brand's knowledge-base items.",
    {
      tag: z.string().optional().describe("Exact match."),
      activeOnly: z.boolean().optional().describe("Only non-deleted items. Default true."),
      global: z.boolean().optional().describe("Only account-wide items."),
      detail: detailParam("short"),
      brandId: brandOpt,
    },
    async ({ tag, activeOnly, global, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const qs = new URLSearchParams();
      if (tag) qs.set("tag", tag);
      if (activeOnly !== undefined) qs.set("active", String(activeOnly));
      if (global !== undefined) qs.set("global", String(global));
      const suffix = apiQuery(qs);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/knowledge${suffix}`);
      // Defensive: agent-v1 may return { items: [...] } or a raw array (inner route returns array).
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
              items: projectList(detail, rows, kbProj),
            }),
          },
        ],
      };
    }
  );

  // ── knowledge_create ─────────────────────────────────────────────────────────
  server.tool(
    "knowledge_create",
    "Create a knowledge-base item for the brand. Async (~15-30s): returns {operationId, status}; poll get_job until completed.",
    {
      name: z.string().min(1).describe("e.g. 'Brand Voice Guidelines'."),
      description: z.string().optional().describe("Short description. Auto-generated if omitted."),
      contentType: z.enum(["text", "json"]).describe("text = prose/markdown."),
      content: z.string().min(1).describe("Full body. Must be a valid JSON string when contentType=json."),
      tags: z.array(z.string()).optional().describe("e.g. ['brand','voice']. Auto-generated if omitted."),
      isGlobal: z.boolean().optional().describe("Not available: every item belongs to one brand. Leave unset."),
      humanize: z
        .boolean()
        .optional()
        .describe(
          "Run the anti-slop pass on content before saving. No credit cost, adds a few seconds."
        ),
      brandId: brandOpt,
    },
    async ({ name, description, contentType, content, tags, isGlobal, humanize, brandId }) => {
      if (isGlobal) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                error: "account_wide_not_available",
                message: "Knowledge items belong to one brand and cannot be shared account-wide. Nothing was saved.",
                hint: "Retry without isGlobal. To use it for another brand, create it there too.",
              }),
            },
          ],
          isError: true,
        };
      }
      // Client-side JSON validation for contentType='json' — guidance before hitting the API.
      if (contentType === "json") {
        try {
          JSON.parse(content);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  error: "invalid_json",
                  message: `content is not valid JSON: ${msg}`,
                  hint: "Fix the JSON and retry. Use contentType='text' if you want to store raw text.",
                }),
              },
            ],
          };
        }
      }
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = { name, contentType, content };
      if (description !== undefined) body.description = description;
      if (tags !== undefined) body.tags = tags;
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/knowledge`, body);
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── knowledge_get ────────────────────────────────────────────────────────────
  server.tool(
    "knowledge_get",
    "Fetch one knowledge-base item. Only detail=full includes the content body; medium adds tags, summary and timestamps.",
    {
      itemId: z.string().describe("Knowledge-base item ID."),
      detail: detailParam("full"),
      brandId: brandOpt,
    },
    async ({ itemId, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/knowledge/${itemId}`);
      const row = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(project(detail, row, kbProj)),
          },
        ],
      };
    }
  );

  // ── knowledge_update ─────────────────────────────────────────────────────────
  server.tool(
    "knowledge_update",
    "Update a knowledge-base item. Minor edits (name, tags, description) return the item. Significant content changes queue description regeneration and return operationId: poll get_job until completed (~15-30s).",
    {
      itemId: z.string(),
      name: z.string().min(1).optional(),
      description: z.string().nullable().optional().describe("null clears."),
      contentType: z.enum(["text", "json"]).optional().describe("Must match the content body."),
      content: z.string().min(1).optional().describe("Must be valid JSON if contentType (new or existing) is json."),
      tags: z.array(z.string()).optional().describe("Replaces all tags; [] clears."),
      brandId: brandOpt,
    },
    async ({ itemId, name, description, contentType, content, tags, brandId }) => {
      // Client-side JSON validation when content is being updated with json contentType.
      if (content && contentType === "json") {
        try {
          JSON.parse(content);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  error: "invalid_json",
                  message: `content is not valid JSON: ${msg}`,
                  hint: "Fix the JSON and retry.",
                }),
              },
            ],
          };
        }
      }
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (name !== undefined) body.name = name;
      if (description !== undefined) body.description = description;
      if (contentType !== undefined) body.contentType = contentType;
      if (content !== undefined) body.content = content;
      if (tags !== undefined) body.tags = tags;
      const data = await api.patch<unknown>(apiPath`/api/agent/v1/brands/${id}/knowledge/${itemId}`, body);
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── knowledge_delete ─────────────────────────────────────────────────────────
  server.tool(
    "knowledge_delete",
    "Soft-delete a knowledge-base item; it leaves knowledge_list. Can't be undone via the API.",
    {
      itemId: z.string().describe("Knowledge-base item ID."),
      brandId: brandOpt,
    },
    async ({ itemId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.delete<unknown>(apiPath`/api/agent/v1/brands/${id}/knowledge/${itemId}`);
      return { content: [{ type: "text" as const, text: JSON.stringify(data ?? { ok: true }) }] };
    }
  );
}
