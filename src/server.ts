/**
 * Centralized MCP server factory. Both transports (stdio, streamable HTTP)
 * share this wiring so tools stay in lockstep.
 *
 * When called with a `token` (HTTP transport), the server keeps that token in
 * a closure-scoped slot so concurrent sessions don't clobber each other via
 * `process.env`. The stdio path passes no token and falls back to env/disk.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { compactToolList } from "./compactToolList.js";
import { LITE_INSTRUCTIONS, createLiteHandlers } from "./lite.js";
import { setSessionToken } from "./config.js";
import { log, redactForLog } from "./log.js";
import { annotationsFor } from "./toolAnnotations.js";
import {
  CHATGPT_HIDDEN_TOOLS,
  CHATGPT_INSTRUCTIONS,
  chatgptDescription,
  chatgptError,
  chatgptResult,
} from "./chatgpt.js";
import { registerAuthTools } from "./tools/auth.js";
import { registerBrandTools } from "./tools/brand.js";
import { registerWebsiteLinksTools } from "./tools/website-links.js";
import { registerPostTools } from "./tools/posts.js";
import { registerRepurposeTools } from "./tools/repurpose.js";
import { registerTextTools } from "./tools/text.js";
import { registerVoiceTools } from "./tools/voice.js";
import { registerEditorTools } from "./tools/editor.js";
import { registerSocialTools } from "./tools/social.js";
import { registerDomainTools } from "./tools/domains.js";
import { registerUserTools } from "./tools/user.js";
import { registerBlogTools } from "./tools/blog.js";
import { registerBlogCtaTools } from "./tools/blog-ctas.js";
import { registerRedirectTools } from "./tools/redirects.js";
import { registerSeoTools } from "./tools/seo/index.js";
import { registerKeyTools } from "./tools/keys.js";
import { registerJobTools } from "./tools/jobs.js";
import { registerPendingActionTools } from "./tools/pending-actions.js";
import { registerBrandAccessTools } from "./tools/brand-access.js";
import {
  EMAIL_CONFIRMED_DELETE_TOOLS,
  EMAIL_CONFIRMED_DESCRIPTION_SUFFIX,
  PendingEmailConfirmation,
  pendingToolText,
} from "./pendingConfirmation.js";
import { registerWeeklyScheduleTools } from "./tools/weekly-schedule.js";
import { registerVisualTools } from "./tools/visuals.js";
import { registerVisualsPostTools } from "./tools/visuals-post.js";
import { registerImageSuggestionTools } from "./tools/image-suggestions.js";
import { registerPerplexitySearchTools } from "./tools/perplexity-search.js";
import { registerLpTools } from "./tools/lp.js";
import { registerBlockTools } from "./tools/blocks.js";
import { registerLinkTools } from "./tools/links.js";
import { registerRedditTools } from "./tools/reddit.js";
import { registerSocialArticleTools } from "./tools/social-articles.js";
import { registerStorylineTools } from "./tools/storylines.js";
import { registerCompetitorTools } from "./tools/competitors.js";
import { registerKnowledgeTools } from "./tools/knowledge.js";
import { registerBrandTruthTools } from "./tools/brand-truth.js";
import { registerAudienceTools } from "./tools/audience.js";
import { registerTrendsTools } from "./tools/trends.js";
import { registerBillingTools } from "./tools/billing.js";
import { registerSearchPerformanceTools } from "./tools/search-performance.js";
import { registerSocialPerformanceTools } from "./tools/social-performance.js";
import { registerAiVisibilityProbeTools } from "./tools/ai-visibility-probe.js";
import { registerReplyDraftTools } from "./tools/reply-drafts.js";
import { registerAgentUpdateTools } from "./tools/agent-updates.js";
import { registerContentHandoffTools } from "./tools/content-handoff.js";
import { registerBrandToolsTools } from "./tools/brand-tools.js";
import { registerExportTools } from "./tools/export.js";
import { registerSiteCheckTools } from "./tools/site-check.js";
import { registerPrompts } from "./prompts.js";

// Both `src/server.ts` (via tsx) and the compiled `dist/server.js` sit one
// directory below the repo root, so this resolves to package.json in either case.
const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "../package.json");
const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version: string };

/**
 * Ceiling on array items plus object members in one tool call's arguments,
 * checked before schema validation. The widest capped input (500 categorize
 * updates) is under 5,000; bulk keyword ids have no cap of their own, so this
 * leaves room for close to 20,000 of them.
 */
