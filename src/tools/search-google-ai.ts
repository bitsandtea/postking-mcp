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
    "Google AI Overviews / AI Mode traffic from Search Console: AI vs classic totals, previous period, by surface, top pages by AI impressions, and how PostKing's AI Overview probe compares (agreement 0..1). No position or query data exists for AI. Data starts 2026-05-18 (longer windows clamped). hasData:false = nothing recorded yet. One page: search_page_performance (googleAi). ChatGPT/Perplexity: search_ai_visibility. detail: short = totals and top 5; medium = adds classic numbers, deltas, weekly series; full = raw. Free.",
    {
      days: DAYS.optional().default(28).describe("7, 28, 90 or 180. Default 28."),
      limit: z.number().int().min(1).max(200).optional().default(25).describe("Max top pages (default 25, max 200)."),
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
