import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ApiError, api } from "../client.js";
import { requireBrandId } from "../state.js";
import { brandDashboardUrl } from "../links.js";
import { asObj, asRows } from "./search-performance-shape.js";
import { apiPath, apiQuery, apiRaw } from "../apiPath.js";

/**
 * Feature 165 — Google index status for published pages. Proxies
 * `GET/POST /api/agent/v1/brands/{id}/search-performance/index-status[/check]`
 * (PostKing `types/index-status.ts`). Statuses come from Google Search Console
 * URL Inspection; no aggregation happens here, only compact shaping.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

// Mirrors INDEX_STATUS_BUCKETS in PostKing types/index-status.ts.
export const INDEX_STATUS_BUCKETS = [
  "pending",
  "indexed",
  "noindex_intended",
  "blocked",
  "page_error",
  "other_canonical",
  "crawled_not_indexed",
  "discovered_not_crawled",
  "unknown_to_google",
  "outside_property",
  "error",
] as const;

export const INDEX_CONTENT_TYPES = ["article", "category", "side_page", "landing_page", "blog_index"] as const;

function str(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}

/** One row, compact: canonicals only when Google's differs from the page's own. */
export function shapeIndexRow(r: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    url: r.url,
    contentType: r.contentType,
    bucket: r.bucket,
    coverageState: str(r.coverageState),
    lastCrawlAt: str(r.lastCrawlAt),
    inspectedAt: str(r.inspectedAt),
  };
  const google = str(r.googleCanonical);
  const user = str(r.userCanonical);
  if (google && google !== user) {
    out.googleCanonical = google;
    if (user) out.userCanonical = user;
  }
  const err = str(r.lastError);
  if (err) out.lastError = err;
  return out;
}

export function shapeIndexStatusList(data: unknown, limit: number, offset: number): Record<string, unknown> {
  const raw = asObj(data);
  const summary = asObj(raw.summary);
  const rows = asRows(raw.rows);
  const total = typeof summary.total === "number" ? summary.total : rows.length;
  const counts = asObj(summary.counts);
  // Zero buckets are noise for an agent; keep only buckets that have pages.
  const nonZero = Object.fromEntries(Object.entries(counts).filter(([, n]) => typeof n === "number" && n > 0));
  const quota = summary.quota != null && typeof summary.quota === "object" ? asObj(summary.quota) : null;
  const result: Record<string, unknown> = {
    connected: summary.connected === true,
    total,
    counts: nonZero,
    quota: quota ? { cap: quota.cap, usedToday: quota.usedToday, resetsAt: quota.resetsAt } : null,
    rows: rows.map(shapeIndexRow),
    count: rows.length,
    offset,
  };
  if (summary.connected !== true) {
    result.note = "No Google Search Console connection is active for this brand, so no pages are being inspected. Connect one (see `search_sources`).";
  } else if (offset + rows.length < total) {
    // `total` is the brand-wide count, so only hint at more when a bucket filter isn't narrowing it.
    result.note = `Showing ${rows.length} rows from offset ${offset}. Raise \`offset\` (limit max 500, requested ${limit}) to page; filter with \`bucket\`.`;
  }
  return result;
}

function checkErrorMessage(err: ApiError, resetsAt: string | null): string | null {
  if (err.status === 404) {
    return "That URL is not a live published page of this brand, so it is not tracked. Use the exact live URL from `search_index_status` (or `list_blogs`/`list_side_pages`/`list_landing_pages`).";
  }
  if (err.status === 409) {
    return "No active Google Search Console connection for this brand. Connect one in the dashboard (see `search_sources`), then retry.";
  }
  if (err.status === 429) {
    const when = resetsAt ?? "midnight Pacific time";
    return `Daily URL Inspection limit reached for this property (1,500 checks/day). Checks resume at ${when}. The automatic spread-out checks will keep running; do not retry before then.`;
  }
  return null;
}

