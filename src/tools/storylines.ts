import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { jsonObject } from "../jsonValue.js";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { detailParam, project, projectList, truncate, type Projector } from "../detail.js";
import { apiPath } from "../apiPath.js";
import { isoDateTime } from "../inputSchemas.js";

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

// ── Projectors ────────────────────────────────────────────────────────────────

const storylineProj: Projector<Record<string, unknown>> = {
  short: (r) => ({ id: r.id, title: r.title, status: r.status }),
  medium: (r) => ({
    id: r.id,
    title: r.title,
    status: r.status,
    isLive: r.isLive,
    storylineStartDate: r.storylineStartDate,
    storylineEndDate: r.storylineEndDate,
    launchDate: r.launchDate,
    promptSummary: truncate(r.initialPrompt, 160),
  }),
};

const lineItemProj: Projector<Record<string, unknown>> = {
  short: (li) => ({ id: li.id, channel: li.channel, type: li.type, title: li.title, selected: li.selected }),
  medium: (li) => ({
    id: li.id,
    channel: li.channel,
    type: li.type,
    title: li.title,
    description: truncate(li.description, 160),
    selected: li.selected,
    automatable: li.automatable,
    targetDate: li.targetDate,
  }),
};


// ── Tool registration ─────────────────────────────────────────────────────────

