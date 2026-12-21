import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../../client.js";
import { requireBrandId } from "../../state.js";
import { detailParam, project, projectList, type Projector } from "../../detail.js";
import { brandDashboardUrl } from "../../links.js";
import { apiPath, apiQuery } from "../../apiPath.js";

/**
 * SEO / GEO flow — content roadmap (blog topics queued for writing) CRUD + stats.
 *
 * Step 6 of the canonical flow (see prompts.ts `seo_end_to_end` for the source
 * of truth): cluster → roadmap. See src/tools/seo/index.ts for the full flow doc
 * comment.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

interface CompactRoadmapItem {
  id: string;
  title: string;
  status: string;
  type: string | null;
  priority: string | number | null;
  primaryKeywords: string[];
  clusterId: string | null;
  /** 148 search-data fields — present only when the item has them. */
  searchEvidence?: { impressions: number | null; position: number | null; bucket: string | null };
  refreshPageUrl?: string;
  hiddenReason?: string;
  userOverride?: Record<string, unknown>;
  /** Brief queue state: none = no brief yet (seo_roadmap_create_brief). */
  brief?: { briefId: string | null; status: string; operationId: string | null; error: string | null };
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v != null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function projectRoadmapItem(item: Record<string, unknown>): CompactRoadmapItem {
  const primaryKeywords = Array.isArray(item.primaryKeywords)
    ? (item.primaryKeywords as unknown[]).filter((k): k is string => typeof k === "string").slice(0, 5)
    : [];
  const cluster = asObj(item.cluster);
  const meta = asObj(item.metadata);
  const evidence = asObj(meta?.searchEvidence);
  const refresh = asObj(meta?.refresh);
  const override = asObj(meta?.userOverride);
  const briefState = asObj(item.brief);
  const num = (v: unknown) => (typeof v === "number" ? v : null);
  return {
    id: String(item.id ?? ""),
    title: String(item.title ?? ""),
    status: String(item.status ?? ""),
    type: typeof item.itemType === "string" ? item.itemType : typeof item.type === "string" ? item.type : null,
    priority: typeof item.priority === "string" || typeof item.priority === "number" ? item.priority : null,
    primaryKeywords,
    clusterId: item.clusterId != null ? String(item.clusterId) : cluster?.id != null ? String(cluster.id) : null,
    ...(evidence
      ? { searchEvidence: { impressions: num(evidence.impressions), position: num(evidence.position), bucket: typeof evidence.bucket === "string" ? evidence.bucket : null } }
      : {}),
    ...(typeof refresh?.pageUrl === "string" ? { refreshPageUrl: refresh.pageUrl } : {}),
    ...(typeof meta?.hiddenReason === "string" ? { hiddenReason: meta.hiddenReason } : {}),
    ...(override ? { userOverride: override } : {}),
    ...(briefState
      ? {
          brief: {
            briefId: briefState.briefId != null ? String(briefState.briefId) : null,
            status: String(briefState.status ?? "none"),
            operationId: briefState.operationId != null ? String(briefState.operationId) : null,
            error: briefState.error != null ? String(briefState.error) : null,
          },
        }
      : {}),
  };
}

const roadmapItemProj: Projector<Record<string, unknown>> = {
  short: (item) => ({ id: String(item.id ?? ""), title: String(item.title ?? ""), status: String(item.status ?? "") }),
  medium: projectRoadmapItem,
};

const getRoadmapItemProj: Projector<Record<string, unknown>> = {
  short: (item) => ({
    id: String(item.id ?? ""),
    title: String(item.title ?? ""),
    status: String(item.status ?? ""),
  }),
  medium: (item) => {
    const primaryKeywords = Array.isArray(item.primaryKeywords)
      ? (item.primaryKeywords as unknown[]).filter((k): k is string => typeof k === "string").slice(0, 5)
      : [];
    return {
      id: String(item.id ?? ""),
      title: String(item.title ?? ""),
      status: String(item.status ?? ""),
      primaryKeywords,
      clusterId: item.clusterId != null ? String(item.clusterId) : null,
    };
  },
};

