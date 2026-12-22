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
    "Step 6. Turn clusters into a prioritized roadmap of blog articles. Writes brief/roadmap rows. Omit clusterId and clusterIds to roadmap all clusters. Then call seo_write_article.",
    {
      clusterId: z
        .string()
        .optional()
        .describe("One cluster, from seo_list_clusters."),
      clusterIds: z
        .array(z.string())
        .optional()
        .describe("From seo_list_clusters."),
      languageCode: z
        .string()
        .optional()
        .describe(
          "DataForSEO language code. Sets the language briefs are written and stamped in when clusterIds is omitted or has several; ignored for a single clusterId (its own language wins). Omit for the brand's first SEO market language."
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
    `List roadmap items (topics queued for writing). Ignored items are hidden unless status="ignored" (already covered or dismissed; restore with seo_roadmap_edit action=restore). detail=medium adds keywords, clusterId, brief {briefId, status, operationId}. One item in full: seo_roadmap_get detail=full.`,
    {
      status: z
        .enum(["suggested", "in_progress", "completed", "ignored"])
        .optional()
        .describe("Omit for all except ignored."),
      type: z
        .enum(["blog_article", "side_page", "tool", "refresh"])
        .optional()
        .describe("refresh = rewrites an existing page in place."),
      priority: z.enum(["high", "medium", "low"]).optional(),
      clusterId: z.string().optional().describe("From seo_list_clusters."),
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
    "View one SEO roadmap item. medium: id, title, status, primaryKeywords, clusterId. short: id, title, status.",
    {
      itemId: z.string().describe("From seo_list_roadmap."),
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
    "Change a roadmap item's status or pin/hide it. Pass action OR status (at least one). Cannot edit title or priority. 'start' on a type='refresh' item creates a refresh brief (same as seo_roadmap_create_brief): poll get_job, review with seo_get_brief, approve with seo_approve_briefs, which rewrites the article in place (blog only); confirm with the user first.",
    {
      itemId: z.string().describe("From seo_list_roadmap."),
      action: z
        .enum(["ignore", "restore", "start", "complete", "pin", "unpin", "remove"])
        .optional()
        .describe("ignore = dismiss; restore = only hidden/ignored items (else 409), back to suggested; start = in_progress; complete; pin/unpin = freeze/unfreeze rank (pin: suggested items only); remove = hide and never re-create (unwanted keyword/topic)."),
      status: z
        .enum(["suggested", "in_progress", "completed", "ignored"])
        .optional()
        .describe("Set directly; omit if using action."),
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
    "Create the brief for one roadmap item. If one exists returns outcome 'exists' with briefId; a failed brief is retried. type='refresh' items get a refresh brief (changes[] plan) for the existing page. Returns briefId, operationId, outcome. If started, poll get_job, then seo_get_brief / seo_edit_brief. Nothing is written until seo_approve_briefs; approving a refresh brief overwrites the article, so confirm with the user. Find items via seo_list_roadmap (brief.status 'none'). type 'side_page' + pageType plans a side page instead; approving writes it (article credits).",
    {
      itemId: z.string().describe("From seo_list_roadmap."),
      type: z
        .enum(["side_page"])
        .optional()
        .describe("'side_page' requires pageType. Omit for the item's own type."),
      pageType: z
        .enum(["feature", "how_to", "use_case"])
        .optional()
        .describe("feature = one feature/service; how_to = step-by-step; use_case = one customer type and their jobs."),
      key: z
        .string()
        .min(1)
        .optional()
        .describe("side_page only: URL path, e.g. 'features/scheduler'. Default from keyword."),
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
    "Permanently delete a roadmap item. Irreversible; requires confirm: true.",
    {
      itemId: z.string().describe("Roadmap item ID"),
      confirm: z.literal(true),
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
