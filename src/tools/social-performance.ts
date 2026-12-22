import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { detailParam } from "../detail.js";
import {
  SOCIAL_PERFORMANCE_PLATFORMS,
  SOCIAL_PERFORMANCE_SECTIONS,
  shapeAccountHistory,
  shapeSocialPerformance,
  shapeSocialPostDetail,
  shapeSocialPosts,
} from "./social-performance-shape.js";
import { apiPath, apiQuery } from "../apiPath.js";

/**
 * Social performance (feature 157) — free, read-only reporting over the
 * connected social accounts (LinkedIn personal + company, X, Facebook,
 * Threads, Instagram). Proxies `/api/agent/v1/brands/{id}/social-performance*`;
 * contract: PostKing docs/157-social-performance-mcp/01-api-contract.md.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");
const DAYS = z.union([z.literal(7), z.literal(28), z.literal(90), z.literal(180), z.literal(480)]);
const PLATFORM = z.enum(SOCIAL_PERFORMANCE_PLATFORMS);

const json = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v) }] });

export function registerSocialPerformanceTools(server: McpServer) {
  server.tool(
    "social_performance",
    "Social performance across the brand's connected accounts: followers, posts, impressions, engagements, engagementRate (vs previous equal period), Pulse score (posting activity this week vs last), per-account breakdown, top posts, time series, cadence. Free, read-only. For one account's history use social_account_history; ranked paged post list: social_post_performance; search traffic: search_performance; Reddit: reddit_performance.\nReading results: null = not provided by the platform (reason in notes), 0 = measured zero; never treat null as 0. engagementRate is 0..1 over only posts with measured impressions (engagementRateBasis); read it next to raw counts. Threads reports no metrics. Reach is never returned. bestTimes cells are UTC; lowSample cells are anecdotes. search = Google Search traffic to the YouTube/Instagram/TikTok/X profiles; its ai figure is already inside totals (don't add), and it ignores platform. Account status other than connected means stale numbers: reconnect via generate_connect_link. metricsStatus sync_failing means post metrics are null due to sync errors (e.g. missing Facebook permission): tell the user. detail=short is cheap enough for many brands.",
    {
      days: DAYS.optional().default(28).describe("Lookback days. Default 28."),
      platform: PLATFORM.optional().describe("One platform (linkedin = personal, linkedin_company = company page). Omit for all."),
      sections: z
        .array(z.enum(SOCIAL_PERFORMANCE_SECTIONS))
        .optional()
        .describe("Default summary, accounts, topPosts, timeseries, cadence. Add bottomPosts, bestTimes, byTheme, byFormat, search for 'what works' questions."),
      detail: detailParam("short"),
      brandId: brandOpt,
    },
    async ({ days, platform, sections, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const qs = new URLSearchParams({ days: String(days) });
      if (platform) qs.set("platform", platform);
      if (sections && sections.length) qs.set("sections", sections.join(","));
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/social-performance${apiQuery(qs)}`);
      return json(shapeSocialPerformance(data, detail, sections));
    }
  );

  server.tool(
    "social_account_history",
    "History for ONE social account as columnar arrays (dates plus one array per metric). Free, read-only. Weeks are UTC, starting Monday. Values are the last snapshot per bucket, not sums, except posts (published count). null = no data (not provided or no snapshot; see notes, metricsAvailable), 0 = measured zero. Threads reports no metrics. engagementRate is 0-1 over posts with measured impressions.",
    {
      accountId: z.string().min(1).describe("From check_social_accounts or social_performance."),
      granularity: z.enum(["day", "week", "month"]).optional().default("week"),
      from: z.string().optional().describe("YYYY-MM-DD. Default: all history."),
      to: z.string().optional().describe("YYYY-MM-DD."),
      metrics: z.array(z.enum(["followers", "impressions", "engagements", "posts"])).optional().describe("Default all."),
      limit: z.number().int().min(1).max(200).optional().default(26).describe("Most recent buckets kept. Ignored at detail=full (returns all)."),
      detail: detailParam("short"),
      brandId: brandOpt,
    },
    async ({ accountId, granularity, from, to, metrics, limit, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const qs = new URLSearchParams({ granularity });
      if (from) qs.set("from", from);
      if (to) qs.set("to", to);
      if (metrics && metrics.length) qs.set("metrics", metrics.join(","));
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/social-performance/accounts/${accountId}/history${apiQuery(qs)}`
      );
      return json(shapeAccountHistory(data, limit, detail));
    }
  );

  server.tool(
    "social_post_performance",
    "Per-post social metrics for published posts (PostKing posts plus crawled LinkedIn company posts). Free, read-only. Sort and page to find best/worst. Rows include theme, format, visualType, hook at detail medium+ (null = not stored). Pass postId for one post with full creation info, publish-hour engagement marks (T12-T96) and sync history. Page with offset while pagination.hasMore. null metric = not provided (see notes), 0 = measured zero. engagementRate is 0-1 ((reactions+comments)/impressions) over posts with measured impressions; read it with engagementRateBasis and raw counts, as low impressions mislead. Threads reports no metrics; X reactions = likes, quote tweets in quotes. Repeat publishes (duplicateOf) are excluded from totals. measuredAt null = never synced.",
    {
      postId: z.string().optional().describe("One post (PostKing id, or crawled LinkedIn post id from this tool). Other filters ignored."),
      days: DAYS.optional().default(28).describe("Lookback window."),
      platform: PLATFORM.optional().describe(""),
      accountId: z.string().optional().describe("Only posts from this connected account."),
      sort: z.enum(["impressions", "engagementRate", "reactions", "publishedAt"]).optional().default("publishedAt").describe("Descending, nulls last."),
      limit: z.number().int().min(1).max(200).optional().default(10).describe("Rows per page."),
      offset: z.number().int().min(0).optional().default(0),
      detail: detailParam("short"),
      brandId: brandOpt,
    },
    async ({ postId, days, platform, accountId, sort, limit, offset, detail, brandId }) => {
      const id = requireBrandId(brandId);
      if (postId) {
        const one = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/social-performance/posts/${postId}`);
        return json(shapeSocialPostDetail(one, detail));
      }
      const qs = new URLSearchParams({ days: String(days), sort, limit: String(limit), offset: String(offset) });
      if (platform) qs.set("platform", platform);
      if (accountId) qs.set("accountId", accountId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/social-performance/posts${apiQuery(qs)}`);
      return json(shapeSocialPosts(data, detail));
    }
  );
}
