import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { jsonObject } from "../../jsonValue.js";
import { api, ApiError } from "../../client.js";
import { requireBrandId } from "../../state.js";
import { detailParam, project, projectList, type Projector } from "../../detail.js";
import { brandDashboardUrl } from "../../links.js";
import { SUPPORTED_LANGUAGE_CODES, languageParam } from "../../languages.js";
import { isCannibalizationGuardError, cannibalizationGuardResult } from "../../cannibalizationGuard.js";
import { apiPath, apiQuery } from "../../apiPath.js";

/**
 * SEO / GEO flow — brief review/approval, custom (one-off) brief creation, and
 * the manual article-write fallback path.
 *
 * Step 7 of the canonical flow (see prompts.ts `seo_end_to_end` for the source
 * of truth): review & approve briefs → write. See src/tools/seo/index.ts for the
 * full flow doc comment.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

interface CompactBrief {
  id: string;
  type: string;
  status: string;
  roadmapItemId: string | null;
  title: string | null;
  clusterId: string | null;
  clusterName: string | null;
  briefSummary: string | null;
  sidePageUrl: string | null;
  generationError: string | null;
  blogArticleId: string | null;
  generatedAt: string | null;
  approvedAt: string | null;
  /** "refresh" = rewrites an existing article (briefData.kind); null for normal briefs. */
  kind: string | null;
  /** Refresh briefs: the page being rewritten. */
  refreshPageUrl?: string;
}

/** briefData.kind === "refresh" -> "refresh". */
function briefKind(briefData: Record<string, unknown> | null): string | null {
  return typeof briefData?.kind === "string" ? briefData.kind : null;
}

/** Refresh brief edit plan: [{action: rewrite|add|keep|remove, text}]. */
function briefChanges(briefData: Record<string, unknown> | null): { action: string; text: string }[] {
  if (!Array.isArray(briefData?.changes)) return [];
  return (briefData!.changes as unknown[])
    .map((c) => asRecord(c))
    .filter((c): c is Record<string, unknown> => c !== null)
    .map((c) => ({ action: String(c.action ?? ""), text: String(c.text ?? "") }));
}

/** Outline items a side_page brief plans: guide steps, feature rows, or usecase job rows. */
function sidePageItemCount(outline: Record<string, unknown> | null): number {
  if (!outline) return 0;
  if (Array.isArray(outline.steps)) return outline.steps.length;
  if (Array.isArray(outline.rows)) return outline.rows.length;
  if (Array.isArray(outline.jobs)) {
    return outline.jobs.reduce<number>((n, j) => n + (Array.isArray(asRecord(j)?.rows) ? (asRecord(j)!.rows as unknown[]).length : 0), 0);
  }
  return 0;
}

/**
 * 183 deep side_page brief: "how_to side page: <h1> (6 items, 1800-3000 words) → /how-to-x".
 * Exported for tests. Null for any other brief shape.
 */
