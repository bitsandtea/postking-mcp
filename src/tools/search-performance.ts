import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { detailParam, projectList } from "../detail.js";
import { brandDashboardUrl } from "../links.js";
import {
  AI_VISIBILITY_SECTIONS,
  SEARCH_PERFORMANCE_SECTIONS,
  aiCitationQueryProj,
  asObj,
  asRows,
  shapeAiVisibility,
  shapeSearchPerformance,
  sourceProj,
  worklistProj,
} from "./search-performance-shape.js";
import { registerIndexStatusTools } from "./index-status.js";
import { registerSearchGoogleAiTool } from "./search-google-ai.js";
import { apiPath, apiQuery } from "../apiPath.js";

/**
 * Search Performance + AI Visibility — read-only reporting surface over the
 * Search Console / Bing Webmaster / GA4 connectors and the Deep AI Dive
 * (GEO visibility) engine. Every tool here proxies an existing dashboard
 * read model (PostKing's `src/services/search-performance/**`,
 * `src/services/geo-visibility/**`) via `/api/agent/v1/brands/{id}/...` — no
 * aggregation happens here, only response shaping to fit the ~8,000-char
 * BrandMind thread budget (`enforceThreadBudget` hard-truncates mid-JSON).
 * The projectors/shapers themselves live in `./search-performance-shape.js`.
 *
 * Canonical flow (see docs/98-search-console-mcp/00-plan.md Step 4):
 *   search_sources (is a connector even live?)
 *     → search_performance (SEO clicks/impressions/CTR/position + GA4 sessions/engagement)
 *     → search_ai_visibility / search_ai_citations (AI-answer-engine visibility)
 *     → search_worklist ("do this next", synthesized from all of the above)
 *     → feed gaps into seo_create_custom_brief / seo_generate_side_page.
 *
 * `spentUsd`/`costUsd` never appear in any of these payloads — the server's
 * `stripProviderSpendFields` already strips them from GEO DTOs before this
 * tool ever sees the response; use `creditsCharged` instead.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

const DAYS = z.union([z.literal(7), z.literal(28), z.literal(90), z.literal(180), z.literal(480)]);
// ── Tool registration ─────────────────────────────────────────────────────

export function registerSearchPerformanceTools(server: McpServer) {
  registerIndexStatusTools(server);
  registerSearchGoogleAiTool(server);

  // ── search_performance ────────────────────────────────────────────────
  server.tool(
    "search_performance",
    "Search Console (Google/Bing) + GA4 performance for the brand. Choose slices with sections: summary (Search Console totals per provider; never GA4), queries, pages, timeseries (clicks/impressions), analytics (GA4 sessions, engagement, revenue, AI referrals, channels), funnel (experimental; null unless search and GA both connected), content (per-article SEO+GA4). queries/pages are paged: call again with offset=nextOffset (null = done). Sorted by clicks then impressions. detail: short = headline numbers, no timeseries; medium = capped breakdowns, weekly timeseries; full = raw, timeseries limited to last limit points. One page's queries, trend and citations: search_page_performance. No connected source (see search_sources) returns an empty summary, not an error.",
    {
      days: DAYS.optional().default(90).describe("Lookback days: 7, 28, 90, 180 or 480. Default 90."),
      provider: z
        .enum(["google_search_console", "bing_webmaster", "google_analytics"])
        .optional()
        .describe(
          "Filter summary/timeseries to one source. Omit for all. 'google_analytics' gives empty summary and adds analytics."
        ),
      origin: z
        .enum(["POSTKING", "POSTKING_EXTERNAL", "IMPORTED", "EXTERNAL"])
        .optional()
        .describe("Content-asset origin filter; usually omit."),
      sections: z
        .array(z.enum(SEARCH_PERFORMANCE_SECTIONS))
        .optional()
        .default(["summary", "analytics"])
        .describe(
          "Default ['summary','analytics']."
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .default(25)
        .describe("Rows for queries/pages (default 25, max 1000); other lists capped at 200."),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .default(0)
        .describe("Rows to skip in queries/pages."),
      granularity: z.enum(["day", "week", "month"]).optional().default("week").describe("Timeseries bucket, default week."),
      host: z
        .string()
        .optional()
        .describe(
          "GA4 hostname filter (analytics, funnel): 'marketing' (default, brand's own site only), 'all', or a hostname. Unfiltered until host data syncs."
        ),
      detail: detailParam("short"),
      brandId: brandOpt,
    },
    async ({ days, provider, origin, sections, limit, offset, granularity, host, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const qs = new URLSearchParams();
      qs.set("days", String(days));
      qs.set("limit", String(limit));
      qs.set("offset", String(offset));
      if (provider) qs.set("provider", provider);
      if (origin) qs.set("origin", origin);
      if (host) qs.set("host", host);
      const suffix = apiQuery(qs);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/search-performance${suffix}`);
      const result = shapeSearchPerformance(data, { days, provider, sections, limit, offset, granularity, detail });
      result.dashboardUrl = brandDashboardUrl(id, "search_performance");
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  // ── search_ai_visibility ─────────────────────────────────────────────
  server.tool(
    "search_ai_visibility",
    "AI answer engine visibility (Google AI Overview, ChatGPT, Perplexity, Claude): brand mentions/citations vs competitors, by topic. Below Starter (PRO) tier returns an empty readout, not an error. Choose slices with sections. Payload can be 30-80KB: keep detail short; use full with a small limit on one section.",
    {
      days: DAYS.optional().default(90).describe("Lookback window."),
      market: z.string().optional().describe("Configured market key. Omit for worldwide. Unknown key returns empty."),
      sections: z
        .array(z.enum(AI_VISIBILITY_SECTIONS))
        .optional()
        .default(["summary", "coverage", "outreach"])
        .describe(
          "summary = blended coverage, latest run; coverage = by topic; outreach = targets; leaderboard = citations; competitors = footprints and brand matrix; channels = channel/domain mix, trend; runs = history; confidence = per topic."
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .default(12)
        .describe(
          "Max rows in every list, including citations. Each capped list reports its *Total."
        ),
      detail: detailParam("short"),
      brandId: brandOpt,
    },
    async ({ days, market, sections, limit, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const qs = new URLSearchParams();
      qs.set("days", String(days));
      if (market) qs.set("market", market);
      const suffix = apiQuery(qs);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/search-performance/ai-visibility${suffix}`);
      const result = shapeAiVisibility(data, { days, market: market ?? null, limit, detail, sections });
      result.dashboardUrl = brandDashboardUrl(id, "search_performance");
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  // ── search_ai_citations ──────────────────────────────────────────────
  server.tool(
    "search_ai_citations",
    "Bing Copilot AI Performance citations: daily counts plus latest grounding-query and cited-page snapshots, from an imported Bing CSV export. Bing-reported data, unlike search_ai_visibility (probed AI engines). Empty (not an error) if no Bing Webmaster connection or no CSV imported.",
    {
      limit: z.number().int().min(1).max(200).optional().default(25).describe("Max rows per array; daily keeps the most recent."),
      detail: detailParam("short"),
      brandId: brandOpt,
    },
    async ({ limit, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/search-performance/ai-citations`);
      const raw = asObj(data);
      const dailyRows = asRows(raw.daily);
      const dailySliced = dailyRows.slice(-limit);
      const queryShot = raw.latestQuerySnapshot != null && typeof raw.latestQuerySnapshot === "object" ? asObj(raw.latestQuerySnapshot) : null;
      const pageShot = raw.latestPageSnapshot != null && typeof raw.latestPageSnapshot === "object" ? asObj(raw.latestPageSnapshot) : null;
      const queryRows = queryShot ? asRows(queryShot.rows) : [];
      const pageRows = pageShot ? asRows(pageShot.rows) : [];

      const result: Record<string, unknown> = {
        success: raw.success ?? true,
        detail,
        daily: dailySliced.map((d) => ({ date: d.date, citations: d.citations, citedPages: d.citedPages })),
        dailyTotal: dailyRows.length,
        latestQuerySnapshot: queryShot
          ? { exportDate: queryShot.exportDate, rows: projectList(detail, queryRows.slice(0, limit), aiCitationQueryProj), rowsTotal: queryRows.length }
          : null,
        latestPageSnapshot: pageShot
          ? {
              exportDate: pageShot.exportDate,
              rows: pageRows.slice(0, limit).map((p) => ({ page: p.page, citations: p.citations })),
              rowsTotal: pageRows.length,
            }
          : null,
      };

      const count = dailySliced.length + Math.min(queryRows.length, limit) + Math.min(pageRows.length, limit);
      const total = dailyRows.length + queryRows.length + pageRows.length;
      const truncated = count < total;
      result.count = count;
      result.total = total;
      result.truncated = truncated;
      result.dashboardUrl = brandDashboardUrl(id, "search_performance");
      if (truncated) {
        result.note = `Showing ${count} of ${total} rows. Raise \`limit\` (max 200) to see more.`;
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  // ── search_worklist ──────────────────────────────────────────────────
  server.tool(
    "search_worklist",
    "Ranked 'do this next' SEO and GEO actions, synthesized from search_performance, search_ai_visibility and search_ai_citations (e.g. pages losing clicks, gap queries with no page, outreach targets). Item kind is seo or geo. Close gaps with seo_create_custom_brief or seo_generate_side_page.",
    {
      days: DAYS.optional().default(90).describe("Lookback days."),
      limit: z.number().int().min(1).max(200).optional().default(25),
      detail: detailParam("short"),
      brandId: brandOpt,
    },
    async ({ days, limit, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const qs = new URLSearchParams();
      qs.set("days", String(days));
      const suffix = apiQuery(qs);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/search-performance/worklist${suffix}`);
      const rawObj = asObj(data);
      const rows = Array.isArray(data) ? asRows(data) : asRows(rawObj.items ?? rawObj.worklist);
      const sliced = rows.slice(0, limit);
      const truncated = sliced.length < rows.length;

      const result: Record<string, unknown> = {
        items: projectList(detail, sliced, worklistProj),
        count: sliced.length,
        total: rows.length,
        truncated,
        detail,
        dashboardUrl: brandDashboardUrl(id, "search_performance"),
      };
      if (truncated) {
        result.note = `Showing ${sliced.length} of ${rows.length} worklist items. Raise \`limit\` (max 200) to see the rest.`;
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  // ── search_page_journey ──────────────────────────────────────────────
  server.tool(
    "search_page_journey",
    "What visitors do on one page after landing: time, scroll depth, drop-off section, clicks. Returns suggestions (what to change), summary, sections, ctas, and pages (other tracked pages). Use before editing a page or to check a change's effect. Free. First-party tracking, not Google Analytics. PostKing-served pages are tracked automatically; for externally hosted sites with no data, install returns the snippet and a brief for the site builder.",
    {
      host: z.string().optional().describe("From pages. Omit host and path for the most-visited page."),
      path: z.string().optional().describe("e.g. /pricing. Omit for the most-visited page."),
      days: z.number().int().min(1).max(365).optional().default(28).describe("1-365, default 28."),
      limit: z.number().int().min(1).max(50).optional().default(15).describe("Max rows per sections/ctas/pages. Default 15, max 50."),
      brandId: brandOpt,
    },
    async ({ host, path, days, limit, brandId }) => {
      const id = requireBrandId(brandId);
      const qs = new URLSearchParams();
      qs.set("days", String(days));
      if (host) qs.set("host", host);
      if (path) qs.set("path", path);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/search-performance/page-journey${apiQuery(qs)}`);
      const result: Record<string, unknown> = { ...asObj(data) };
      const totals: Record<string, number> = {};
      for (const key of ["sections", "ctas", "pages"] as const) {
        const rows = asRows(result[key]);
        if (rows.length > limit) {
          result[key] = rows.slice(0, limit);
          totals[`${key}Total`] = rows.length;
        }
      }
      if (Object.keys(totals).length > 0) {
        Object.assign(result, totals, { truncated: true });
      }
      result.dashboardUrl = brandDashboardUrl(id, "search_performance");
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  // ── search_page_performance ──────────────────────────────────────────
  server.tool(
    "search_page_performance",
    "Search performance for ONE page URL (article, landing or side page): Google Search Console and Bing totals, top queries (Google only), weekly timeseries, ga4 engagement, googleAi (AI Overviews/AI Mode clicks and impressions, no queries), bingAiCitations. Free, reads synced data. Null sections are explained in notes. Per-page Bing grounding queries aren't stored; use search_ai_citations for site-wide. Use before refreshing an article; for site-wide numbers use search_performance.",
    {
      url: z.string().min(1).describe("Full page URL (www, slash, tracking params don't matter)"),
      days: DAYS.optional().default(90).describe("Lookback days. Default 90."),
      limit: z.number().int().min(1).max(1000).optional().default(50).describe("Max queries, by impressions. Default 50."),
      offset: z.number().int().min(0).optional().default(0).describe("Skip queries; pass previous nextOffset."),
      brandId: brandOpt,
    },
    async ({ url, days, limit, offset, brandId }) => {
      const id = requireBrandId(brandId);
      const qs = new URLSearchParams({ url, days: String(days), limit: String(limit), offset: String(offset) });
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/search-performance/page${apiQuery(qs)}`);
      const result: Record<string, unknown> = { ...asObj(data), dashboardUrl: brandDashboardUrl(id, "search_performance") };
      const queriesTotal = result.queriesTotal;
      if (typeof queriesTotal === "number") {
        const returned = asRows(result.queries).length;
        const next = offset + returned;
        const more = next < queriesTotal;
        result.nextOffset = more ? next : null;
        result.truncated = more;
        if (returned > 0 && (more || offset > 0)) {
          result.note = `Showing ${offset + 1}-${next} of ${queriesTotal} queries.${more ? ` Call again with offset=${next} for the next page.` : ""}`;
        }
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  // ── search_sources ───────────────────────────────────────────────────
  server.tool(
    "search_sources",
    "List the brand's connected search sources (Google Search Console, Bing Webmaster, Google Analytics) with site URL and connection status. Check first to see whether search_performance/search_ai_citations have data. detail='medium' adds authType, lastSyncedAt, lastError.",
    {
      detail: detailParam("full"),
      brandId: brandOpt,
    },
    async ({ detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/search-sources`);
      const raw = asObj(data);
      const rows = asRows(raw.connections);
      const result = {
        success: raw.success ?? true,
        connections: projectList(detail, rows, sourceProj),
        count: rows.length,
        total: rows.length,
        truncated: false,
        detail,
        dashboardUrl: brandDashboardUrl(id, "search_performance"),
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );
}
