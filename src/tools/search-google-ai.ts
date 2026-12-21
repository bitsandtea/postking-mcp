import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { detailParam } from "../detail.js";
import { brandDashboardUrl } from "../links.js";
import { shapeGoogleAi } from "./search-google-ai-shape.js";
import { apiPath, apiQuery } from "../apiPath.js";

/**
 * Feature 180 — Google AI Overviews + AI Mode data from Google Search Console.
 * Proxies `GET /api/agent/v1/brands/{id}/search-performance/google-ai`
 * (PostKing `types/search-performance-ai.ts`); shaping lives in
 * `./search-google-ai-shape.js`.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");
const DAYS = z.union([z.literal(7), z.literal(28), z.literal(90), z.literal(180)]);

export function registerSearchGoogleAiTool(server: McpServer) {
  server.tool(
    "search_google_ai",
    [
      "How much of the brand's Google traffic comes from Google AI Overviews and AI Mode, straight from Google Search Console's AI-scope data: `totals` (AI vs classic clicks, impressions, ctr, and `aiShareOfImpressions`), `previousTotals` for the previous equal period (`previousComparable` is false when that period is shorter because of the data floor), `bySurface` (search / multimodal / discover), the top pages by AI impressions (`topPages`: aiImpressions, aiClicks, aiCtr, aiShare, and at medium detail classic numbers and period deltas), and `probe` — how PostKing's own paid Google AI Overview probe compares to Google's data (pages both see, only the probe, only Google, and `agreement` as a 0..1 overlap).",
      "Google exposes NO ranking position and NO query breakdown for AI data, so neither is returned; the data is per page and per day only. It starts 2026-05-18 (`dataFloor`); a longer window is clamped to it (`windowClampedToFloor`). `hasData: false` means nothing recorded yet (no Search Console website connection, or the backfill has not run).",
      "Use it for \"how is my AI Overview / AI Mode traffic\", \"which pages show up in Google's AI answers\", and to check our probe against Google. For one page's AI numbers use `search_page_performance` (its `googleAi` field). For other AI engines (ChatGPT, Perplexity) use `search_ai_visibility`. `days` is 7, 28, 90 or 180 (default 28); `limit` caps `topPages` (default 25, max 200). `detail`: short = totals, previous, bySurface, top 5 pages and probe counts; medium = adds classic numbers, deltas, probe samples and a weekly series; full = raw API shape.",
      "Calls the PostKing Agent API (`GET /api/agent/v1/brands/{brandId}/search-performance/google-ai`). Reads synced data only. Free.",
    ].join(" "),
    {
      days: DAYS.optional().default(28).describe("Lookback window in days: 7, 28, 90 or 180. Default 28."),
      limit: z.number().int().min(1).max(200).optional().default(25).describe("Max top pages returned, by AI impressions (default 25, max 200)."),
      detail: detailParam("short"),
      brandId: brandOpt,
    },
    async ({ days, limit, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const qs = new URLSearchParams({ days: String(days), limit: String(limit) });
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/search-performance/google-ai${apiQuery(qs)}`);
      const result = shapeGoogleAi(data, { days, limit, detail });
      result.dashboardUrl = brandDashboardUrl(id, "search_performance");
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );
}