export function sidePageBriefSummary(briefData: Record<string, unknown> | null): string | null {
  if (briefData?.briefType !== "side_page") return null;
  const title = asRecord(briefData.title);
  const h1 = title?.h1 ?? briefData.keyword ?? "untitled";
  const outline = asRecord(briefData.outline);
  const range = asRecord(briefData.targeting)?.wordCountRange;
  const words = Array.isArray(range) && range.length === 2 ? `, ${range[0]}-${range[1]} words` : "";
  const key = typeof briefData.targetKey === "string" ? ` → /${briefData.targetKey}` : "";
  return `${String(briefData.pageType ?? "side")} side page: ${String(h1)} (${sidePageItemCount(outline)} items${words})${key}`;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v != null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** GET /seo/briefs/:id wraps the row as `{ brief }`; accept wrapped or bare rows. */
export function unwrapBrief(raw: Record<string, unknown>): Record<string, unknown> {
  return asRecord(raw.brief) ?? raw;
}

/** Cluster lives under roadmapItem.cluster in the API; top-level `cluster` is a fallback. */
function briefCluster(b: Record<string, unknown>, roadmapItem: Record<string, unknown> | null): Record<string, unknown> | null {
  return asRecord(roadmapItem?.cluster) ?? asRecord(b.cluster);
}

function briefSidePageUrl(b: Record<string, unknown>, briefData: Record<string, unknown> | null): string | null {
  const v = b.sidePageUrl ?? briefData?.targetUrl;
  return v != null ? String(v) : null;
}

function briefTitle(b: Record<string, unknown>, roadmapItem: Record<string, unknown> | null): string | null {
  const v = b.title ?? roadmapItem?.title;
  return v != null ? String(v) : null;
}

function projectBrief(b: Record<string, unknown>): CompactBrief {
  const roadmapItem = b.roadmapItem != null && typeof b.roadmapItem === "object"
    ? (b.roadmapItem as Record<string, unknown>)
    : null;
  const cluster = briefCluster(b, roadmapItem);
  const briefData = b.briefData != null && typeof b.briefData === "object"
    ? (b.briefData as Record<string, unknown>)
    : null;

  let briefSummary: string | null = null;
  const kind = briefKind(briefData);
  if (kind === "refresh") {
    briefSummary = `Refresh: ${String(briefData?.pageTitle ?? briefData?.pageUrl ?? "existing page")} (${briefChanges(briefData).length} changes)`;
  } else if (sidePageBriefSummary(briefData)) {
    briefSummary = sidePageBriefSummary(briefData);
  } else if (briefData) {
    const bdTitle = briefData.title != null ? String(briefData.title) : null;
    const sections = Array.isArray(briefData.sections)
      ? briefData.sections
      : Array.isArray(briefData.h2s)
      ? briefData.h2s
      : null;
    const h2Count = sections ? sections.length : null;
    if (bdTitle && h2Count != null) {
      briefSummary = `${bdTitle} (${h2Count} sections)`;
    } else if (bdTitle) {
      briefSummary = bdTitle;
    } else {
      briefSummary = "outline present";
    }
  }

  return {
    id: String(b.id ?? ""),
    type: String(b.type ?? ""),
    status: String(b.status ?? ""),
    roadmapItemId: b.roadmapItemId != null ? String(b.roadmapItemId) : null,
    title: briefTitle(b, roadmapItem),
    clusterId: cluster?.id != null ? String(cluster.id) : b.clusterId != null ? String(b.clusterId) : null,
    clusterName: cluster?.name != null ? String(cluster.name) : null,
    briefSummary,
    sidePageUrl: briefSidePageUrl(b, briefData),
    generationError: b.generationError != null ? String(b.generationError) : null,
    blogArticleId: b.blogArticleId != null ? String(b.blogArticleId) : null,
    generatedAt: b.generatedAt != null ? String(b.generatedAt) : null,
    approvedAt: b.approvedAt != null ? String(b.approvedAt) : null,
    kind,
    ...(kind === "refresh" && typeof briefData?.pageUrl === "string" ? { refreshPageUrl: briefData.pageUrl } : {}),
  };
}

const briefListProj: Projector<Record<string, unknown>> = {
  short: (b) => {
    const roadmapItem = b.roadmapItem != null && typeof b.roadmapItem === "object"
      ? (b.roadmapItem as Record<string, unknown>)
      : null;
    return {
      id: String(b.id ?? ""),
      type: String(b.type ?? ""),
      status: String(b.status ?? ""),
      title: roadmapItem?.title != null ? String(roadmapItem.title) : null,
      kind: briefKind(asRecord(b.briefData)),
    };
  },
  medium: projectBrief,
};

/** Compact a BriefTruthRefStatus for medium detail (drops the long snapshot/hash). */
function compactTruth(t: unknown): Record<string, unknown> {
  const r = asRecord(t) ?? {};
  return { truthId: r.truthId, name: r.name, reason: r.reason, status: r.status };
}

export const getBriefProj: Projector<Record<string, unknown>> = {
  short: (raw) => {
    const b = unwrapBrief(raw);
    return {
      id: String(b.id ?? ""),
      type: String(b.type ?? ""),
      status: String(b.status ?? ""),
    };
  },
  medium: (raw) => {
    const b = unwrapBrief(raw);
    const roadmapItem = b.roadmapItem != null && typeof b.roadmapItem === "object"
      ? (b.roadmapItem as Record<string, unknown>)
      : null;
    const cluster = briefCluster(b, roadmapItem);
    const briefData = b.briefData != null && typeof b.briefData === "object"
      ? (b.briefData as Record<string, unknown>)
      : null;
    let briefSummary: string | null = null;
    const kind = briefKind(briefData);
    if (kind === "refresh") {
      briefSummary = `Refresh: ${String(briefData?.pageTitle ?? briefData?.pageUrl ?? "existing page")} (${briefChanges(briefData).length} changes)`;
    } else if (sidePageBriefSummary(briefData)) {
      briefSummary = sidePageBriefSummary(briefData);
    } else if (briefData) {
      const bdTitle = briefData.title != null ? String(briefData.title) : null;
      const sections = Array.isArray(briefData.sections) ? briefData.sections
        : Array.isArray(briefData.h2s) ? briefData.h2s
        : null;
      const h2Count = sections ? sections.length : null;
      if (bdTitle && h2Count != null) {
        briefSummary = `${bdTitle} (${h2Count} sections)`;
      } else if (bdTitle) {
        briefSummary = bdTitle;
      } else {
        briefSummary = "outline present";
      }
    }
    return {
      id: String(b.id ?? ""),
      type: String(b.type ?? ""),
      status: String(b.status ?? ""),
      title: briefTitle(b, roadmapItem),
      clusterName: cluster?.name != null ? String(cluster.name) : null,
      briefSummary,
      sidePageUrl: briefSidePageUrl(b, briefData),
      kind,
      ...(kind === "refresh"
        ? { refreshPageUrl: briefData?.pageUrl ?? null, changes: briefChanges(briefData) }
        : {}),
      truths: Array.isArray(raw.truths) ? raw.truths.map(compactTruth) : [],
      truthConflicts: Array.isArray(raw.truthConflicts) ? raw.truthConflicts : [],
    };
  },
};

export function registerSeoBriefTools(server: McpServer) {
  // ── 6b. List briefs ───────────────────────────────────────────────────────
  server.tool(
    "seo_list_briefs",
    "List SEO briefs, all statuses by default; don't filter by status unless the user asks. statusBreakdown has per-status counts. In-progress generations may be missing (check list_operations / get_job). kind='refresh' briefs rewrite an existing page (refreshPageUrl). detail: short = id, type, status, title; medium = summary; full = raw. One outline: seo_get_brief. Pass language on multilingual brands, else languages are mixed.",
    {
      status: z
        .string()
        .optional()
        .describe("CSV: pending_review, approved, rejected, writing, drafted, published, failed, needs_human_review"),
      type: z
        .string()
        .optional()
        .describe("CSV: blog, comparison, tool, landing"),
      clusterId: z.string().optional(),
      roadmapItemId: z.string().optional(),
      q: z.string().optional().describe("Fuzzy cluster name"),
      language: z
        .enum(SUPPORTED_LANGUAGE_CODES)
        .optional()
        .describe(
          `${SUPPORTED_LANGUAGE_CODES.join(", ").replace(/, ([^,]+)$/, " or $1")}. Omit = all languages.`
        ),
      limit: z.number().int().min(1).max(200).optional().describe("Default 50, max 200."),
      cursor: z.string().optional().describe("nextCursor from previous page"),
      detail: detailParam("short"),
      brandId: brandOpt,
    },
    async ({ status, type, clusterId, roadmapItemId, q, language, limit, cursor, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const qs = new URLSearchParams();
      if (status) qs.set("status", status);
      if (type) qs.set("type", type);
      if (clusterId) qs.set("clusterId", clusterId);
      if (roadmapItemId) qs.set("roadmapItemId", roadmapItemId);
      if (q) qs.set("q", q);
      if (language) qs.set("language", language);
      if (limit !== undefined) qs.set("limit", String(limit));
      if (cursor) qs.set("cursor", cursor);
      const suffix = apiQuery(qs);
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/briefs${suffix}`
      );
      const raw = data != null && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const rawBriefs = Array.isArray(raw.briefs) ? raw.briefs : [];
      const rows = rawBriefs.filter((b): b is Record<string, unknown> => b != null && typeof b === "object");
      const briefs = projectList(detail, rows, briefListProj);

      // statusBreakdown over the returned rows
      const statusBreakdown: Record<string, number> = {};
      for (const b of rows) {
        const s = typeof b.status === "string" ? b.status : "unknown";
        statusBreakdown[s] = (statusBreakdown[s] ?? 0) + 1;
      }

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            count: rows.length,
            total: raw.total ?? null,
            nextCursor: raw.nextCursor ?? null,
            statusBreakdown,
            detail,
            briefs,
            dashboardUrl: brandDashboardUrl(id, "seo_briefs"),
          }),
        }],
      };
    }
  );

  // ── 6c. Get one brief ─────────────────────────────────────────────────────
  server.tool(
    "seo_get_brief",
    "Fetch one SEO brief by id: outline (briefData), status, roadmap item, cluster. medium detail adds title, briefSummary, sidePageUrl, truths, truthConflicts (refresh briefs: refreshPageUrl, changes). truths = brand truths the page is written from; status current, changed (edited since; regenerate the page or re-resolve with seo_resolve_brief_truths) or deleted. truthConflicts flags contradictions. Inspect before seo_edit_brief or seo_approve_briefs. side_page briefs have an outline per pageType; step/row ids (stp_...) become media slot keys.",
    {
      briefId: z.string().describe("From seo_list_briefs"),
      detail: detailParam("full"),
      brandId: brandOpt,
    },
    async ({ briefId, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/briefs/${briefId}`
      );
      const raw = data != null && typeof data === "object" ? (data as Record<string, unknown>) : {} as Record<string, unknown>;
      const result = project(detail, raw, getBriefProj);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  // ── Create a single custom brief (generate-one) ───────────────────────────
  server.tool(
    "seo_create_custom_brief",
    "Create one custom SEO brief. clusterId adds it to an existing cluster (seo_create_cluster / seo_list_clusters); omitted = new one-brief cluster. type 'side_page' + pageType plans a researched side page; approving it with seo_approve_briefs writes it (article credits, ~4-7 min). One-call alternative: generate_side_page with depth 'deep'. Async (~2-5 min): returns operationId; poll get_job until completed/failed/partially_failed/cancelled, then seo_get_brief with the briefId from the result.",
    {
      pillarKeyword: z.string().min(1).describe("Primary keyword/topic"),
      supportingKeywords: z
        .array(z.string().min(1))
        .optional()
        .describe("Additional keywords"),
      type: z
        .enum(["blog", "comparison", "tool", "landing", "side_page"])
        .describe("'side_page' requires pageType."),
      pageType: z
        .enum(["feature", "how_to", "use_case"])
        .optional()
        .describe("side_page only, required: feature = one feature/service; how_to = step-by-step; use_case = one customer type and their jobs."),
      key: z
        .string()
        .min(1)
        .optional()
        .describe("side_page only: URL path, max 2 segments, e.g. 'features/scheduler'. Default from keyword."),
      parentSlug: z
        .string()
        .min(1)
        .optional()
        .describe("side_page only: parent landing slug. Default primary page."),
      intent: z.string().optional().describe("Search-intent hint"),
      research: z
        .object({
          grounded: z.boolean().optional().describe("Ground in live research"),
          tier: z.enum(["hub", "spoke", "side_page"]).optional().describe("Grounding depth tier"),
        })
        .optional(),
      selectedCompetitors: z
        .array(
          z.object({
            competitorId: z.string(),
            name: z.string(),
            domain: z.string(),
          })
        )
        .optional()
        .describe("Competitors to ground against"),
      clusterId: z
        .string()
        .optional()
        .describe("Existing cluster ID."),
      languageCode: z
        .string()
        .optional()
        .describe(
          "SEO-market language code (e.g. 'en', 'cs', not BCP-47). Only for a new cluster; ignored with clusterId. Default: brand's research language."
        ),
      brandId: brandOpt,
    },
    async ({ pillarKeyword, supportingKeywords, type, pageType, key, parentSlug, intent, research, selectedCompetitors, clusterId, languageCode, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {
        pillarKeyword,
        supportingKeywords: supportingKeywords ?? [],
        type,
      };
      if (pageType !== undefined) body.pageType = pageType;
      if (key !== undefined) body.key = key;
      if (parentSlug !== undefined) body.parentSlug = parentSlug;
      if (intent !== undefined) body.intent = intent;
      if (research !== undefined) body.research = research;
      if (selectedCompetitors !== undefined) body.selectedCompetitors = selectedCompetitors;
      if (clusterId !== undefined) body.clusterId = clusterId;
      if (languageCode !== undefined) body.languageCode = languageCode;
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/briefs/generate-one`,
        body
      );
      const raw = data != null && typeof data === "object" ? (data as Record<string, unknown>) : {};
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            ...raw,
            note: "Async brief generation started. Poll get_job(operationId) until state is 'completed' (or 'failed'/'partially_failed'/'cancelled'), then call seo_get_brief with the resulting briefId.",
          }),
        }],
      };
    }
  );

  // ── 6d. Edit a brief ──────────────────────────────────────────────────────
  server.tool(
    "seo_edit_brief",
    "Edit an SEO brief before approval. No free-text instructions: send full replacement briefData and/or status. Loop: seo_get_brief, edit briefData, send it (no status), then seo_approve_briefs. status approved here generates immediately and returns {brief, operationId}; prefer seo_approve_briefs. side_page briefs: edit outline items (purpose, lengthWords, sourceUrls, mediaPlan, titles) in place and keep each item's id (media slots survive; new items get new ids). Approving a drafted side_page brief regenerates the page as a new draft version. To change brand truths, send truthIds alone; returns {brief, truths, truthConflicts}.",
    {
      briefId: z.string().describe("From seo_list_briefs."),
      briefData: jsonObject
        .optional()
        .describe("Full replacement brief outline (H2s, FAQs, keywords...), from seo_get_brief then edited."),
      status: z
        .enum(["approved", "rejected"])
        .optional()
        .describe("approved fires generation. Omit to only update briefData."),
      voiceProfileId: z
        .string()
        .optional()
        .describe("On approval, write in this voice."),
      attachedAssetId: z
        .string()
        .optional()
        .describe("On approval, attach this existing asset."),
      parentSource: z
        .enum(["current", "published"])
        .optional()
        .describe("Landing briefs: which parent page draft to extend."),
      truthIds: z
        .object({
          add: z.array(z.string().min(1)).max(50).optional(),
          remove: z.array(z.string().min(1)).max(50).optional(),
        })
        .optional()
        .describe("Add/remove brand truths the page is written from. Send alone, without briefData or status. Ids from brand_truth_list."),
      verify: z
        .boolean()
        .optional()
        .describe(
          "On approving an article: override the brand's auto fact/quality check (on by default). Failure gets one repair, then needs_human_review. No extra credits, only time. false skips."
        ),
      brandId: brandOpt,
    },
    async ({ briefId, briefData, status, voiceProfileId, attachedAssetId, parentSource, truthIds, verify, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (briefData !== undefined) body.briefData = briefData;
      if (status !== undefined) body.status = status;
      if (voiceProfileId !== undefined) body.voiceProfileId = voiceProfileId;
      if (attachedAssetId !== undefined) body.attachedAssetId = attachedAssetId;
      if (parentSource !== undefined) body.parentSource = parentSource;
      if (truthIds !== undefined) body.truthIds = truthIds;
      if (verify !== undefined) body.verify = verify;
      const data = await api.patch<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/briefs/${briefId}`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── 6e. Approve briefs ────────────────────────────────────────────────────
  server.tool(
    "seo_approve_briefs",
    "Approve briefs; this AUTO-starts article/comparison generation (~3-8 min each), so do NOT call seo_write_article after. Poll each returned operationId with get_job until completed, failed, partially_failed or cancelled. Brief status 'writing' = already running: poll, don't re-submit. side_page briefs write a feature/how-to/use-case side page on the parent landing page (article credits, ~4-7 min; needs a landing page; fails if another kind of page holds the URL); result has sidePageId and sidePageSlug. REFRESH briefs (kind=refresh) REWRITE the existing article in place per briefData.changes: check seo_get_brief and confirm with the user first (seo_write_article returns 400 on them). Returns approved, failed[{briefId, reason}], operationIds, operations.",
    {
      briefIds: z
        .array(z.string().min(1))
        .min(1)
        .max(200)
        .describe("Brief IDs to approve (from seo_list_briefs)"),
      brandId: brandOpt,
    },
    async ({ briefIds, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = { briefIds };
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/briefs/bulk-approve`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── 6f. Regenerate a brief ────────────────────────────────────────────────
  server.tool(
    "seo_regenerate_brief",
    "Regenerate one brief, ~2-5 min. Async: returns operationId; poll get_job until completed (or failed/partially_failed/cancelled), then seo_get_brief. Use when the outline is unusable and seo_edit_brief won't fix it.",
    {
      briefId: z.string().describe("From seo_list_briefs."),
      language: languageParam("Output language; overrides the cluster's. Omit to keep the cluster's existing language. Don't pass 'en' to mean unspecified. Doesn't translate existing content."),
      brandId: brandOpt,
    },
    async ({ briefId, language, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (language !== undefined) body.language = language;
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/briefs/${briefId}/regenerate`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── 6g. Re-resolve the brand truths a brief is written from ──────────────
  server.tool(
    "seo_resolve_brief_truths",
    "Re-select which brand truths a brief's page is written from and store them on the brief. Synchronous, a few seconds. Use after editing brand truths or when the stored set looks wrong or stale. Replaces manual additions/removals made with seo_edit_brief truthIds. Returns truths (with truthId, reason, status) and truthConflicts. status: current = unchanged; changed = truth edited since resolved (regenerate the page to use it); deleted = truth gone.",
    {
      briefId: z.string().describe("From seo_list_briefs."),
      brandId: brandOpt,
    },
    async ({ briefId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/briefs/${briefId}/resolve-truths`,
        {}
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── 6h. Cannibalization preflight ─────────────────────────────────────────
  server.tool(
    "seo_check_cannibalization",
    "Read-only, free check whether a proposed article would duplicate a published article or in-flight brief. Optional before seo_write_article or generate_blog_post, which run the same guard and 409 with the same outcome. Returns {decision, reason, matches, targetArticleId?, conflictingBriefId?, similarity?}. create: proceed. refresh: call refresh_blog_article with blogId = targetArticleId instead of writing a new one. blocked: an in-flight brief (conflictingBriefId) covers the keyword; wait, don't force. Pass forceCannibalization: true to the write tools only if the USER explicitly asked for a duplicate article.",
    {
      title: z.string().min(1).describe("Proposed article title."),
      primaryKeyword: z.string().min(1).describe("Primary target keyword."),
      languageCode: z.string().optional().describe("Language to scope the check. Omit for the brand's default."),
      briefId: z.string().optional().describe("SeoBrief id, if one exists for this article."),
      exactOnly: z.boolean().optional().describe("Only exact slug/title/keyword matches, no similarity matching. Default false."),
      brandId: brandOpt,
    },
    async ({ title, primaryKeyword, languageCode, briefId, exactOnly, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = { title, primaryKeyword };
      if (languageCode !== undefined) body.languageCode = languageCode;
      if (briefId !== undefined) body.briefId = briefId;
      if (exactOnly !== undefined) body.exactOnly = exactOnly;
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/cannibalization-check`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── 7. Write article ──────────────────────────────────────────────────────
  server.tool(
    "seo_write_article",
    "Manual write path: draft a blog article for a roadmap item. Don't use after seo_approve_briefs (it already generates); if brief status is 'writing', poll the existing operationId with get_job. Requires the brief to be 'approved' (else seo_list_briefs / seo_get_brief, seo_edit_brief, seo_approve_briefs). Uses credits, ~3-8 min, returns articleId. For comparison/landing items, attachedAssetId, verify, language and authorId are silently ignored. Server runs a cannibalization guard before drafting (optional preflight: seo_check_cannibalization). On 409 or decision 'refresh', call refresh_blog_article with targetArticleId as blogId instead of retrying. On 'blocked', an in-flight brief (conflictingBriefId) covers the keyword: wait.",
    {
      roadmapItemId: z.string().describe("From seo_list_roadmap."),
      voiceProfileId: z
        .string()
        .optional()
        .describe("Voice profile to write in."),
      attachedAssetId: z
        .string()
        .optional()
        .describe("Brand asset for hero image. Articles only."),
      verify: z
        .boolean()
        .optional()
        .describe(
          "Override the brand's default fact/quality check (on unless disabled; one repair, then needs_human_review). No extra credits, takes longer."
        ),
      language: languageParam("Output language. Omit to keep the brief's language."),
      forceCannibalization: z
        .boolean()
        .optional()
        .describe(
          "Write even if it duplicates existing content. Only when the user explicitly asks for a duplicate; never decide yourself."
        ),
      authorId: z
        .string()
        .optional()
        .describe("Active author of the brand, from list_blog_authors. Default: publication, then brand default, then oldest active. Articles only."),
      brandId: brandOpt,
    },
    async ({ roadmapItemId, voiceProfileId, attachedAssetId, verify, language, forceCannibalization, authorId, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (voiceProfileId !== undefined) body.voiceProfileId = voiceProfileId;
      if (attachedAssetId !== undefined) body.attachedAssetId = attachedAssetId;
      if (verify !== undefined) body.verify = verify;
      if (language !== undefined) body.language = language;
      if (forceCannibalization !== undefined) body.forceCannibalization = forceCannibalization;
      if (authorId !== undefined) body.authorId = authorId;
      try {
        const data = await api.post<unknown>(
          apiPath`/api/agent/v1/brands/${id}/seo/roadmap/${roadmapItemId}/write`,
          body
        );
        return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        if (isCannibalizationGuardError(err)) return cannibalizationGuardResult(err);
        throw err;
      }
    }
  );
}
