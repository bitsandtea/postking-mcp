import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { config } from "../config.js";
import { requireBrandId } from "../state.js";
import { detailParam, project, truncate, type Projector } from "../detail.js";
import { derivedJobFields } from "./jobs.js";
import { languageParam } from "../languages.js";
import { apiPath } from "../apiPath.js";
import { unionError } from "../inputSchemas.js";

const textProjector: Projector<Record<string, unknown>> = {
  short: (result) => ({ status: "completed", wordCount: result.wordCount }),
  medium: (result) => ({
    content: truncate(result.content, 500),
    wordCount: result.wordCount,
  }),
};

export function registerTextTools(server: McpServer) {
  server.tool(
    "generate_text",
    "Generate or rewrite email-style or formal text (follow-ups, cover letters, outreach). Not social posts (use generate_post). For a plain voice rewrite use rewrite_with_voice or rewrite_text. Use this when you need a purpose, target length or new text from a prompt.\nReturns operationId with status completed or still_generating. If still_generating, poll get_job(operationId, wait: true) and read the operation result; do not call again.",
    {
      mode: z.enum(["generate", "rewrite"]).describe("generate needs prompt; rewrite needs sourceText."),
      prompt: z
        .string()
        .max(4000)
        .optional()
        .describe("What to write; required for mode=generate."),
      sourceText: z
        .string()
        .max(20000)
        .optional()
        .describe("Text to rework; required for mode=rewrite."),
      purpose: z
        .string()
        .max(200)
        .optional()
        .describe("Goal, e.g. 'win-back email'."),
      length: z
        .union([z.enum(["short", "medium", "long"]), z.number().min(20).max(5000)], { error: unionError })
        .optional()
        .describe("Preset or target word count."),
      voiceProfileId: z.string().optional().describe("From list_voices."),
      language: languageParam("Output language. Omit for the brand's language."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
      detail: detailParam("full"),
    },
    async ({ mode, prompt, sourceText, purpose, length, voiceProfileId, language, brandId, detail }) => {
      const id = requireBrandId(brandId);

      if (mode === "generate" && !prompt) {
        throw new Error("prompt is required when mode='generate'");
      }
      if (mode === "rewrite" && !sourceText) {
        throw new Error("sourceText is required when mode='rewrite'");
      }

      const created = await api.post<{ operationId: string; status?: string }>(
        apiPath`/api/agent/v1/brands/${id}/text/generate`,
        {
          mode,
          prompt,
          sourceText,
          purpose,
          length,
          voiceProfileId,
          // Undefined is dropped by JSON.stringify, so omitting the param
          // leaves the brand default in charge rather than forcing English.
          language,
        }
      );
      const operationId = created.operationId;

      // Same short-grace-window mechanism as generate_post / comparison pages:
      // poll the generic operations endpoint and use derivedJobFields (shared
      // with get_job) to detect terminal state, but never hold the MCP request
      // open past generateGracePollMs — the gateway kills longer-blocking calls.
      const maxAttempts = Math.ceil(config.generateGracePollMs / config.pollIntervalMs);
      let op: Record<string, unknown> = {};
      let timedOut = false;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        await new Promise<void>((r) => setTimeout(r, config.pollIntervalMs));
        op = await api.get<Record<string, unknown>>(
          apiPath`/api/agent/v1/brands/${id}/operations/${operationId}`
        );
        const { done, summary } = derivedJobFields(op);
        if (done) {
          if (String(op.state) !== "completed") {
            throw new Error(`Text generation ${summary}`);
          }
          break;
        }
        if (attempt === maxAttempts - 1) timedOut = true;
      }

      if (timedOut) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                status: "still_generating",
                operationId,
                instruction:
                  "Generation is STILL RUNNING — it has NOT failed. Do NOT write the text yourself. Wait ~15s, then call get_job with this operationId (wait:true). Repeat until state is 'completed', then read the text from the operation's result.",
              }),
            },
          ],
        };
      }

      const result = (op.result && typeof op.result === "object" ? op.result : {}) as Record<string, unknown>;
      const projected = project(detail, result, textProjector);

      return {
        content: [{ type: "text" as const, text: JSON.stringify(projected) }],
      };
    }
  );
}
