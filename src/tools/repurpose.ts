import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { languageParam } from "../languages.js";
import { apiPath } from "../apiPath.js";

export function registerRepurposeTools(server: McpServer) {
  server.tool(
    "repurpose_content",
    "Turn a URL, text, blog article or PostKing post into new social, blog or text content. URLs are fetched by PostKing; no crawl needed. Async (~1-3 min): returns operationId; poll get_job until completed/failed/cancelled; output is in the job result.",
    {
      sourceType: z
        .enum(["url", "text", "blog", "social_post"]),
      sourceUrl: z.string().url().optional().describe("When sourceType=url"),
      sourceContent: z.string().optional().describe("When sourceType=text"),
      sourcePostId: z
        .string()
        .optional()
        .describe("When sourceType=social_post"),
      sourceBlogId: z.string().optional().describe("When sourceType=blog; from list_blogs."),
      targetType: z
        .enum(["social", "blog", "text"]),
      publicationId: z
        .string()
        .optional()
        .describe(
          "blog target only; from list_publications. Default: brand's publication for the language."
        ),
      targetPlatforms: z
        .array(z.string())
        .optional()
        .describe("For social, e.g. ['x','linkedin']"),
      variations: z.number().min(1).max(5).optional().default(1),
      angle: z.string().optional().describe("e.g. 'focus on ROI data'"),
      themeId: z.string().optional().describe("Content theme ID"),
      includeLink: z.boolean().optional().describe("Include source link"),
      textLength: z
        .string()
        .optional()
        .describe("text target: short|medium|long|custom:<words>"),
      voiceProfileIds: z
        .array(z.string())
        .optional()
        .describe("From list_voices. One id for all, or per platform: ['x:id1','linkedin:id2']."),
      language: languageParam("Output language. Omit for the brand's language. Applies whatever the source language."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({
      sourceType,
      sourceUrl,
      sourceContent,
      sourcePostId,
      sourceBlogId,
      targetType,
      targetPlatforms,
      variations,
      angle,
      themeId,
      includeLink,
      textLength,
      voiceProfileIds,
      language,
      publicationId,
      brandId,
    }) => {
      const id = requireBrandId(brandId);

      // Convert array format to Record<platform, profileId> the backend expects.
      // Accepts: ["profileId"] (apply to all platforms) or ["x:id1", "linkedin:id2"]
      let voiceMap: Record<string, string> | undefined;
      if (voiceProfileIds && voiceProfileIds.length > 0) {
        voiceMap = {};
        const platforms = targetPlatforms?.length ? targetPlatforms : (targetType === "text" ? ["text"] : ["x", "linkedin", "instagram", "threads", "facebook"]);
        for (const entry of voiceProfileIds) {
          if (entry.includes(":")) {
            const [platform, profileId] = entry.split(":");
            voiceMap[platform] = profileId;
          } else {
            // No platform prefix — apply to all target platforms
            for (const platform of platforms) {
              voiceMap[platform] = entry;
            }
          }
        }
      }

      const raw = await api.post(apiPath`/api/agent/v1/brands/${id}/posts/repurpose`, {
        brandId: id,
        sourceType,
        sourceUrl,
        sourceContent,
        sourcePostId,
        sourceBlogId,
        targetType,
        targetPlatforms,
        variationCount: variations,
        angle,
        themeId,
        includeLink,
        textLength,
        voiceProfileIds: voiceMap,
        // Omitted (not defaulted) when unset, so the brand default still wins.
        language,
        // Only meaningful when targetType is "blog"; harmless no-op otherwise.
        publicationId,
      });

      const data = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;

      const result = {
        ...data,
        note: "Async repurpose started. Poll get_job(operationId) until state is 'completed' (or 'failed'/'cancelled'). The generated posts/blog are in the completed job's result.",
      };

      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
      };
    }
  );
}
