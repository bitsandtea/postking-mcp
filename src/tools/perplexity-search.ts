import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { apiPath } from "../apiPath.js";

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

interface PerplexitySearchResult {
  answer: string;
  sources: Array<{ title: string; url: string; description?: string }>;
  relatedPrompts: string[];
}

export function registerPerplexitySearchTools(server: McpServer) {
  // ── Live web search (Perplexity) ───────────────────────────────────────────
  server.tool(
    "web_search",
    "Live web search. Returns a synthesized answer with sources (title, url), for current or 'where can I find' questions. Pass the answer and sources straight to the user. For images only, use search_web_images.",
    {
      brandId: brandOpt,
      prompt: z.string().describe("Query or question"),
    },
    async ({ brandId, prompt }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<{ answer?: string; sources?: Array<{ title: string; url: string; description?: string }>; relatedPrompts?: string[] }>(
        apiPath`/api/agent/v1/brands/${id}/perplexity-search`,
        { prompt }
      );
      const result: PerplexitySearchResult = {
        answer: data?.answer ?? "",
        sources: data?.sources ?? [],
        relatedPrompts: data?.relatedPrompts ?? [],
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );
}