export const MAX_TOOL_INPUT_ELEMENTS = 20_000;

/**
 * Sent once per connection. Claude Code cuts anything past 4,096 characters
 * (test/tool-list-budget.test.ts holds the line).
 */
const SERVER_INSTRUCTIONS = `You're connected to PostKing: a hosted platform for social posts, blogs, SEO/GEO, landing pages, visuals, Reddit, billing, and search performance / AI visibility reporting.

## Start every session
1. \`list_brands\` shows the brands this account can access.
2. \`set_active_brand(brandId)\` before any brand-scoped call. Over HTTP the choice is kept per connected client across reconnects and token refreshes, not across server restarts. On stdio, or the first time, it isn't set yet.
3. On "no brand selected" or similar, call \`set_active_brand\` and retry; it isn't a hard failure.

\`brandId\` is optional everywhere except \`set_active_brand\` and defaults to the active brand. \`detail\` is short | medium | full: short is a cheap scan, full is the complete object.

## Auth
\`health\` works without a valid token and reports the auth state (\`transport\`, \`loggedIn\`, \`tokenSource\`) plus a \`nextStep\`. The auth tools exist on both transports but behave differently:
- stdio (local): if a tool says "not logged in", call \`login_start\`, show the user the link and code, let them approve in the browser, then call \`login_complete\`. \`logout\` clears the local credential file.
- HTTP (remote): your MCP client's OAuth flow handles login before any tool call. \`login_start\`/\`login_complete\`/\`logout\` only explain how to reconnect; use \`whoami\` or \`health\` to check the session.
Never switch transports to fix a connection.

## Async operations: poll, never assume
- Tools like \`generate_post\` block until done. Read \`content\`/\`variations\` only once \`operationStatus\` is COMPLETED. "RUNNING" past ~60s is a hiccup, not a failure: retry the read, don't resubmit (that wastes credits and creates duplicates).
- Tools that return an \`operationId\` (most SEO, cluster, brief, article, Reddit-pool and vibe-edit steps): poll \`get_job(operationId)\`, or pass \`wait: true\` where supported, until \`state\` is \`completed\` or \`failed\`.
- Before generating something that may already exist (e.g. a Reddit pool), check \`list_operations(kind=..., state='completed')\`; regenerating wastes credits.

## Credits
Generation costs credits. If unsure of the balance, call \`get_credits\` first. Top up with \`billing_topup\`.

## Pitfalls
- Status filters are exact strings: drafts are \`status='draft'\`, not \`'created'\`. Unknown values are rejected.
- \`create_post\` requires \`scheduledAt\` (ISO 8601). Omitting it gives a generic "invalid option" error that doesn't name the field.
- Visuals are never auto-attached: \`generate_post_visual_options\` and \`search_stock_images\` only return candidates; attach one with \`pick_post_visual\`.
- \`theme\` is free text, not an id. For a reusable theme, register one first with the template/theme creation tool.
- API keys are scoped; generating content needs a \`write\` key. "Invalid or revoked API key" usually means wrong scope or a rotated key: create a fresh one.
- "No approval received" (or similar) is your MCP client's own approval prompt going unanswered, on any tool, even read-only ones. It isn't a PostKing, permission or brand problem. Approve it ("always allow" stops repeats) and retry the identical call; changing arguments, brand or login won't help.

## Guided prompts
Prompts cover common flows end to end: \`getting_started\`, SEO/GEO (seed keywords → clusters → briefs → articles), content weeks, Reddit and landing pages. Prefer them for a first run over guessing the tool order from names.`;