export function registerStorylineTools(server: McpServer) {
  // ── List storylines ─────────────────────────────────────────────────────────
  server.tool(
    "storyline_list",
    "List the brand's storylines (marketing plans).",
    { detail: detailParam("short"), brandId: brandOpt },
    async ({ detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/storylines`);
      const raw = data != null && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const rows = Array.isArray(raw.items)
        ? (raw.items as unknown[]).filter((r): r is Record<string, unknown> => !!r && typeof r === "object")
        : [];
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({ count: rows.length, detail, nextCursor: raw.nextCursor ?? null, storylines: projectList(detail, rows, storylineProj) }),
        }],
      };
    }
  );

  // ── Create a storyline ──────────────────────────────────────────────────────
  server.tool(
    "storyline_create",
    "Create a storyline (marketing plan) for the brand from a campaign goal. 20 credits, once per storyline: covers its brief, strategy and edits. Next call storyline_clarify to gather context, then storyline_generate_brief.",
    {
      prompt: z.string().min(1).describe("Campaign goal, e.g. 'Q3 product launch for Feature X targeting SMBs'"),
      title: z.string().optional().describe("Auto-generated if omitted."),
      brandId: brandOpt,
    },
    async ({ prompt, title, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = { prompt };
      if (title !== undefined) body.title = title;
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/storylines`, body);
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── Get a storyline ─────────────────────────────────────────────────────────
  server.tool(
    "storyline_get",
    "Fetch one storyline: brief, strategy, line items, status. Full by default; detail=medium is a compact summary, short is id, title, status.",
    {
      storylineId: z.string(),
      detail: detailParam("full"),
      brandId: brandOpt,
    },
    async ({ storylineId, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/storylines/${storylineId}`);
      if (detail === "full") {
        return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
      }
      const raw = data != null && typeof data === "object" ? (data as Record<string, unknown>) : {} as Record<string, unknown>;
      const storyline = (raw.storyline != null && typeof raw.storyline === "object")
        ? (raw.storyline as Record<string, unknown>)
        : raw;
      const result = project(detail, storyline, storylineProj);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  // ── Update a storyline ──────────────────────────────────────────────────────
  server.tool(
    "storyline_update",
    "Update a storyline's title, live status or start/end/launch dates. Pass at least one.",
    {
      storylineId: z.string(),
      title: z.string().optional(),
      isLive: z.boolean().optional(),
      storylineStartDate: isoDateTime().optional().describe("ISO 8601"),
      storylineEndDate: isoDateTime().optional().describe("ISO 8601"),
      launchDate: isoDateTime().nullable().optional().describe("ISO 8601; null clears"),
      brandId: brandOpt,
    },
    async ({ storylineId, title, isLive, storylineStartDate, storylineEndDate, launchDate, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (title !== undefined) body.title = title;
      if (isLive !== undefined) body.isLive = isLive;
      if (storylineStartDate !== undefined) body.storylineStartDate = storylineStartDate;
      if (storylineEndDate !== undefined) body.storylineEndDate = storylineEndDate;
      if (launchDate !== undefined) body.launchDate = launchDate;
      const data = await api.patch<unknown>(apiPath`/api/agent/v1/brands/${id}/storylines/${storylineId}`, body);
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── Delete (archive) a storyline ────────────────────────────────────────────
  server.tool(
    "storyline_delete",
    "Archive (soft-delete) a storyline. Reversible with storyline_restore.",
    {
      storylineId: z.string(),
      confirm: z.literal(true),
      brandId: brandOpt,
    },
    async ({ storylineId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.delete<unknown>(apiPath`/api/agent/v1/brands/${id}/storylines/${storylineId}`);
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── Restore a storyline ─────────────────────────────────────────────────────
  server.tool(
    "storyline_restore",
    "Restore an archived storyline to active.",
    {
      storylineId: z.string(),
      brandId: brandOpt,
    },
    async ({ storylineId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/storylines/${storylineId}/restore`, {});
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── Clarify (intake) ────────────────────────────────────────────────────────
  server.tool(
    "storyline_clarify",
    "Storyline intake step. Returns follow-up questions or a readiness signal; call repeatedly until ready, then call storyline_generate_brief.",
    {
      storylineId: z.string(),
      userMessage: z.string().optional().describe("Answer to the last question. Omit on the first call."),
      brandId: brandOpt,
    },
    async ({ storylineId, userMessage, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (userMessage !== undefined) body.userMessage = userMessage;
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/storylines/${storylineId}/clarify`, body);
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── Generate brief (async) ──────────────────────────────────────────────────
  server.tool(
    "storyline_generate_brief",
    "Generate a storyline's marketing brief. Async (~1-3 min): returns operationId; poll get_job until state=completed. Then review with storyline_get and call storyline_confirm_brief to advance to strategy.",
    {
      storylineId: z.string(),
      brandId: brandOpt,
    },
    async ({ storylineId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/storylines/${storylineId}/brief/generate`, {});
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── Set brief (manual PUT) ──────────────────────────────────────────────────
  server.tool(
    "storyline_set_brief",
    "Replace a storyline's whole brief with your own or an edited one (from storyline_get). Then call storyline_confirm_brief to move to strategy generation.",
    {
      storylineId: z.string(),
      brief: z.object({
        positioning: z.string(),
        audience: z.array(z.string()),
        keyMessages: z.array(z.string()),
        timing: z.object({
          startDate: z.string().describe("ISO 8601 date"),
          endDate: z.string().describe("ISO 8601 date"),
          launchDate: z.string().optional().describe("ISO 8601 date"),
        }),
        proofPoints: z.array(z.string()),
        dos: z.array(z.string()).describe("Tone/style do's"),
        donts: z.array(z.string()).describe("Tone/style don'ts"),
        toneNotes: z.string(),
        links: z.array(z.object({
          label: z.string(),
          url: z.string(),
        })).describe("Reference links"),
      }).describe("Full brief; replaces the current one."),
      expectedVersion: z.number().int().min(0).describe("Current brief version; 0 when setting from scratch"),
      brandId: brandOpt,
    },
    async ({ storylineId, brief, expectedVersion, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.put<unknown>(apiPath`/api/agent/v1/brands/${id}/storylines/${storylineId}/brief`, { brief, expectedVersion });
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── AI-edit brief ───────────────────────────────────────────────────────────
  server.tool(
    "storyline_edit_brief",
    "AI edit of the storyline's current brief from a plain-language instruction, e.g. 'Make the tone more casual' or 'Add a proof point about our 99% uptime SLA'.",
    {
      storylineId: z.string(),
      instruction: z.string().min(1).describe("Edit instruction."),
      expectedVersion: z.number().int().min(0).optional().describe("Optimistic-concurrency version; omit to skip the check."),
      brandId: brandOpt,
    },
    async ({ storylineId, instruction, expectedVersion, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = { instruction };
      if (expectedVersion !== undefined) body.expectedVersion = expectedVersion;
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/storylines/${storylineId}/brief/ai-edit`, body);
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── Confirm brief ───────────────────────────────────────────────────────────
  server.tool(
    "storyline_confirm_brief",
    "Lock a storyline's brief and move to the strategy phase. Then call storyline_generate_strategy.",
    {
      storylineId: z.string(),
      brandId: brandOpt,
    },
    async ({ storylineId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/storylines/${storylineId}/brief/confirm`, {});
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── Get strategy ────────────────────────────────────────────────────────────
  server.tool(
    "storyline_get_strategy",
    "Fetch a storyline's strategy and line items. Full by default; detail=medium is a compact summary, short is id, status and item count.",
    {
      storylineId: z.string(),
      detail: detailParam("full"),
      brandId: brandOpt,
    },
    async ({ storylineId, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/storylines/${storylineId}/strategy`);
      if (detail === "full") {
        return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
      }
      const raw = data != null && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const lineItems = Array.isArray(raw.lineItems)
        ? (raw.lineItems as unknown[]).filter((li): li is Record<string, unknown> => !!li && typeof li === "object")
        : [];
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            detail,
            lineItemCount: lineItems.length,
            lineItems: projectList(detail, lineItems, lineItemProj),
          }),
        }],
      };
    }
  );

  // ── Generate strategy (async) ───────────────────────────────────────────────
  server.tool(
    "storyline_generate_strategy",
    "Generate strategy and line items from the storyline's confirmed brief. Async (~2-5 min): returns operationId; poll get_job until completed. Then review with storyline_get_strategy; optionally edit with storyline_edit_strategy or add/remove line items.",
    {
      storylineId: z.string(),
      brandId: brandOpt,
    },
    async ({ storylineId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/storylines/${storylineId}/strategy/generate`, {});
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── AI-edit strategy ────────────────────────────────────────────────────────
  server.tool(
    "storyline_edit_strategy",
    "AI edit of a storyline's current strategy from a natural-language instruction, e.g. 'Add a LinkedIn video post for launch week'.",
    {
      storylineId: z.string(),
      instruction: z.string().min(1).describe("What to change in the strategy and/or line items."),
      brandId: brandOpt,
    },
    async ({ storylineId, instruction, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/storylines/${storylineId}/strategy/ai-edit`, { instruction });
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── Estimate credits (read-only dry-run) ────────────────────────────────────
  server.tool(
    "storyline_estimate",
    "Dry run: estimate the credits to execute a storyline without running it. Use before storyline_execute to get the user's approval of the cost.",
    {
      storylineId: z.string(),
      brandId: brandOpt,
    },
    async ({ storylineId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/storylines/${storylineId}/estimate`, {});
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── Add a line item ─────────────────────────────────────────────────────────
  server.tool(
    "storyline_add_line_item",
    "Add a deliverable (line item) to a storyline's strategy.",
    {
      storylineId: z.string(),
      channel: z.string().min(1).describe("e.g. 'linkedin', 'twitter', 'blog', 'email'"),
      type: z.string().min(1).describe("e.g. 'post', 'article', 'newsletter', 'video'"),
      title: z.string().min(1),
      description: z.string().min(1).describe("What the piece should achieve or cover"),
      targetDate: z.string().optional().describe("ISO 8601"),
      automatable: z.boolean().optional().describe("Whether PostKing can auto-generate it (server decides if omitted)"),
      config: jsonObject.describe("Channel/type settings; {} if none"),
      brandId: brandOpt,
    },
    async ({ storylineId, channel, type, title, description, targetDate, automatable, config, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = { channel, type, title, description, config };
      if (targetDate !== undefined) body.targetDate = targetDate;
      if (automatable !== undefined) body.automatable = automatable;
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/storylines/${storylineId}/line-items`, body);
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── Update a line item ──────────────────────────────────────────────────────
  server.tool(
    "storyline_update_line_item",
    "Update a storyline line item. Pass only fields to change.",
    {
      storylineId: z.string(),
      itemId: z.string().describe("From storyline_get_strategy."),
      selected: z.boolean().optional().describe("Include/exclude from execution."),
      title: z.string().optional(),
      description: z.string().optional(),
      targetDate: z.string().optional().describe("Publish date, ISO 8601."),
      config: jsonObject.optional().describe("Replaces the channel/type-specific config."),
      brandId: brandOpt,
    },
    async ({ storylineId, itemId, selected, title, description, targetDate, config, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (selected !== undefined) body.selected = selected;
      if (title !== undefined) body.title = title;
      if (description !== undefined) body.description = description;
      if (targetDate !== undefined) body.targetDate = targetDate;
      if (config !== undefined) body.config = config;
      const data = await api.patch<unknown>(apiPath`/api/agent/v1/brands/${id}/storylines/${storylineId}/line-items/${itemId}`, body);
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── Delete a line item ──────────────────────────────────────────────────────
  server.tool(
    "storyline_delete_line_item",
    "Permanently delete a line item from a storyline's strategy.",
    {
      storylineId: z.string(),
      itemId: z.string(),
      confirm: z.literal(true),
      brandId: brandOpt,
    },
    async ({ storylineId, itemId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.delete<unknown>(apiPath`/api/agent/v1/brands/${id}/storylines/${storylineId}/line-items/${itemId}`);
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── Regenerate a line item (async) ──────────────────────────────────────────
  server.tool(
    "storyline_regenerate_line_item",
    "Regenerate one storyline line item's content draft. Async (~1-3 min): returns operationId; poll get_job until state=completed.",
    {
      storylineId: z.string(),
      itemId: z.string(),
      brandId: brandOpt,
    },
    async ({ storylineId, itemId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/storylines/${storylineId}/line-items/${itemId}/regenerate`, {});
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── Execute storyline (async) ───────────────────────────────────────────────
  server.tool(
    "storyline_execute",
    "Generate content drafts for all selected line items of a storyline. Costs credits: call storyline_estimate first to show the cost. Async (~3-8 min): returns operationId; poll get_job until completed.",
    {
      storylineId: z.string(),
      brandId: brandOpt,
    },
    async ({ storylineId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/storylines/${storylineId}/execute`, {});
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );
}
