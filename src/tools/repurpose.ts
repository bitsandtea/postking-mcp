import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { etaFor } from "../etas.js";
import { languageParam } from "../languages.js";
import { apiPath } from "../apiPath.js";

export function registerRepurposeTools(server: McpServer) {
  server.tool(
    "repurpose_content",
    (() => {
      const eta = etaFor("post_repurpose");
      return [
        "Async. Turn a URL, text, blog post, or existing PostKing post into new content for social media or blogs.",
        "When the source is a URL, pass it via sourceUrl; PostKing fetches and reads the page itself, so no separate crawl is needed.",
        "Source types: url | text | blog | social_post.",
        "Target types: social (LinkedIn, X, etc.) | blog | text.",
        "When targetType is 'blog', pass publicationId to choose which blog publication the generated article is filed under (ids from list_publications) — omit to fall back to the brand's default publication for the content's language.",
        "Returns { operationId, jobId, pollUrl, status } — poll get_job(operationId) until state is 'completed' (or 'failed'/'cancelled'); the generated posts/blog are in the completed job's result.",
        ...(eta ? [`Typically takes ${eta}.`] : []),
      ].join(" ");
    })(),
    {
      sourceType: z
        .enum(["url", "text", "blog", "social_post"])
        .describe("Where the source content comes from"),
      sourceUrl: z.string().url().optional().describe("URL to repurpose (when sourceType=url)"),
      sourceContent: z.string().optional().describe("Raw text to repurpose (when sourceType=text)"),
      sourcePostId: z
        .string()
        .optional()
        .describe("Existing PostKing post ID (when sourceType=social_post)"),
      sourceBlogId: z.string().optional().describe("Existing PostKing blog article ID (when sourceType=blog). Get IDs from list_blogs."),
      targetType: z
        .enum(["social", "blog", "text"])
        .describe("What to generate"),
      publicationId: z
        .string()
        .optional()
        .describe(
          "Which blog publication the generated article is filed under. Only used when targetType is 'blog' — ignored otherwise. Omit to use the brand's default publication for the content's language. Ids come from list_publications."
        ),
      targetPlatforms: z
        .array(z.string())
        .optional()
        .describe("Platforms for social output, e.g. ['x','linkedin']"),
      variations: z.number().min(1).max(5).optional().default(1),
      angle: z.string().optional().describe("Specific angle or focus, e.g. 'focus on ROI data'"),
      themeId: z.string().optional().describe("Content theme ID to attach"),
      includeLink: z.boolean().optional().describe("Include source link in output"),
      textLength: z
        .string()
        .optional()
        .describe("For text target: short | medium | long | custom:<words>"),
      voiceProfileIds: z
        .array(z.string())
        .optional()
        .describe("Voice profile IDs. Single ID applies to all platforms: ['clxvoice1']. Per-platform: ['x:clxvoice1','linkedin:clxvoice2']. Get IDs from list_voices."),
      language: languageParam("The repurposed output is written in this language regardless of the source language."),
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