export function registerSeoRoadmapTools(server: McpServer) {
  // ── 6. Generate roadmap ───────────────────────────────────────────────────
  server.tool(
    "seo_generate_roadmap",
    [
      "Step 6. Turn one or more clusters into a prioritized content roadmap of blog articles to write.",
      "Pass `clusterId` (single) or `clusterIds` (array of cluster IDs from seo_list_clusters) — omit both to roadmap all clusters.",
      "After this, call seo_write_article.",
      "Pass `languageCode` to scope brief generation to one language when clusterIds is omitted or spans more than one cluster — ignored for a single explicit clusterId, whose own language wins. Omit to use the brand's first configured SEO market language. This WRITES brief/roadmap rows stamped with that language — get it wrong and you mis-stamp them, not just filter a read.",
    ].join(" "),
    {
      clusterId: z
        .string()
        .optional()
        .describe("Single cluster ID from seo_list_clusters (convenience for one cluster)"),
      clusterIds: z
        .array(z.string())
        .optional()
        .describe("Array of cluster IDs from seo_list_clusters"),
      languageCode: z
        .string()
        .optional()
        .describe(
          "DataForSEO-vocabulary language code scoping brief generation to one language, when clusterIds is omitted or spans more than one cluster (ignored for a single explicit clusterId — re-derived from that cluster's own language). Omit to use the brand's first configured SEO market language."
        ),
      brandId: brandOpt,
    },
    async ({ clusterId, clusterIds, languageCode, brandId }) => {
      const id = requireBrandId(brandId);
      const merged = [
        ...(clusterIds ?? []),
        ...(clusterId ? [clusterId] : []),
      ];
      const body: Record<string, unknown> = {};
      if (merged.length > 0) body.clusterIds = merged;
      if (languageCode !== undefined) body.languageCode = languageCode;
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/roadmap/generate`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  server.tool(
    "seo_list_roadmap",
    [
      "List roadmap items (blog topics queued for writing).",
      "Ignored (hidden) items are left out unless you pass status=\"ignored\" - use that to see what the search-data reconcile hid as already covered, or what was dismissed (hiddenReason says why; call seo_roadmap_edit action=restore to bring one back).",
      "type=\"refresh\" lists items that rewrite an EXISTING page that ranks poorly for real search queries (they overwrite that article in place).",
      "Returns short detail by default: {id, title, status} per item.",
      "Use detail=\"medium\" for the compact summary (type, priority, primaryKeywords, clusterId, brief {briefId, status, operationId, error}, and when present searchEvidence, refreshPageUrl, hiddenReason, userOverride) or detail=\"full\" for raw objects (metadata.searchEvidence, metadata.refresh with queries + answerQuestions, metadata.hiddenReason, metadata.userOverride).",
      "Call seo_roadmap_get with detail=\"full\" for a single item's complete detail.",
    ].join(" "),
    {
      status: z
        .enum(["suggested", "in_progress", "completed", "ignored"])
        .optional()
        .describe("Filter by status. Omit for everything except ignored items."),
      type: z
        .enum(["blog_article", "side_page", "tool", "refresh"])
        .optional()
        .describe("Filter by item type. \"refresh\" = rewrite of an existing page."),
      priority: z.enum(["high", "medium", "low"]).optional().describe("Filter by priority"),
      clusterId: z.string().optional().describe("Filter to one cluster ID from seo_list_clusters"),
      detail: detailParam("short"),
      brandId: brandOpt,
    },
    async ({ status, type, priority, clusterId, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const params = new URLSearchParams();
      if (status) params.set("status", status);
      if (type) params.set("type", type);
      if (priority) params.set("priority", priority);
      if (clusterId) params.set("clusterId", clusterId);
      const query = params.toString();
      const qs = apiQuery(query);
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/roadmap${qs}`
      );
      const raw = data != null && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const rawItems = Array.isArray(raw.items) ? raw.items
        : Array.isArray(raw.roadmapItems) ? raw.roadmapItems
        : Array.isArray(data) ? data
        : [];
      const rows = rawItems.filter((item): item is Record<string, unknown> => item != null && typeof item === "object");
      const items = projectList(detail, rows, roadmapItemProj);
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({ count: rows.length, detail, items, dashboardUrl: brandDashboardUrl(id, "seo_briefs") }),
        }],
      };
    }
  );

  // ── Roadmap item — view ───────────────────────────────────────────────────
  server.tool(
    "seo_roadmap_get",
    [
      "View a single roadmap item by ID.",
      "Returns full detail by default (raw object). Use detail=\"medium\" for {id, title, status, primaryKeywords, clusterId} or detail=\"short\" for {id, title, status}.",
    ].join(" "),
    {
      itemId: z.string().describe("Roadmap item ID from seo_list_roadmap"),
      detail: detailParam("full"),
      brandId: brandOpt,
    },
    async ({ itemId, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/roadmap/${itemId}`
      );
      const raw = data != null && typeof data === "object" ? (data as Record<string, unknown>) : {} as Record<string, unknown>;
      const result = project(detail, raw, getRoadmapItemProj);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  // ── Roadmap item — edit ───────────────────────────────────────────────────
  server.tool(
    "seo_roadmap_edit",
    [
      "Edit a roadmap item's status or override the search-data reconcile. Pass EITHER `action` (a shortcut) OR `status` directly — the server requires at least one.",
      "`action` shortcuts: \"ignore\" (dismiss the suggestion, status -> ignored, stamps ignoredAt), \"restore\" (ONLY for hidden/ignored items: returns 409 on any other status, so completed work is never reopened; status -> suggested, clears ignoredAt; if the reconcile had hidden it as already covered it also stays visible on later reconcile runs), \"start\" (status -> in_progress, clears ignoredAt/completedAt), \"complete\" (status -> completed, stamps completedAt).",
      "Sticky overrides the weekly reconcile always respects: \"pin\" (suggested items only: the reconcile will not re-rank it), \"unpin\" (let it re-rank again), \"remove\" (hide it and never re-create it - use for a keyword or topic the user does not want).",
      "\"start\" on a type=\"refresh\" item now CREATES A REFRESH BRIEF (it does not rewrite anything yet): same as seo_roadmap_create_brief. Poll get_job on the returned operationId, review the brief with seo_get_brief (kind=\"refresh\", changes[]), then approve it with seo_approve_briefs - THAT approval rewrites the existing article in place (blog articles only). Confirm with the user before approving.",
      "There is no title or priority field on this endpoint — the roadmap item's title and priority cannot be edited via this tool (or the underlying server route at all).",
    ].join(" "),
    {
      itemId: z.string().describe("Roadmap item ID from seo_list_roadmap"),
      action: z
        .enum(["ignore", "restore", "start", "complete", "pin", "unpin", "remove"])
        .optional()
        .describe("Shortcut: ignore -> ignored, restore -> suggested (hidden/ignored items only, else 409; stays visible), start -> in_progress (a refresh item: rewrites its page, returns operationId), complete -> completed, pin/unpin -> freeze/unfreeze the item's rank, remove -> hide permanently."),
      status: z
        .enum(["suggested", "in_progress", "completed", "ignored"])
        .optional()
        .describe("Set the status directly. Omit if using `action` instead."),
      brandId: brandOpt,
    },
    async ({ itemId, action, status, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (action !== undefined) body.action = action;
      if (status !== undefined) body.status = status;
      const data = await api.patch<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/roadmap/${itemId}`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Roadmap item — create brief ───────────────────────────────────────────
  server.tool(
    "seo_roadmap_create_brief",
    [
      "Create the brief for ONE roadmap item (the Plan tab's \"Create brief\" button). Idempotent: if the item already has a brief it returns outcome \"exists\" with that briefId. If the item's last brief FAILED (brief.status \"failed\", brief.error says why), calling this again retries it (outcome \"started\").",
      "For a normal item this drafts a new-article brief. For a type=\"refresh\" item it drafts a REFRESH brief for the existing page (kind=\"refresh\", with a proposed changes[] edit plan).",
      "Returns {briefId, operationId, outcome: \"started\" | \"exists\"}. When started, poll get_job(operationId) until completed, then read it with seo_get_brief and (optionally) refine it with seo_edit_brief.",
      "Nothing is written or rewritten until the brief is approved with seo_approve_briefs. Approving a refresh brief overwrites the existing article in place - confirm with the user first.",
      "Find items with seo_list_roadmap (brief.status \"none\" = no brief yet).",
      "Pass `type: \"side_page\"` + `pageType` (feature | how_to | use_case) to plan a researched side page for the item instead of an article (optional `key` = page URL path); approving that brief writes the side page on the brand's landing page (article credits).",
    ].join(" "),
    {
      itemId: z.string().describe("Roadmap item ID from seo_list_roadmap"),
      type: z
        .enum(["side_page"])
        .optional()
        .describe("Optional. \"side_page\" = build a feature / how-to / use-case side page brief for this item (requires pageType). Omit for the item's own brief type."),
      pageType: z
        .enum(["feature", "how_to", "use_case"])
        .optional()
        .describe("With type \"side_page\" (required there): feature = one feature or service; how_to = step-by-step guide; use_case = one kind of customer and their jobs."),
      key: z
        .string()
        .min(1)
        .optional()
        .describe("With type \"side_page\": the page URL path, e.g. \"features/scheduler\". Omitted = derived from the item keyword."),
      brandId: brandOpt,
    },
    async ({ itemId, type, pageType, key, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (type !== undefined) body.type = type;
      if (pageType !== undefined) body.pageType = pageType;
      if (key !== undefined) body.key = key;
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/seo/roadmap/${itemId}/brief`, body);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Roadmap item — delete ─────────────────────────────────────────────────
  server.tool(
    "seo_roadmap_delete",
    "Permanently delete a roadmap item. Pass confirm: true to proceed — this is irreversible.",
    {
      itemId: z.string().describe("Roadmap item ID to delete"),
      confirm: z.literal(true).describe("Must be true to confirm deletion"),
      brandId: brandOpt,
    },
    async ({ itemId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.delete<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/roadmap/${itemId}`
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── 10. Roadmap stats ─────────────────────────────────────────────────────
  server.tool(
    "seo_roadmap_stats",
    "Progress stats for the content roadmap (completed, in-progress, suggested counts).",
    { brandId: brandOpt },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/roadmap/stats`
      );
      const dashboardUrl = brandDashboardUrl(id, "seo_briefs");
      return { content: [{ type: "text" as const, text: JSON.stringify({ ...((data != null && typeof data === "object") ? data as Record<string, unknown> : { data }), dashboardUrl }, null, 2) }] };
    }
  );
}
