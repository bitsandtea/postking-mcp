import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../../client.js";
import { requireBrandId } from "../../state.js";
import { detailParam, projectList, type Projector } from "../../detail.js";
import { brandDashboardUrl } from "../../links.js";
import { SUPPORTED_LANGUAGE_CODES } from "../../languages.js";
import { apiPath, apiQuery } from "../../apiPath.js";
import { unionError } from "../../inputSchemas.js";

/**
 * SEO / GEO flow — generated results listing, gap/competitor audits, and
 * publish + post-publish CTA housekeeping.
 *
 * Steps 8–9 of the canonical flow (see prompts.ts `seo_end_to_end` for the
 * source of truth): audit & publish. See src/tools/seo/index.ts for the full
 * flow doc comment.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

function slimKeywordList(arr: unknown, cap = 50): { keywords: unknown[]; total: number } {
  if (!Array.isArray(arr)) return { keywords: [], total: 0 };
  const total = arr.length;
  const keywords = arr.slice(0, cap).map((k) => {
    if (typeof k === "string") return k;
    if (k != null && typeof k === "object") {
      const ko = k as Record<string, unknown>;
      return ko.keyword ?? ko.word ?? ko.text ?? ko;
    }
    return k;
  });
  return { keywords, total };
}

const gapProj: Projector<Record<string, unknown>> = {
  short: (g) => ({
    ...(g.id != null ? { id: String(g.id) } : {}),
    ...(g.topic != null ? { topic: String(g.topic) } : {}),
    ...(g.keyword != null ? { keyword: String(g.keyword) } : {}),
  }),
  medium: (g) => ({
    ...(g.id != null ? { id: String(g.id) } : {}),
    ...(g.topic != null ? { topic: String(g.topic) } : {}),
    ...(g.keyword != null ? { keyword: String(g.keyword) } : {}),
    ...(g.searchVolume != null ? { searchVolume: g.searchVolume } : {}),
    ...(g.volume != null ? { volume: g.volume } : {}),
    ...(g.difficulty != null ? { difficulty: g.difficulty } : {}),
    ...(Array.isArray(g.competitorDomains) ? { competitorDomains: g.competitorDomains } : {}),
  }),
};

export function registerSeoResultsTools(server: McpServer) {
  // ── 6e2. List SEO results ─────────────────────────────────────────────────
  server.tool(
    "seo_list_results",
    "List content the SEO/GEO pipeline produced (blog articles, side pages, comparisons), drafts and published. Canonical list of generated content; prefer it over reconstructing from briefs.",
    {
      kind: z.enum(["all", "blog", "side_page", "comparison"]).optional().default("all"),
      status: z.string().optional().describe("Comma-separated statuses"),
      limit: z.number().int().min(1).max(200).optional().default(50),
      cursor: z.string().optional().describe("From previous page"),
      language: z
        .enum(SUPPORTED_LANGUAGE_CODES)
        .optional()
        .describe(
          "Filter by content language. Omit for all languages mixed."
        ),
      detail: detailParam("short"),
      brandId: brandOpt,
    },
    async ({ kind, status, limit, cursor, language, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const qs = new URLSearchParams();
      if (kind && kind !== "all") qs.set("kind", kind);
      if (status) qs.set("status", status);
      if (limit !== undefined) qs.set("limit", String(limit));
      if (cursor) qs.set("cursor", cursor);
      if (language !== undefined) qs.set("language", language);
      const suffix = apiQuery(qs);
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/results${suffix}`
      );
      const raw = data != null && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const rawResults = Array.isArray(raw.results) ? raw.results : [];
      const rows = rawResults.filter((r): r is Record<string, unknown> => r != null && typeof r === "object");

      const resultsProj: Projector<Record<string, unknown>> = {
        short: (r) => ({
          id: String(r.id ?? ""),
          kind: String(r.kind ?? ""),
          title: r.title != null ? String(r.title) : null,
          status: String(r.status ?? ""),
        }),
        medium: (r) => ({
          id: String(r.id ?? ""),
          kind: String(r.kind ?? ""),
          title: r.title != null ? String(r.title) : null,
          status: String(r.status ?? ""),
          slug: r.slug != null ? String(r.slug) : null,
          clusterName: r.clusterName != null ? String(r.clusterName) : null,
          generatedAt: r.generatedAt != null ? String(r.generatedAt) : null,
        }),
      };

      const results = projectList(detail, rows, resultsProj);
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            count: rows.length,
            total: raw.total ?? null,
            nextCursor: raw.nextCursor ?? null,
            detail,
            results,
            dashboardUrl: brandDashboardUrl(id, "seo_results"),
          }),
        }],
      };
    }
  );

  // ── 8. Gap analysis ──────────────────────────────────────────────────────
  server.tool(
    "seo_gap",
    "Find content gaps: topics competitors cover but the brand doesn't. detail=medium adds searchVolume, difficulty, competitorDomains.",
    {
      detail: detailParam("short"),
      brandId: brandOpt,
    },
    async ({ detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/gap-analysis`
      );
      if (detail === "full") {
        return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
      }
      const raw = data != null && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const rawGaps = Array.isArray(raw.gaps) ? raw.gaps
        : Array.isArray(raw.opportunities) ? raw.opportunities
        : Array.isArray(data) ? data
        : null;
      if (rawGaps === null) {
        // Unknown shape — return as-is compactly
        return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
      }
      const rows = rawGaps.filter((g): g is Record<string, unknown> => g != null && typeof g === "object");
      const gaps = projectList(detail, rows, gapProj);
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({ count: rows.length, detail, gaps }),
        }],
      };
    }
  );

  // ── 8b. Cannibalization audit report ─────────────────────────────────────
  server.tool(
    "seo_cannibalization_report",
    "Read-only, free. Finds near-duplicates among already published articles (embedding similarity + shared Search Console queries). Returns groups with winnerArticleId (proposed canonical) and members with a proposedAction each (keep, merge, noindex_only, manual_review). signals shows which detection ran (gsc:false = no Search Console, embeddings only). To prevent new duplicates before writing, use seo_check_cannibalization.",
    {
      language: z
        .enum(SUPPORTED_LANGUAGE_CODES)
        .optional()
        .describe(
          "Audit one content language. Omit for all languages together."
        ),
      brandId: brandOpt,
    },
    async ({ language, brandId }) => {
      const id = requireBrandId(brandId);
      const qs = new URLSearchParams();
      if (language !== undefined) qs.set("language", language);
      const suffix = apiQuery(qs);
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/cannibalization-report${suffix}`
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── 9. Competitor diff ────────────────────────────────────────────────────
  server.tool(
    "seo_competitor",
    "Compare the brand's keyword coverage with a competitor domain. Buckets: overlapping, brandUnique, competitorOnly. short = totals only; medium = up to 50 keywords per bucket.",
    {
      competitorDomain: z.string().describe("e.g. 'competitor.com'"),
      detail: detailParam("short"),
      brandId: brandOpt,
    },
    async ({ competitorDomain, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/competitor-diff`,
        { competitorDomain }
      );
      if (detail === "full") {
        return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
      }
      const raw = data != null && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const overlapping = slimKeywordList(raw.overlapping ?? raw.overlap);
      const brandUnique = slimKeywordList(raw.brandOnly ?? raw.unique ?? raw.brandUnique);
      const competitorOnly = slimKeywordList(raw.competitorOnly ?? raw.competitorUnique);
      if (detail === "short") {
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              detail,
              overlapping: { total: overlapping.total },
              brandUnique: { total: brandUnique.total },
              competitorOnly: { total: competitorOnly.total },
            }),
          }],
        };
      }
      // medium
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({ detail, overlapping, brandUnique, competitorOnly }),
        }],
      };
    }
  );

  // ── 11. Publish ───────────────────────────────────────────────────────────
  server.tool(
    "seo_publish_article",
    "Step 10. Publish or schedule a roadmap-generated article to a publication. On free tier may return FREE_CAP_REACHED with a checkoutUrl.",
    {
      articleId: z.string(),
      publicationId: z.string().optional(),
      scheduledAt: z
        .string()
        .optional()
        .describe("ISO 8601. Omit to publish now."),
      connectionIds: z
        .array(z.string())
        .optional()
        .describe("External publishing connection ids (WordPress, Medium, ...)"),
      brandId: brandOpt,
    },
    async ({ articleId, publicationId, scheduledAt, connectionIds, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/blogs/${articleId}/publish`,
        { publicationId, scheduledAt, connectionIds }
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── 12. Auto-assign side-page CTAs to blog articles (post-publish) ────────
  server.tool(
    "seo_auto_assign_cta",
    "Optional last step after blogs are published: matches each article's keywords to published side pages and writes a CTA onto the article. Skips blogs with a CTA and Webflow-synced ones by default (edits don't push back to Webflow). Synchronous; returns counts and per-blog results. Max 50 ids per call; batch larger sets.",
    {
      blogIds: z
        .union([
          z.array(z.string().min(1)).min(1).max(50),
          z.literal("all"),
        ], { error: unionError })
        .describe(`Up to 50 blog ids, or "all".`),
      overwriteExisting: z
        .boolean()
        .optional()
        .describe("Replace existing CTAs (default false)."),
      skipWebflowSynced: z
        .boolean()
        .optional()
        .describe("Default true."),
      brandId: brandOpt,
    },
    async ({ blogIds, overwriteExisting, skipWebflowSynced, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = { blogIds };
      if (overwriteExisting !== undefined) body.overwriteExisting = overwriteExisting;
      if (skipWebflowSynced !== undefined) body.skipWebflowSynced = skipWebflowSynced;
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/auto-assign-cta`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );
}