export function registerIndexStatusTools(server: McpServer) {
  server.tool(
    "search_index_status",
    [
      "Which of the brand's published pages Google has indexed, and why not for the rest. Returns `summary` counts per bucket first (plus Search Console check quota), then rows {url, contentType, bucket, coverageState, lastCrawlAt, inspectedAt}; Google's canonical is included only when it differs from the page's own. Free, reads stored results.",
      "Statuses come from Google Search Console URL Inspection and refresh automatically: checks run spread across the day (cap 1,500 per Search Console property per day, resets at midnight Pacific), new pages get their first check about 24h after publish. A page can show `pending` until then.",
      "Buckets: indexed = in Google. pending = not checked yet. noindex_intended = we set noindex on purpose (fine). blocked = robots.txt or a noindex we did not set stops Google (fix the block). page_error = Google could not load it (404, soft 404, server error, redirect error, access denied). other_canonical = Google chose a different URL as canonical (duplicate content; consolidate or differentiate). crawled_not_indexed = Google read it but chose not to index (improve quality, add internal links). discovered_not_crawled = Google knows the URL but has not visited it yet (add internal links, wait). unknown_to_google = Google has not found it (link to it, submit the sitemap). outside_property = the page's host is not covered by the connected Search Console property. error = the check itself failed; it is retried automatically.",
      "Filter with `bucket` / `contentType`, or pass `url` for one page (exact match). Use `search_index_check` to re-inspect one page right now.",
    ].join(" "),
    {
      bucket: z.enum(INDEX_STATUS_BUCKETS).optional().describe("Only pages in this bucket. Problem buckets: blocked, page_error, other_canonical, crawled_not_indexed, discovered_not_crawled, unknown_to_google."),
      contentType: z.enum(INDEX_CONTENT_TYPES).optional().describe("Only this kind of page."),
      url: z.string().min(1).optional().describe("Exact page URL to look up."),
      limit: z.number().int().min(1).max(500).optional().default(50).describe("Max rows (default 50, max 500)."),
      offset: z.number().int().min(0).optional().default(0).describe("Rows to skip, for paging."),
      brandId: brandOpt,
    },
    async ({ bucket, contentType, url, limit, offset, brandId }) => {
      const id = requireBrandId(brandId);
      const qs = new URLSearchParams({ limit: String(limit), offset: String(offset) });
      if (bucket) qs.set("bucket", bucket);
      if (contentType) qs.set("contentType", contentType);
      if (url) qs.set("url", url);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/search-performance/index-status${apiQuery(qs)}`);
      const result = shapeIndexStatusList(data, limit, offset);
      result.dashboardUrl = brandDashboardUrl(id, "search_performance");
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  server.tool(
    "search_index_check",
    [
      "Re-inspect ONE published page with Google Search Console URL Inspection right now and return its fresh index status {url, bucket, coverageState, lastCrawlAt, inspectedAt}. Use after fixing a problem (see `search_index_status`) to confirm the result without waiting for the automatic cycle.",
      "Spends one of the brand property's 1,500 daily URL Inspection checks (shared with the automatic checks; resets at midnight Pacific), so check only pages you actually changed or need an answer on. Not for bulk use: the automatic schedule already covers every page.",
      "Errors: the URL must be a live published page of this brand; the brand needs an active Google Search Console connection; when the daily limit is reached the call is refused until the reset time.",
    ].join(" "),
    {
      url: z.string().min(1).describe("Full live URL of the published page, exactly as listed by `search_index_status`."),
      brandId: brandOpt,
    },
    async ({ url, brandId }) => {
      const id = requireBrandId(brandId);
      const base = apiPath`/api/agent/v1/brands/${id}/search-performance/index-status`;
      try {
        const data = await api.post<unknown>(apiPath`${apiRaw(base)}/check`, { url });
        const row = asObj(asObj(data).row);
        const result = { ...shapeIndexRow(row), dashboardUrl: brandDashboardUrl(id, "search_performance") };
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        let resetsAt: string | null = null;
        if (err.status === 429) {
          // The client's error envelope drops the body's `resetsAt`; the list summary carries the same value.
          try {
            const list = asObj(await api.get<unknown>(apiPath`${apiRaw(base)}?limit=1`));
            resetsAt = str(asObj(asObj(list.summary).quota).resetsAt);
          } catch {
            // fall back to the generic "midnight Pacific" wording
          }
        }
        const message = checkErrorMessage(err, resetsAt);
        if (!message) throw err;
        return {
          isError: true,
          content: [{ type: "text" as const, text: JSON.stringify({ error: message, status: err.status, ...(resetsAt ? { resetsAt } : {}) }) }],
        };
      }
    }
  );
}
