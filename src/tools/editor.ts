import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { languageParam } from "../languages.js";
import { apiPath } from "../apiPath.js";

export function registerEditorTools(server: McpServer) {
  server.tool(
    "rewrite_text",
    "Rewrite text using a voice profile or general writing rules. 5 credits, 15 with a deep voice.",
    {
      text: z.string(),
      voice: z.string().optional().describe("Voice profile ID"),
      platform: z
        .string()
        .optional()
        .describe("x | linkedin | instagram | threads | facebook"),
      language: languageParam("Output language. Omit for the brand's language."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ text, voice, platform, language, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post(apiPath`/api/agent/v1/tools/rewrite`, {
        brandId: id,
        text,
        voiceProfileId: voice,
        platform,
        language,
      });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
      };
    }
  );

  server.tool(
    "humanize_text",
    "Rewrites text to remove stock LLM phrasing (filler, hedges, canned transitions), optionally tuned to a platform. Does not make AI text non-AI; must not be used to hide AI authorship where disclosure is required. Credits: 3 (up to 300 words), 8 (up to 1,500), 20 (up to 4,000), 35 (longer); shallow voice +5, deep voice adds the length price again.",
    {
      text: z.string().describe("Text to humanize"),
      platform: z
        .string()
        .optional()
        .describe("x | linkedin | instagram | threads | facebook"),
      language: languageParam("Language of the text and output. Omit for the brand's language (don't pass 'en' to mean unspecified)."),
      voiceProfileId: z
        .string()
        .optional()
        .describe("From list_voices; brand's own or public. Extra credits."),
      bert: z.number().int().min(0).max(1).optional().describe("1 = also run word-swap pass (free)."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ text, platform, language, voiceProfileId, bert, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post(apiPath`/api/agent/v1/tools/humanize`, { brandId: id, text, platform, language, voiceProfileId, bert });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
      };
    }
  );

  server.tool(
    "check_ai_content",
    "Score how generic or machine-written a text reads and flag the weak passages. Use it to find writing for a human to revise. Don't re-run humanize_text just to lower the score.",
    {
      text: z.string(),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ text, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post(apiPath`/api/agent/v1/tools/ai-check`, { brandId: id, text });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
      };
    }
  );
}
