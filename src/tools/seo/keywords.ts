import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../../client.js";
import { requireBrandId } from "../../state.js";
import { detailParam, projectList, type Projector } from "../../detail.js";
import { SUPPORTED_LANGUAGE_CODES } from "../../languages.js";
import { apiPath, apiQuery } from "../../apiPath.js";

/**
 * SEO / GEO flow — seed keywords, expansion, categorization.
 *
 * Steps 1–3 of the canonical flow (see prompts.ts `seo_end_to_end` for the source
 * of truth): seed → expand → categorize. See src/tools/seo/index.ts for the full
 * flow doc comment.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

interface CompactKeyword {
  id: string;
  keyword: string;
  intent: string | null;
  priority: number | null;
  excludedFromClustering: boolean;
  userTags: string[];
  searchVolume: number | null;
  difficulty: number | null;
  relevance: number | null;
  clusterId: string | null;
}

// NOTE: the SeoScoredKeyword / API wire field names are `volume` and `kd`
// (see prisma/schema.prisma model SeoScoredKeyword in the main app) — there
// is no `searchVolume` or `difficulty` field on the wire. This projector
// reads the real field names and just relabels them for a friendlier tool
// output; do not reintroduce `k.searchVolume` / `k.difficulty` reads.
function projectKeyword(k: Record<string, unknown>): CompactKeyword {
  return {
    id: String(k.id ?? ""),
    keyword: String(k.keyword ?? ""),
    intent: k.intent != null ? String(k.intent) : null,
    priority: typeof k.priority === "number" ? k.priority : null,
    excludedFromClustering: Boolean(k.excludedFromClustering),
    userTags: Array.isArray(k.userTags) ? (k.userTags as unknown[]).filter((t): t is string => typeof t === "string") : [],
    searchVolume: typeof k.volume === "number" ? k.volume : null,
    difficulty: typeof k.kd === "number" ? k.kd : null,
    relevance: typeof k.relevance === "number" ? k.relevance : null,
    clusterId: k.clusterId != null ? String(k.clusterId) : null,
  };
}

const keywordProj: Projector<Record<string, unknown>> = {
  short: (k) => ({
    id: String(k.id ?? ""),
    keyword: String(k.keyword ?? ""),
    intent: k.intent != null ? String(k.intent) : null,
  }),
  medium: projectKeyword,
};

export function registerSeoKeywordTools(server: McpServer) {
  // ── 1. Add seed keywords ──────────────────────────────────────────────────
  server.tool(
    "seo_add_seeds",
    "SEO/GEO step 1: add 3–10 seed keywords the brand wants to rank for. Then call seo_generate_keywords to expand them.",
    {
      seeds: z.array(z.string()).min(1).describe("Seed keywords or topics"),
      language: z
        .enum(SUPPORTED_LANGUAGE_CODES)
        .optional()
        .describe(
          "Language to scope these seeds to. Omit for the brand's default SEO research language."
        ),
      brandId: brandOpt,
    },
    async ({ seeds, language, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = { seeds };
      if (language !== undefined) body.language = language;
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/seeds`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── 2. Generate keywords ──────────────────────────────────────────────────
  server.tool(
    "seo_generate_keywords",
    "SEO step 2: expand seeds into the keyword universe. Async (~1-3 min), costs credits. Returns operationId; poll get_job until completed/failed. Then call seo_categorize.",
    {
      autoScore: z
        .boolean()
        .optional()
        .describe("Score volume/difficulty. Default true."),
      seeds: z
        .array(z.string().min(1))
        .min(1)
        .max(20)
        .optional()
        .describe(
          `REPLACES the auto brand-derived seeds (not added). 3-20 short search phrases, 2-4 words, e.g. ["plumber near nashville"]. Omit to auto-derive.`
        ),
      language: z
        .enum(SUPPORTED_LANGUAGE_CODES)
        .optional()
        .describe(
          "Research only this language; omit for every configured market. Check price first with seo_estimate_research_cost."
        ),
      brandId: brandOpt,
    },
    async ({ autoScore, seeds, language, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (autoScore !== undefined) body.autoScore = autoScore;
      if (seeds !== undefined) body.seeds = seeds;
      if (language !== undefined) body.language = language;
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/keywords/generate`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Estimate per-language research cost (110-multilingual-brand) ─────────
  server.tool(
    "seo_estimate_research_cost",
    "Read-only, no spend. Estimate the USD cost of seo_generate_keywords for one language. Language research is never automatic: always call this and get user confirmation before calling seo_generate_keywords with the same language. Returns pairCount (configured location+language markets) and estimatedCostUsd. pairCount 0: no market for this language; add one in SEO market settings first.",
    {
      language: z
        .enum(SUPPORTED_LANGUAGE_CODES)
        .describe("Language to estimate."),
      brandId: brandOpt,
    },
    async ({ language, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/keywords/research-estimate?language=${language}`
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── list generated keywords (read-only) ───────────────────────────────────
  server.tool(
    "seo_list_keywords",
    "List generated keywords. short detail = {id, keyword, intent}; medium adds priority, volume, difficulty, relevance, clusterId, tags. Language-scoped: without languageCode only the brand's first SEO market language is returned. If total is 0, check languageCode/otherLanguages in the response or pass 'all' before concluding there's no data. Page with cursor.",
    {
      limit: z.number().int().min(1).max(500).optional().default(100),
      cursor: z.string().optional().describe("Cursor from previous call"),
      source: z.string().optional().describe("CSV, e.g. 'seed,expanded'"),
      intent: z
        .string()
        .optional()
        .describe("CSV: informational, commercial, navigational, transactional"),
      clusterId: z
        .string()
        .optional()
        .describe("Cluster id, 'none' (unclustered) or 'any' (clustered)"),
      q: z.string().optional().describe("Substring of keyword text"),
      hasTag: z
        .string()
        .optional()
        .describe("CSV of tags, OR match, e.g. 'geo:us-mn,geo:us-tx' (geo tags come from seo_tag_geography)"),
      volumeMin: z.number().int().min(0).optional(),
      volumeMax: z.number().int().min(0).optional(),
      kdMin: z.number().int().min(0).optional().describe("Keyword difficulty"),
      kdMax: z.number().int().min(0).optional(),
      relevanceMin: z.number().min(0).max(1).optional().describe("0-1"),
      relevanceMax: z.number().min(0).max(1).optional(),
      priorityMin: z.number().min(0).max(1).optional().describe("0-1"),
      priorityMax: z.number().min(0).max(1).optional(),
      includeDeleted: z.boolean().optional().describe("Include deleted (default no)"),
      languageCode: z
        .string()
        .optional()
        .describe(
          "en, cs, de, fr, es, pt, or 'all'. Omit = first SEO market language."
        ),
      excludedFromClustering: z.boolean().optional(),
      detail: detailParam("short"),
      brandId: brandOpt,
    },
    async ({
      limit,
      cursor,
      source,
      intent,
      clusterId,
      q,
      hasTag,
      volumeMin,
      volumeMax,
      kdMin,
      kdMax,
      relevanceMin,
      relevanceMax,
      priorityMin,
      priorityMax,
      includeDeleted,
      languageCode,
      excludedFromClustering,
      detail,
      brandId,
    }) => {
      const id = requireBrandId(brandId);
      const params = new URLSearchParams();
      params.set("limit", String(limit));
      if (cursor !== undefined) params.set("cursor", cursor);
      if (source !== undefined) params.set("source", source);
      if (intent !== undefined) params.set("intent", intent);
      if (clusterId !== undefined) params.set("clusterId", clusterId);
      if (q !== undefined) params.set("q", q);
      if (hasTag !== undefined) params.set("hasTag", hasTag);
      if (volumeMin !== undefined) params.set("volumeMin", String(volumeMin));
      if (volumeMax !== undefined) params.set("volumeMax", String(volumeMax));
      if (kdMin !== undefined) params.set("kdMin", String(kdMin));
      if (kdMax !== undefined) params.set("kdMax", String(kdMax));
      if (relevanceMin !== undefined) params.set("relevanceMin", String(relevanceMin));
      if (relevanceMax !== undefined) params.set("relevanceMax", String(relevanceMax));
      if (priorityMin !== undefined) params.set("priorityMin", String(priorityMin));
      if (priorityMax !== undefined) params.set("priorityMax", String(priorityMax));
      if (includeDeleted !== undefined) params.set("includeDeleted", String(includeDeleted));
      if (languageCode !== undefined) params.set("languageCode", languageCode);
      if (excludedFromClustering !== undefined) params.set("excludedFromClustering", String(excludedFromClustering));
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/keywords${apiQuery(params)}`
      );
      const raw = data != null && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const rawKeywords = Array.isArray(raw.keywords) ? raw.keywords : Array.isArray(data) ? data : [];
      const rows = rawKeywords.filter((k): k is Record<string, unknown> => k != null && typeof k === "object");
      const keywords = projectList(detail, rows, keywordProj);
      const nextCursor = typeof raw.nextCursor === "string" ? raw.nextCursor : null;
      const total = typeof raw.total === "number" ? raw.total : rows.length;
      const responseLanguageCode = typeof raw.languageCode === "string" ? raw.languageCode : undefined;
      const otherLanguages = Array.isArray(raw.otherLanguages) ? raw.otherLanguages : undefined;
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            count: rows.length,
            total,
            nextCursor,
            detail,
            languageCode: responseLanguageCode,
            ...(otherLanguages ? { otherLanguages } : {}),
            keywords,
          }),
        }],
      };
    }
  );

  // ── Edit a keyword (housekeeping) ─────────────────────────────────────────
  server.tool(
    "seo_edit_keyword",
    "Edit one keyword: override intent, set tags or priority, or exclude from clustering. Pass at least one of intent, userTags, priority, excludedFromClustering. Not part of the main flow.",
    {
      keywordId: z.string().min(1).describe("From seo_list_keywords."),
      intent: z
        .enum(["informational", "commercial", "navigational", "transactional"])
        .optional()
        .describe("Overrides auto-detected intent."),
      userTags: z
        .array(z.string())
        .optional()
        .describe(`Replaces all existing tags, e.g. ["enterprise"].`),
      priority: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Manual override."),
      excludedFromClustering: z
        .boolean()
        .optional()
        .describe("Holds keyword out of the next clustering pass."),
      brandId: brandOpt,
    },
    async ({ keywordId, intent, userTags, priority, excludedFromClustering, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (intent !== undefined) body.intent = intent;
      if (userTags !== undefined) body.userTags = userTags;
      if (priority !== undefined) body.priority = priority;
      if (excludedFromClustering !== undefined) body.excludedFromClustering = excludedFromClustering;
      const data = await api.patch<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/keywords/${keywordId}`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Delete a keyword (soft-delete, housekeeping) ──────────────────────────
  server.tool(
    "seo_delete_keyword",
    "Soft-delete one keyword, e.g. obvious junk; it disappears from all queries. Not part of the main flow. To only hold it out of the next clustering pass, use seo_edit_keyword with excludedFromClustering=true.",
    {
      keywordId: z.string().min(1).describe("From seo_list_keywords"),
      confirm: z.literal(true).describe("Must be true"),
      brandId: brandOpt,
    },
    async ({ keywordId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.delete<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/keywords/${keywordId}`
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Bulk-delete keywords (soft-delete, housekeeping) ──────────────────────
  server.tool(
    "seo_bulk_delete_keywords",
    "Soft-delete many SEO keywords at once (hidden from all queries). Housekeeping to clear junk or irrelevant ones, e.g. after filtering seo_list_keywords by relevanceMax. Requires confirm: true.",
    {
      keywordIds: z.array(z.string().min(1)).min(1).describe("From seo_list_keywords."),
      confirm: z.literal(true),
      brandId: brandOpt,
    },
    async ({ keywordIds, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/keywords/bulk-delete`,
        { keywordIds }
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Restore soft-deleted keywords (housekeeping) ──────────────────────────
  server.tool(
    "seo_restore_keyword",
    "Undo a soft-delete from seo_delete_keyword or seo_bulk_delete_keywords. IDs not soft-deleted are silent no-ops; `restored` counts only changed rows.",
    {
      keywordIds: z.array(z.string().min(1)).min(1).describe("From seo_list_keyword_ids with includeDeleted=true"),
      brandId: brandOpt,
    },
    async ({ keywordIds, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/keywords/restore`,
        { keywordIds }
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Bulk-edit keywords (housekeeping) ─────────────────────────────────────
  server.tool(
    "seo_bulk_edit_keywords",
    `Apply the same userTags, intent, priority and/or excludedFromClustering (at least one) to many keywords. Overwrites; requires confirm: true. Get ids via seo_list_keyword_ids with a filter. Example: {"keywordIds":["kw_1"],"excludedFromClustering":true,"confirm":true}`,
    {
      keywordIds: z.array(z.string().min(1)).min(1).describe("From seo_list_keywords or seo_list_keyword_ids."),
      intent: z
        .enum(["informational", "commercial", "navigational", "transactional"])
        .optional()
        .describe("Override detected search intent."),
      userTags: z
        .array(z.string())
        .optional()
        .describe("Replaces existing tags."),
      priority: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("0 to 1."),
      excludedFromClustering: z
        .boolean()
        .optional()
        .describe("true holds them out of the next clustering pass."),
      confirm: z.literal(true).describe("Must be true to confirm the bulk edit"),
      brandId: brandOpt,
    },
    async ({ keywordIds, intent, userTags, priority, excludedFromClustering, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = { keywordIds };
      if (intent !== undefined) body.intent = intent;
      if (userTags !== undefined) body.userTags = userTags;
      if (priority !== undefined) body.priority = priority;
      if (excludedFromClustering !== undefined) body.excludedFromClustering = excludedFromClustering;
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/keywords/bulk-update`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Filtered keyword-id export (housekeeping) ─────────────────────────────
  server.tool(
    "seo_list_keyword_ids",
    "Ids only of ALL keywords matching a filter (unpaginated), for seo_bulk_delete_keywords / seo_bulk_edit_keywords. Same filters as seo_list_keywords. Language-scoped: without languageCode only the first SEO market language, which keeps bulk ops from touching other languages. Pass 'all' only deliberately.",
    {
      source: z.string().optional().describe("CSV, e.g. 'seed,expanded'"),
      intent: z
        .string()
        .optional()
        .describe("CSV: informational, commercial, navigational, transactional"),
      clusterId: z
        .string()
        .optional()
        .describe("Cluster id, 'none' or 'any'"),
      q: z.string().optional().describe("Substring of keyword text"),
      hasTag: z
        .string()
        .optional()
        .describe("CSV of tags, OR match, e.g. 'geo:us-mn,geo:us-tx'"),
      volumeMin: z.number().int().min(0).optional(),
      volumeMax: z.number().int().min(0).optional(),
      kdMin: z.number().int().min(0).optional().describe("Keyword difficulty"),
      kdMax: z.number().int().min(0).optional(),
      relevanceMin: z.number().min(0).max(1).optional().describe("0-1"),
      relevanceMax: z.number().min(0).max(1).optional(),
      priorityMin: z.number().min(0).max(1).optional().describe("0-1"),
      priorityMax: z.number().min(0).max(1).optional(),
      includeDeleted: z.boolean().optional().describe("Include deleted (default no)"),
      languageCode: z
        .string()
        .optional()
        .describe(
          "en, cs, de, fr, es, pt, or 'all'. Omit = first SEO market language."
        ),
      excludedFromClustering: z.boolean().optional(),
      brandId: brandOpt,
    },
    async ({
      source,
      intent,
      clusterId,
      q,
      hasTag,
      volumeMin,
      volumeMax,
      kdMin,
      kdMax,
      relevanceMin,
      relevanceMax,
      priorityMin,
      priorityMax,
      includeDeleted,
      languageCode,
      excludedFromClustering,
      brandId,
    }) => {
      const id = requireBrandId(brandId);
      const params = new URLSearchParams();
      if (source !== undefined) params.set("source", source);
      if (intent !== undefined) params.set("intent", intent);
      if (clusterId !== undefined) params.set("clusterId", clusterId);
      if (q !== undefined) params.set("q", q);
      if (hasTag !== undefined) params.set("hasTag", hasTag);
      if (volumeMin !== undefined) params.set("volumeMin", String(volumeMin));
      if (volumeMax !== undefined) params.set("volumeMax", String(volumeMax));
      if (kdMin !== undefined) params.set("kdMin", String(kdMin));
      if (kdMax !== undefined) params.set("kdMax", String(kdMax));
      if (relevanceMin !== undefined) params.set("relevanceMin", String(relevanceMin));
      if (relevanceMax !== undefined) params.set("relevanceMax", String(relevanceMax));
      if (priorityMin !== undefined) params.set("priorityMin", String(priorityMin));
      if (priorityMax !== undefined) params.set("priorityMax", String(priorityMax));
      if (includeDeleted !== undefined) params.set("includeDeleted", String(includeDeleted));
      if (languageCode !== undefined) params.set("languageCode", languageCode);
      if (excludedFromClustering !== undefined) params.set("excludedFromClustering", String(excludedFromClustering));
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/keywords/ids${apiQuery(params)}`
      );
      const raw = data != null && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const ids = Array.isArray(raw.ids) ? raw.ids : [];
      const responseLanguageCode = typeof raw.languageCode === "string" ? raw.languageCode : undefined;
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({ count: ids.length, ids, languageCode: responseLanguageCode }),
        }],
      };
    }
  );

  // ── Geo pivot Stage 1 — tag keyword geography ─────────────────────────────
  server.tool(
    "seo_tag_geography",
    `Classify every keyword's geographic intent and write a geo:* tag to userTags: geo:<country>-<subdivision> (geo:us-mn), geo:<country> (geo:us), geo:none, or geo:ambiguous (place name matches several regions). Uses credits unless dryRun. Async (~1-2 min): returns {operationId, status}; poll get_job. Result has tagCounts, ambiguousKeywords (need human review) and costUsd. Already-tagged keywords are skipped unless retag. Run with dryRun first to review. Then select tagged keywords with seo_list_keywords or seo_list_keyword_ids and hasTag="geo:us-mn".`,
    {
      dryRun: z
        .boolean()
        .optional()
        .describe("Return the breakdown, write nothing. Default false."),
      retag: z
        .boolean()
        .optional()
        .describe("Re-classify already-tagged keywords too. Default false."),
      brandId: brandOpt,
    },
    async ({ dryRun, retag, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (dryRun !== undefined) body.dryRun = dryRun;
      if (retag !== undefined) body.retag = retag;
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/keywords/geo-tag`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── 3. Categorize ─────────────────────────────────────────────────────────
  server.tool(
    "seo_categorize",
    `SEO/GEO step 3: tag keywords by search intent and/or user tags, e.g. {"updates":[{"keywordId":"kw_123","intent":"commercial"}]}. Then call seo_generate_clusters.`,
    {
      updates: z
        .array(
          z.object({
            keywordId: z.string().min(1).describe("From seo_list_keywords"),
            intent: z
              .enum(["informational", "commercial", "navigational", "transactional"])
              .optional(),
            userTags: z.array(z.string()).optional(),
          })
        )
        .min(1)
        .max(500),
      brandId: brandOpt,
    },
    async ({ updates, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/categorize`,
        { updates }
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );
}
