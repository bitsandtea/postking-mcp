import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { detailParam, project, projectList, truncate, type Projector } from "../detail.js";
import { brandDashboardUrl } from "../links.js";
import { etaFor } from "../etas.js";
import { apiPath } from "../apiPath.js";

/**
 * Competitors intelligence tools.
 *
 * Canonical agent flow (see `competitor_intelligence` guided prompt for the
 * source of truth):
 *   1. Probe        → competitor_probe, competitor_probe_status
 *   2. Classify     → competitor_probe_classify (per candidate)
 *   3. Add          → competitor_add (batch domains)
 *   4. Analyze      → competitor_analyze (async; poll get_job)
 *   5. Comparison   → competitor_get_comparison / competitor_recompute_comparison
 *   6. Overview     → competitor_get_overview / competitor_generate_overview (async; poll get_job)
 *
 * Read-only tools: competitor_list, competitor_get_comparison, competitor_get_overview,
 *   competitor_probe_status, competitor_comparison_sources.
 * Write tools: competitor_add, competitor_update, competitor_delete, competitor_analyze,
 *   competitor_refresh, competitor_recompute_comparison, competitor_generate_overview,
 *   competitor_probe, competitor_probe_classify.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

// ── Projectors ────────────────────────────────────────────────────────────────

const competitorProj: Projector<Record<string, unknown>> = {
  short: (r) => ({
    id: r.id,
    domain: r.domain,
    analysisState: r.analysisState,
  }),
  medium: (r) => ({
    id: r.id,
    domain: r.domain,
    analysisState: r.analysisState,
    source: r.source,
    creditsCharged: r.creditsCharged,
    lastError: r.lastError,
    addedAt: r.addedAt,
    lastCrawledAt: r.lastCrawledAt,
    cacheSource: r.cacheSource,
  }),
};

const comparisonProj: Projector<Record<string, unknown>> = {
  short: (r) => ({
    id: r.id,
    generatedAt: r.generatedAt,
    competitorCount: Array.isArray(r.competitorIds) ? (r.competitorIds as string[]).length : 0,
  }),
  medium: (r) => ({
    id: r.id,
    generatedAt: r.generatedAt,
    competitorCount: Array.isArray(r.competitorIds) ? (r.competitorIds as string[]).length : 0,
    overviewGeneratedAt: r.overviewGeneratedAt,
    overviewSummary: r.overviewSummary,
  }),
};

const overviewProj: Projector<Record<string, unknown>> = {
  short: (r) => ({
    generatedAt: r.generatedAt,
    actionCount: Array.isArray(r.topActions) ? (r.topActions as unknown[]).length : 0,
  }),
  medium: (r) => ({
    generatedAt: r.generatedAt,
    topActions: r.topActions,
    summary: truncate(r.summary as unknown, 400),
  }),
};

// ── Tool registration ─────────────────────────────────────────────────────────

export function registerCompetitorTools(server: McpServer) {
  // ── competitor_list ──────────────────────────────────────────────────────────
  server.tool(
    "competitor_list",
    `List the brand's tracked competitors, with a dashboard link to the Competitors tab. Competitors added via competitor_probe_classify (direct), SEO competitors or cluster approval stay analysisState "pending", unanalyzed until you call competitor_analyze (50 credits each unless the free slot is unused; subscription required after that).`,
    { detail: detailParam("short"), brandId: brandOpt },
    async ({ detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/competitors`);
      const raw = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const items = Array.isArray(raw.items)
        ? (raw.items as unknown[]).filter((r): r is Record<string, unknown> => !!r && typeof r === "object")
        : [];
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              count: items.length,
              detail,
              competitors: projectList(detail, items, competitorProj).map((row) => {
                const r = row as Record<string, unknown>;
                return r.analysisState === "pending"
                  ? { ...r, hint: "Pending: not analyzed yet. Call competitor_analyze (50 credits unless free slot unused)." }
                  : row;
              }),
              dashboardUrl: brandDashboardUrl(id, "seo_competitors"),
              creditBalance: (raw as Record<string, unknown>).creditBalance,
              requiresDeleteDown: (raw as Record<string, unknown>).requiresDeleteDown,
            }),
          },
        ],
      };
    }
  );

  // ── competitor_add ───────────────────────────────────────────────────────────
  server.tool(
    "competitor_add",
    `Add competitor domains to the brand; each is crawled and profile-analyzed. Async (about 2-5 min): returns operationId, poll get_job until state=completed. Competitors added other ways (probe-classify, SEO competitors, cluster approval) stay analysisState "pending" until competitor_analyze; 50 credits each unless the free slot is unused, subscription required after that.`,
    {
      domains: z
        .array(z.string().min(1))
        .min(1)
        .max(20)
        .describe("e.g. ['acme.com', 'rival.io']"),
      brandId: brandOpt,
    },
    async ({ domains, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/competitors`, { domains });
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── competitor_update ────────────────────────────────────────────────────────
  server.tool(
    "competitor_update",
    [
      "Update a competitor's settings.",
      "Currently supports toggling excludeFromSeoPull (removes the domain from keyword-gap pull without deleting it).",
      "Send an empty body to restore a soft-deleted competitor.",
    ].join(" "),
    {
      competitorId: z.string().describe("BrandCompetitor ID to update."),
      excludeFromSeoPull: z
        .boolean()
        .optional()
        .describe("When true, excludes this competitor from the SEO keyword-pull. Omit to restore a soft-deleted row."),
      brandId: brandOpt,
    },
    async ({ competitorId, excludeFromSeoPull, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (excludeFromSeoPull !== undefined) body.excludeFromSeoPull = excludeFromSeoPull;
      const data = await api.patch<unknown>(
        apiPath`/api/agent/v1/brands/${id}/competitors/${competitorId}`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data ?? { ok: true }) }] };
    }
  );

  // ── competitor_delete ────────────────────────────────────────────────────────
  server.tool(
    "competitor_delete",
    [
      "Soft-delete a tracked competitor from the brand.",
      "No credits are refunded. Use competitor_update (empty body) to restore.",
    ].join(" "),
    {
      competitorId: z.string().describe("BrandCompetitor ID to delete."),
      brandId: brandOpt,
    },
    async ({ competitorId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.delete<unknown>(
        apiPath`/api/agent/v1/brands/${id}/competitors/${competitorId}`
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data ?? { ok: true }) }] };
    }
  );

  // ── competitor_analyze ───────────────────────────────────────────────────────
  server.tool(
    "competitor_analyze",
    "Analyze (or retry) competitor rows that are pending or failed; create rows with competitor_add. Rows added via probe-classify, SEO competitors or cluster approval are pending and NOT analyzed until this is called. Costs 50 credits each unless the free slot is unused; after that a subscription is required. Async: returns { operationId, status }; poll get_job until state=completed (~2–5 min).",
    {
      brandCompetitorIds: z
        .array(z.string().min(1))
        .min(1)
        .max(20)
        .describe("BrandCompetitor row ids."),
      brandId: brandOpt,
    },
    async ({ brandCompetitorIds, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/competitors/analyze`,
        { brandCompetitorIds }
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── competitor_refresh ───────────────────────────────────────────────────────
  server.tool(
    "competitor_refresh",
    "Re-crawl and re-profile all active competitors. Async: returns operationId; poll get_job until state=completed (~2-5 min).",
    { brandId: brandOpt },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/competitors/refresh-all`,
        {}
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── competitor_get_comparison ────────────────────────────────────────────────
  server.tool(
    "competitor_get_comparison",
    "Get the brand's head-to-head competitor comparison. Returns null if none yet; generate with competitor_recompute_comparison. detail=medium gives summary, strengths, weaknesses.",
    { detail: detailParam("full"), brandId: brandOpt },
    async ({ detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/competitors/comparison`);
      const raw = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const comparison = raw.comparison != null && typeof raw.comparison === "object"
        ? (raw.comparison as Record<string, unknown>)
        : null;
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              comparison: comparison ? project(detail, comparison, comparisonProj) : null,
            }),
          },
        ],
      };
    }
  );

  // ── competitor_recompute_comparison ──────────────────────────────────────────
  server.tool(
    "competitor_recompute_comparison",
    "Recompute the head-to-head comparison, e.g. after adding or re-analyzing competitors. 20 credits; free with no analyzed competitor, refunded if it fails.",
    { brandId: brandOpt },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/competitors/comparison/recompute`,
        {}
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data ?? { ok: true }) }] };
    }
  );

  // ── competitor_get_overview ──────────────────────────────────────────────────
  server.tool(
    "competitor_get_overview",
    "Get the brand's competitive landscape overview. Returns null if none exists; create one with competitor_generate_overview.",
    { detail: detailParam("full"), brandId: brandOpt },
    async ({ detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/competitors/overview`);
      const raw = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const overview = raw.overview != null && typeof raw.overview === "object"
        ? (raw.overview as Record<string, unknown>)
        : raw.id != null
        ? raw
        : null;
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              overview: overview ? project(detail, overview, overviewProj) : null,
            }),
          },
        ],
      };
    }
  );

  // ── competitor_generate_overview ─────────────────────────────────────────────
  server.tool(
    "competitor_generate_overview",
    (() => {
      const eta = etaFor("competitor_overview");
      return [
        "Async. Generate the competitive landscape overview (uses ~20 credits).",
        "Returns { operationId, status } — poll get_job until state=completed.",
        ...(eta ? [`Typically takes ${eta}.`] : []),
      ].join(" ");
    })(),
    { brandId: brandOpt },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/competitors/overview`,
        {}
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── competitor_comparison_sources ────────────────────────────────────────────
  server.tool(
    "competitor_comparison_sources",
    "List raw source records (URLs, snippets, timestamps) behind the competitive comparison, to audit its accuracy.",
    { brandId: brandOpt },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/competitors/comparison/sources`
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── competitor_probe ─────────────────────────────────────────────────────────
  server.tool(
    "competitor_probe",
    "Start automatic competitor discovery by web crawl (10 credits, refunded if nothing is found). Returns { started: true }, or { alreadyRan, status } if a result exists. Poll competitor_probe_status, then accept/reject candidates with competitor_probe_classify.",
    { brandId: brandOpt },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/competitors/probe`,
        {}
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── competitor_probe_status ──────────────────────────────────────────────────
  server.tool(
    "competitor_probe_status",
    "Status of the competitor discovery probe: pending | running | completed | failed. When completed, returns candidates (domains) ready for classification.",
    { brandId: brandOpt },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/competitors/probe`
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── competitor_probe_classify ────────────────────────────────────────────────
  server.tool(
    "competitor_probe_classify",
    "Classify a discovered or manually added competitor candidate, one domain per call. Probe must be completed first. direct adds a tracked competitor as pending: not analyzed until competitor_analyze (50 credits each unless the free slot is unused; subscription required after that). similar / not_relevant only update the probe. Returns the full candidates list.",
    {
      domain: z.string().min(1).describe("e.g. 'rival.io'"),
      classification: z
        .enum(["direct", "similar", "not_relevant"])
        .describe(
          "direct = head-to-head; similar = adjacent market; not_relevant = not a competitor."
        ),
      name: z
        .string()
        .optional()
        .describe("Readable name, for manual adds."),
      brandId: brandOpt,
    },
    async ({ domain, classification, name, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = { domain, classification };
      if (name !== undefined) body.name = name;
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/competitors/probe/classify`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );
}