/**
 * `lite` lists only everyday tools plus the helpers that reach the rest (see `lite.ts`).
 * `chatgpt` is the variant for ChatGPT's app directory (see `chatgpt.ts`).
 */
export function createServer(
  token?: string,
  { lite = false, chatgpt = false }: { lite?: boolean; chatgpt?: boolean } = {}
): McpServer {
  const server = new McpServer(
    {
      name: "postking",
      version: pkg.version,
    },
    {
      maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS,
      instructions: chatgpt
        ? CHATGPT_INSTRUCTIONS
        : lite
          ? `${SERVER_INSTRUCTIONS}\n\n${LITE_INSTRUCTIONS}`
          : SERVER_INSTRUCTIONS,
    }
  );

  // Compact the served tool list. McpServer installs its own tools/list and
  // tools/call handlers on the first registration, so wrap them on the way in.
  const setRequestHandler = server.server.setRequestHandler.bind(server.server) as (schema: any, handler: any) => void;
  const liteHandlers = lite ? createLiteHandlers() : undefined;
  (server.server as any).setRequestHandler = (schema: any, handler: any) => {
    let wrapped = handler;
    if (schema === ListToolsRequestSchema) {
      const compacted = async (...args: any[]) => compactToolList(await handler(...args));
      wrapped = liteHandlers ? liteHandlers.list(compacted) : compacted;
    } else if (schema === CallToolRequestSchema && liteHandlers) {
      wrapped = liteHandlers.call(handler);
    }
    setRequestHandler(schema, wrapped);
  };

  // Per-session token store — resolved by `config.getToken()`.
  setSessionToken(server, token ?? null);

  // Recognized ToolAnnotations keys — used to tell an annotations object
  // apart from a Zod raw shape (both are plain objects at this layer).
  const ANNOTATION_KEYS = new Set(["title", "readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]);

  // A Zod schema value carries `_def` and a `.parse` method; a real
  // annotations value (string/boolean) never does. Any object whose keys
  // aren't all recognized annotation keys — or whose values look like Zod
  // schemas — is a raw params shape, not annotations.
  function looksLikeAnnotations(candidate: unknown): candidate is ToolAnnotations {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
    const entries = Object.entries(candidate as Record<string, unknown>);
    if (entries.length === 0) return false; // an empty object is a valid empty raw shape; never real annotations here
    return entries.every(([key, value]) => {
      if (!ANNOTATION_KEYS.has(key)) return false;
      if (value && typeof value === "object" && ("_def" in value || typeof (value as { parse?: unknown }).parse === "function")) {
        return false;
      }
      return true;
    });
  }

  // Wrap server.tool to (1) splice in centrally-derived MCP tool annotations
  // — merging with any annotations a call site already passes, call-site
  // keys winning — and (2) emit structured [tool] logs on every invocation.
  // Handles every arity `McpServer#tool` supports: (name, cb),
  // (name, description, cb), (name, schemaOrAnnotations, cb),
  // (name, description, schema, cb), (name, schema, annotations, cb), and
  // (name, description, schema, annotations, cb).
  const originalTool = server.tool.bind(server);
  (server as any).tool = (...toolArgs: any[]) => {
    const name: string = toolArgs[0];
    // Never registered, so it is neither listed nor callable.
    if (chatgpt && CHATGPT_HIDDEN_TOOLS.has(name)) return undefined;
    const handlerIndex = toolArgs.length - 1;
    const originalHandler = toolArgs[handlerIndex];

    let description: string | undefined;
    let schema: unknown;
    let callSiteAnnotations: Partial<ToolAnnotations> | undefined;
    for (const arg of toolArgs.slice(1, handlerIndex)) {
      if (typeof arg === "string") {
        description = arg;
      } else if (looksLikeAnnotations(arg)) {
        callSiteAnnotations = arg;
      } else if (arg && typeof arg === "object") {
        schema = arg;
      }
    }

    const mergedAnnotations: ToolAnnotations = { ...annotationsFor(name), ...(callSiteAnnotations ?? {}) };

    if (description !== undefined && EMAIL_CONFIRMED_DELETE_TOOLS.has(name)) {
      description += EMAIL_CONFIRMED_DESCRIPTION_SUFFIX;
    }
    if (chatgpt && description !== undefined) description = chatgptDescription(name, description);

    const newArgs: unknown[] = [name];
    if (description !== undefined) newArgs.push(description);
    if (schema !== undefined) newArgs.push(schema);
    newArgs.push(mergedAnnotations);

    if (typeof originalHandler === "function") {
      newArgs.push(async (...handlerArgs: any[]) => {
        const args = handlerArgs[0];
        log("tool", "→ " + name, redactForLog(args));
        const start = Date.now();
        try {
          const result = await originalHandler(...handlerArgs);
          const ms = Date.now() - start;
          log("tool", "← " + name + " (" + ms + "ms)");
          return chatgpt ? chatgptResult(result) : result;
        } catch (err) {
          if (err instanceof PendingEmailConfirmation) {
            // 202 from an email-confirmed delete: success-with-pending, not an error.
            log("tool", "⏳ " + name + " (" + (Date.now() - start) + "ms) pending email confirmation");
            return { content: [{ type: "text" as const, text: pendingToolText(err.pending) }] };
          }
          const ms = Date.now() - start;
          log("tool", "✗ " + name + " (" + ms + "ms)", { error: err instanceof Error ? err.message : String(err) });
          throw chatgpt ? chatgptError(err) : err;
        }
      });
    } else {
      newArgs.push(originalHandler);
    }

    return (originalTool as any)(...newArgs);
  };

  // login_start / login_complete / logout / whoami are registered on both
  // transports. On stdio they run the real device-code flow; on HTTP (where
  // OAuth bearer auth already gated the session before it existed, §5.2) they
  // explain that model and how to reconnect instead of erroring cryptically.
  registerAuthTools(server);
  registerBrandTools(server);
  registerWebsiteLinksTools(server);
  registerPostTools(server);
  registerRepurposeTools(server);
  registerTextTools(server);
  registerVoiceTools(server);
  registerEditorTools(server);
  registerSocialTools(server);
  registerDomainTools(server);
  registerUserTools(server);
  registerBlogTools(server);
  registerBlogCtaTools(server);
  registerRedirectTools(server);
  registerSeoTools(server);
  registerKeyTools(server);
  registerJobTools(server);
  registerPendingActionTools(server);
  registerBrandAccessTools(server);
  registerWeeklyScheduleTools(server);
  registerVisualTools(server);
  registerVisualsPostTools(server);
  registerImageSuggestionTools(server);
  registerPerplexitySearchTools(server);
  registerLpTools(server);
  registerBlockTools(server);
  registerLinkTools(server);
  registerRedditTools(server);
  registerSocialArticleTools(server);
  registerStorylineTools(server);
  registerCompetitorTools(server);
  registerKnowledgeTools(server);
  registerBrandTruthTools(server);
  registerAudienceTools(server);
  registerTrendsTools(server);
  registerBillingTools(server);
  registerSearchPerformanceTools(server);
  registerSocialPerformanceTools(server);
  registerAiVisibilityProbeTools(server);
  registerReplyDraftTools(server);
  registerAgentUpdateTools(server);
  registerContentHandoffTools(server);
  registerBrandToolsTools(server);
  registerExportTools(server);
  registerSiteCheckTools(server);
  // The guided prompts walk through login and upgrade steps the ChatGPT variant does not have.
  if (!chatgpt) registerPrompts(server);

  return server;
}
