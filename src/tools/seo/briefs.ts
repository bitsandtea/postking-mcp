import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { jsonObject } from "../../jsonValue.js";
import { api, ApiError } from "../../client.js";
import { requireBrandId } from "../../state.js";
import { detailParam, project, projectList, type Projector } from "../../detail.js";
import { brandDashboardUrl } from "../../links.js";
import { etaFor } from "../../etas.js";
import { SUPPORTED_LANGUAGE_CODES, LANGUAGE_CODE_LIST_TEXT, languageParam } from "../../languages.js";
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
    [
      "Returns ALL briefs across EVERY status by default — do NOT add a status filter unless the user explicitly asks. `statusBreakdown` gives the per-status counts (match these to the dashboard's brief count). NOTE: briefs whose generation is still in-flight may not appear here yet — check `list_operations` / `get_job` for in-progress generation.",
      "Returns short detail by default: {id, type, status, title} per brief.",
      "Briefs with kind=\"refresh\" rewrite an existing page (refreshPageUrl) instead of writing a new article.",
      "Use detail=\"medium\" for compact summary (kind, clusterId, clusterName, briefSummary, sidePageUrl, generationError, blogArticleId, generatedAt, approvedAt) or detail=\"full\" for raw briefs including briefData outline.",
      "To inspect a single brief's full outline, call seo_get_brief with detail=\"full\".",
      "Filters: status (CSV — e.g. 'pending_review,approved'), type (CSV — e.g. 'blog,comparison,landing'), clusterId, roadmapItemId, q (cluster-name fuzzy match), limit (default 50, max 200), cursor.",
      `Multilingual brands: pass \`language\` to scope to briefs whose roadmap item is in ONE of the brand's languages (${LANGUAGE_CODE_LIST_TEXT}). Omitting it returns briefs in EVERY language mixed together — always pass it once a brand has more than one configured language, otherwise counts and titles will look wrong for that language.`,
      "Response shape: { count, total, nextCursor, statusBreakdown, detail, briefs: [...] }.",
    ].join(" "),
    {
      status: z
        .string()
        .optional()
        .describe("CSV of statuses: pending_review | approved | rejected | writing | drafted | published | failed | needs_human_review"),
      type: z
        .string()
        .optional()
        .describe("CSV of brief types: blog | comparison | tool | landing"),
      clusterId: z.string().optional().describe("Filter to briefs under one cluster"),
      roadmapItemId: z.string().optional().describe("Filter to briefs for a single roadmap item"),
      q: z.string().optional().describe("Fuzzy match on cluster name"),
      language: z
        .enum(SUPPORTED_LANGUAGE_CODES)
        .optional()
        .describe(
          `Filter to briefs whose roadmap item is in this content language (${LANGUAGE_CODE_LIST_TEXT}). Omit to return briefs in every language mixed together.`
        ),
      limit: z.number().int().min(1).max(200).optional().describe("Page size (default 50)"),
      cursor: z.string().optional().describe("Pagination cursor from a previous page"),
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
    [
      "Fetch a single SeoBrief by id, including its briefData outline, status, roadmap item, and cluster.",
      "Returns full detail by default (complete brief incl briefData). Use detail=\"medium\" for {id, type, status, title, clusterName, briefSummary, sidePageUrl, kind, truths, truthConflicts; refresh briefs add refreshPageUrl + changes[{action, text}]} or detail=\"short\" for {id, type, status}.",
      "`truths` lists the brand truths this brief says the page will be written from: [{truthId, name, reason, status}] (full detail adds slug, contentHash, snapshot). status `current` = unchanged; `changed` = the truth was edited since the brief was resolved (regenerate the page to pick it up, or re-resolve with seo_resolve_brief_truths); `deleted` = the truth no longer exists. `truthConflicts` flags truths that contradict each other.",
      "Use to inspect a brief before refining it with seo_edit_brief or approving it with seo_approve_briefs.",
      "A side_page brief (type \"side_page\", deep feature / how-to / use-case page) carries briefData.serp, serpFormat, sources, stats, grounding, truthResolution, targeting.wordCountRange, targetKey and an `outline` shaped by pageType: how_to → explainer, needs, steps[5-8], mistakes, summary, productCard; feature → problem, rows[4-6], extras, facts, limits; use_case → problem, jobs[2-4] with rows[2-3], included, proof. Every step/row plans purpose, lengthWords, sourceUrls, optional productAngle and mediaPlan, and keeps a stable `id` (stp_…) that becomes the page's media slot key.",
    ].join(" "),
    {
      briefId: z.string().describe("Brief ID from seo_list_briefs"),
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
    (() => {
      const eta = etaFor("seo_brief_generate");
      return [
        "Create a single custom SEO brief on demand — the MCP entry point for the 'generate-one' custom-brief flow (previously only reachable via raw agent-v1 REST).",
        "Pass `clusterId` (from seo_create_cluster or seo_list_clusters) to add this brief into an EXISTING named cluster. Omit `clusterId` to fall back to the legacy behavior: a throwaway single-brief cluster is minted automatically (tagged origin=\"manual\").",
        "type \"side_page\" + `pageType` (feature | how_to | use_case) plans a researched side page (optional `key` = page URL path, `parentSlug` = parent landing page, default the primary one). Approving it with seo_approve_briefs writes the page (article credits, ~4-7 min). For a one-call page use generate_side_page with depth \"deep\" instead.",
        "Async — returns `{ operationId, status }`. Poll get_job with the operationId until state is 'completed' (or 'failed'/'partially_failed'/'cancelled' on error), then call seo_get_brief with the briefId from the completed operation's result to read the generated outline.",
        ...(eta ? [`Typically takes ${eta}.`] : []),
      ].join(" ");
    })(),
    {
      pillarKeyword: z.string().min(1).describe("Primary keyword/topic this brief targets"),
      supportingKeywords: z
        .array(z.string().min(1))
        .optional()
        .describe("Additional supporting keywords to weave into the brief (default: none)"),
      type: z
        .enum(["blog", "comparison", "tool", "landing", "side_page"])
        .describe("Brief type. \"side_page\" = researched feature / how-to / use-case side page (requires pageType)."),
      pageType: z
        .enum(["feature", "how_to", "use_case"])
        .optional()
        .describe("side_page only (required there): feature = one feature or service; how_to = step-by-step guide; use_case = one kind of customer and their jobs."),
      key: z
        .string()
        .min(1)
        .optional()
        .describe("side_page only: the page URL path, e.g. \"features/scheduler\" (up to 2 segments). Omitted = derived from the keyword."),
      parentSlug: z
        .string()
        .min(1)
        .optional()
        .describe("side_page only: slug of the landing page to put the page under. Omitted = the brand's primary landing page."),
      intent: z.string().optional().describe("Optional search-intent hint for the writer"),
      research: z
        .object({
          grounded: z.boolean().optional().describe("Whether to ground the brief in live research"),
          tier: z.enum(["hub", "spoke", "side_page"]).optional().describe("Content tier for grounding depth"),
        })
        .optional()
        .describe("Optional research/grounding configuration"),
      selectedCompetitors: z
        .array(
          z.object({
            competitorId: z.string().describe("Competitor ID"),
            name: z.string().describe("Competitor name"),
            domain: z.string().describe("Competitor domain"),
          })
        )
        .optional()
        .describe("Competitors to ground the brief against"),
      clusterId: z
        .string()
        .optional()
        .describe("Existing KeywordCluster ID (from seo_create_cluster / seo_list_clusters) to add this brief into. Omit for the legacy throwaway-cluster behavior."),
      languageCode: z
        .string()
        .optional()
        .describe(
          "DataForSEO-vocabulary language code (e.g. \"en\", \"cs\" — NOT a BCP-47 code) for a NEW synthetic cluster, only meaningful when clusterId is omitted. Ignored when clusterId is supplied — an existing cluster's language is already fixed by its members. Omit to use the brand's default SEO research language."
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
    [
      "Edit an SeoBrief before approval. The inner route does NOT accept free-text 'instructions' — refinement is structured.",
      "Pass `briefData` (the full replacement JSON for the brief outline — H2s, FAQs, keyword targets, etc.) and/or `status` ('approved' | 'rejected').",
      "Approving via this tool fires L4 article/comparison generation immediately and returns { brief, operationId } — prefer seo_approve_briefs for the canonical approval step.",
      "Typical refinement loop: seo_get_brief → mutate briefData locally → seo_edit_brief with the new briefData (status omitted) → seo_approve_briefs.",
      "side_page briefs: edit the `outline` items (purpose, lengthWords, sourceUrls, mediaPlan, titles/headlines) in place and keep each item's `id` — ids are kept so media slots survive; new items get fresh ids. On a side_page brief that already has a page (status drafted), `status: \"approved\"` regenerates the page from the brief (new draft version, same item ids and slot keys).",
      "To change which brand truths the page is written from, pass `truthIds: { add?: string[], remove?: string[] }` ON ITS OWN (not with briefData or status). Added ids must be existing, non-deleted truths of this brand (brand_truth_list); they are stored with reason \"Added manually\". Returns { brief, truths, truthConflicts }.",
    ].join(" "),
    {
      briefId: z.string().describe("Brief ID from seo_list_briefs"),
      briefData: jsonObject
        .optional()
        .describe("Full structured replacement for the brief outline (object). Pulled from seo_get_brief, edited, sent back."),
      status: z
        .enum(["approved", "rejected"])
        .optional()
        .describe("Flip to 'approved' (fires generation) or 'rejected'. Omit to update briefData without changing status."),
      voiceProfileId: z
        .string()
        .optional()
        .describe("When approving, write in this voice profile."),
      attachedAssetId: z
        .string()
        .optional()
        .describe("When approving, attach an existing asset to the article."),
      parentSource: z
        .enum(["current", "published"])
        .optional()
        .describe("Landing-brief approval: which parent LP draft to extend from."),
      truthIds: z
        .object({
          add: z.array(z.string().min(1)).max(50).optional().describe("Brand truth ids to add to the brief"),
          remove: z.array(z.string().min(1)).max(50).optional().describe("Brand truth ids to remove from the brief"),
        })
        .optional()
        .describe("Add/remove brand truths the page will be written from. Send alone — not with briefData or status."),
      verify: z
        .boolean()
        .optional()
        .describe(
          "When approving an article-type brief, override the brand's default automatic verification pass (brand.brandSettings.seoVerification.enabled). " +
            "When on (the brand default unless disabled), the written article runs through an automated fact/quality check and — if it fails — one repair attempt before finalizing; a brief that still fails after repair is flagged needs_human_review instead of drafted. " +
            "No extra credits — it costs additional generation time (one or two extra LLM passes), not credit balance. Pass false to skip the check and always finalize as first written."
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
    [
      "Approves one or more SeoBriefs and AUTO-fires L4 article/comparison generation immediately — do NOT call seo_write_article after this.",
      `Typically takes ${etaFor("seo_article_generate")}.`,
      "After approval, poll each returned operationId with get_job until state is `completed` (or `failed`/`partially_failed`/`cancelled` on error). A brief in status `writing` means generation is already in progress — poll the existing operation, do not re-submit.",
      "A side_page brief writes its feature / how-to / use-case side page on the parent landing page (article credits, ~4-7 min; needs a landing page, 409-style failure when a different kind of page already holds its URL). The completed job result carries sidePageId, sidePageSlug, wordCount and verification.",
      "A REFRESH brief (kind=\"refresh\", from a refresh roadmap item) does not write a new article: approving it REWRITES the existing article in place, following briefData.changes (rewrite/add/keep/remove). Check seo_get_brief first and confirm with the user. (seo_write_article does NOT work on refresh briefs: 400 not_supported_for_refresh.)",
      "Body: briefIds (array, max 200).",
      "Response: { approved, failed: [{briefId, reason}], operationIds, operations: [{briefId, operationId, type}] }.",
    ].join(" "),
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
    [
      "Re-runs L3 brief generation for a single brief (scoped to its cluster).",
      "Typically takes ~2–5 min.",
      "Async — returns `{operationId, status}`. Poll `get_job` with the operationId until `state` is `completed` (or `failed`/`partially_failed`/`cancelled` on error), then re-fetch with seo_get_brief to see the refreshed briefData.",
      "Use when the existing brief's outline is unusable and a structured seo_edit_brief won't recover it.",
    ].join(" "),
    {
      briefId: z.string().describe("Brief ID from seo_list_briefs"),
      language: languageParam(
        "Wins over the brief's cluster's own language for this regeneration. Omit to regenerate in the cluster's existing language."
      ),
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
    [
      "Re-resolves which brand truths a brief's page will be written from, and stores the result on the brief. Synchronous — returns in a few seconds; no operation to poll.",
      "A brief stores the brand truths (facts, audience truths, negative space) chosen for that page, each with a short reason. Use this after editing brand truths, or when the stored set looks wrong or stale. Manual additions/removals made with seo_edit_brief `truthIds` are replaced by the fresh selection.",
      "Response: { truths: [{truthId, slug, name, reason, contentHash, snapshot, status}], truthConflicts: [{truthIds, note}], resolvedAt }. status `current` = unchanged; `changed` = the truth was edited since the brief was resolved (regenerate the page to pick it up); `deleted` = the truth no longer exists.",
    ].join(" "),
    {
      briefId: z.string().describe("Brief ID from seo_list_briefs"),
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
    [
      "Read-only preflight — NO writes, NO credits charged. Checks whether a proposed article title/keyword would duplicate an existing published article or an in-flight brief before you write anything.",
      "Call this BEFORE seo_write_article or generate_blog_post when you're unsure whether the brand already has content on this topic. It's optional — seo_write_article/generate_blog_post already run the same guard server-side and will 409 with the same outcome shape if you skip straight to writing.",
      "Response is a CannibalizationGuardOutcome: { decision: 'create'|'refresh'|'blocked', reason, matches: [...], targetArticleId?, conflictingBriefId?, similarity? }.",
      "decision='create': no conflict, proceed with seo_write_article/generate_blog_post as normal.",
      "decision='refresh': an existing article already covers this — call refresh_blog_article with `targetArticleId` (from this response) as `blogId` INSTEAD of writing a new article.",
      "decision='blocked': an in-flight brief already covers this keyword (`conflictingBriefId`) — wait for it to resolve, do not force.",
      "Only pass forceCannibalization: true to seo_write_article/generate_blog_post when the USER has explicitly said they want a duplicate/second article anyway — never decide this on your own initiative.",
    ].join(" "),
    {
      title: z.string().min(1).describe("Proposed article title"),
      primaryKeyword: z.string().min(1).describe("Proposed article's primary target keyword"),
      languageCode: z.string().optional().describe("Content language to scope the check to (omit to use the brand's default)"),
      briefId: z.string().optional().describe("SeoBrief ID this check is for, if one already exists"),
      exactOnly: z.boolean().optional().describe("Restrict matching to exact slug/title/keyword matches only, skipping embedding/LLM similarity (default false)"),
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
    [
      "ALTERNATIVE write path — only call this when a brief was NOT approved via seo_approve_briefs (which already auto-generates). If the brief status is `writing`, generation is already in progress — poll the existing operationId with get_job until state is `completed` rather than calling this again.",
      "Step 7 (manual path). Draft a full blog article for a roadmap item. Uses credits.",
      `Typically takes ${etaFor("seo_article_generate")}.`,
      "Precondition: the brief for this roadmap item must be in status `approved`. If the brief is still `drafted` or `pending_review`, review with `seo_list_briefs` / `seo_get_brief`, refine with `seo_edit_brief`, then approve with `seo_approve_briefs` (which will auto-generate).",
      "Returns an articleId that can be reviewed, edited, or published.",
      "attachedAssetId, verify, language, and authorId only apply to article (blog) briefs — for comparison/landing-type roadmap items the server silently ignores all four and generates the page through the comparison/landing pipeline instead.",
      "Cannibalization guard: this write is checked server-side before drafting. Optionally preflight with seo_check_cannibalization first. On a 409 response here (or a preflight decision of 'refresh'), call refresh_blog_article with the guard's `targetArticleId` as `blogId` INSTEAD of retrying this tool. On decision 'blocked', an in-flight brief already covers this keyword (`conflictingBriefId`) — wait for it, don't force. Only pass forceCannibalization: true when the USER has explicitly said they want a duplicate/second article anyway — never decide this yourself. A success response may carry an optional `cannibalizationGuard` field when a guard outcome was already stamped on the brief.",
    ].join(" "),
    {
      roadmapItemId: z.string().describe("Roadmap item ID from seo_list_roadmap"),
      voiceProfileId: z
        .string()
        .optional()
        .describe("Voice profile ID to write in a specific style"),
      attachedAssetId: z
        .string()
        .optional()
        .describe("Attach an existing brand asset as the article's hero image. Article-type briefs only."),
      verify: z
        .boolean()
        .optional()
        .describe(
          "Override the brand's default automatic verification pass (brand.brandSettings.seoVerification.enabled). " +
            "When on (the brand default unless disabled), the written article runs through an automated fact/quality check and — if it fails — one repair attempt before finalizing; a brief that still fails after repair is flagged needs_human_review instead of drafted. " +
            "No extra credits — it costs additional generation time (one or two extra LLM passes), not credit balance. Pass false to skip the check and always finalize as first written."
        ),
      language: languageParam(
        "Wins over the roadmap item's own language for this article. Omit to write in the brief's existing language."
      ),
      forceCannibalization: z
        .boolean()
        .optional()
        .describe(
          "Bypass the cannibalization guard and write a new article even if it duplicates an existing one. " +
            "Only set this when the USER has explicitly said they want a duplicate/second article anyway — never decide this on your own initiative."
        ),
      authorId: z
        .string()
        .optional()
        .describe("Author for this article (from list_blog_authors; must be an active author of the brand). Omit to use the publication default, then the brand default (set_default_blog_author), then the oldest active author. Article-type briefs only."),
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
