import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { config } from "../config.js";
import { requireBrandId } from "../state.js";
import { detailParam } from "../detail.js";
import {
  shapeAddResult,
  shapeDiscoveryRow,
  shapeDraftList,
  shapePoolRow,
  parseJsonRec,
  shapeRewriteResult,
  shapeSuggestion,
  suggestNotes,
} from "./reddit-shape.js";
import { apiPath, apiQuery } from "../apiPath.js";

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

function savedPostIds(outputData: unknown): string[] {
  const od = parseJsonRec(outputData);
  const saved = od.saved;
  const ids = saved != null && typeof saved === "object" ? (saved as Record<string, unknown>).postIds : null;
  return Array.isArray(ids) ? ids.filter((i): i is string => typeof i === "string") : [];
}

export function registerRedditTools(server: McpServer) {
  // ── Get saved subreddit pool ──────────────────────────────────────────────
  server.tool(
    "reddit_get_pool",
    "The brand's scored pool of relevant subreddits. Use for 'which / top N subreddits should my brand post in?'; no content needed. For content-specific picks use reddit_suggest. Order: subs allowing promotion first, then brand fit. Per row: brand_fit (0-10), subscribers, activity, tiny (<500 members), promo_policy / promo_label (e.g. 'Megathread only'; null = promotion allowed), warnings. Tiny subs or no post in 30 days are flagged and skipped by reddit_suggest. Reddit is repurpose-only, not a scheduled publishing medium.",
    {
      top: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Return only the first N rows of that order."),
      brandId: brandOpt,
    },
    async ({ top, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/reddit/pool`);
      const wrapper = data != null && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const pool = wrapper.pool != null && typeof wrapper.pool === "object"
        ? (wrapper.pool as Record<string, unknown>)
        : null;
      if (!pool) {
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              pool: null,
              message: "No subreddit pool yet. Call reddit_generate_pool first, then poll get_job until completed.",
            }),
          }],
        };
      }
      const rawSubs = Array.isArray(pool.subreddits)
        ? (pool.subreddits as unknown[]).filter((s): s is Record<string, unknown> => s != null && typeof s === "object")
        : [];
      const total = rawSubs.length;
      const sliced = top !== undefined ? rawSubs.slice(0, top) : rawSubs;
      const subreddits = sliced.map((r) => shapePoolRow(r));
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            generatedAt: pool.generatedAt ?? null,
            total,
            count: subreddits.length,
            subreddits,
          }),
        }],
      };
    }
  );

  // ── Generate subreddit pool (async) ───────────────────────────────────────
  server.tool(
    "reddit_generate_pool",
    "Generate the brand's pool of relevant subreddits by crawling Reddit. Async (~1-3 min): returns operationId; poll get_job until state=completed, then reddit_get_pool. Reddit is for repurposing content, not a scheduled publishing medium.",
    { brandId: brandOpt },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/reddit/pool`, {});
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── Global pool stats ─────────────────────────────────────────────────────
  server.tool(
    "reddit_global_pool",
    [
      "Return stats on the global subreddit dataset (count of known subreddits available for matching).",
      "Informational only — no DB writes.",
    ].join(" "),
    { brandId: brandOpt },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/reddit/global-pool`);
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── Suggest subreddits for content (sync, 0 credits) ──────────────────────
  server.tool(
    "reddit_suggest",
    "Best-fit subreddits (up to 8) from the brand's pool for a blog article (postId) or title+content, each with posting angles (title, hook); draft with reddit_rewrite. Promotion-allowed subs listed first, then restricted (promo_label, restrictions). Small (<500) or inactive subs are left out. Requires a pool (reddit_generate_pool first). Synchronous, 0 credits. short = first angle only; medium = all angles, rules, past_removals.",
    {
      postId: z.string().optional().describe("Blog article id (or use title+content)."),
      title: z.string().optional().describe("Required without postId."),
      content: z.string().optional().describe("Optional body, with title."),
      founderContext: z.string().max(2000).optional().describe("Real first-person facts the user supplied; never invent."),
      allowLinks: z.boolean().optional().describe("true = only subs permitting links. Default false."),
      allowMentions: z.boolean().optional().describe("true = only subs permitting a brand mention. Default false."),
      detail: detailParam("medium"),
      brandId: brandOpt,
    },
    async ({ postId, title, content, founderContext, allowLinks, allowMentions, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (postId !== undefined) body.postId = postId;
      if (title !== undefined) body.title = title;
      if (content !== undefined) body.content = content;
      if (founderContext !== undefined) body.founderContext = founderContext;
      if (allowLinks !== undefined) body.allowLinks = allowLinks;
      if (allowMentions !== undefined) body.allowMentions = allowMentions;
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/reddit/suggest`, body);
      const raw = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const items = Array.isArray(raw.suggestions)
        ? (raw.suggestions as unknown[]).filter((r): r is Record<string, unknown> => !!r && typeof r === "object")
        : [];
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            count: items.length,
            detail,
            excluded: raw.excluded ?? null,
            removal_history: raw.removal_history ?? null,
            notes: suggestNotes(raw),
            suggestions: items.map((r) => shapeSuggestion(r, detail)),
          }),
        }],
      };
    }
  );

  // ── Rewrite content for a subreddit (async) ───────────────────────────────
  server.tool(
    "reddit_rewrite",
    "Rewrite a blog article or raw content into Reddit-native posts for one or more subreddits (one draft each). 10 credits per draft. Each target sub is auto-added to the brand's pool immediately (prune with reddit_remove_from_pool); a sub not in the pool still works and returns subredditNotice. Each draft is checked against sub rules: passed (saved approved), needs_review or blocked (not approved, status 'created'; do NOT post as is). approve_post on those returns CHECK_OVERRIDE_REQUIRED; never use override=true unless the user explicitly says so. ~30-90s per variation; returns inline if fast, else postId: poll get_post until operationStatus COMPLETED, don't call again while pending.",
    {
      subreddit: z.string().optional().describe("One subreddit, e.g. 'entrepreneur'. Pass this OR subreddits."),
      subreddits: z.array(z.string().min(1)).min(1).optional().describe("Several subreddits. Pass this OR subreddit."),
      voiceId: z.string().optional().describe("Voice id from list_voices, or 'none'"),
      sourcePostId: z.string().optional().describe("Blog article id. Use this OR sourceContent."),
      sourceContent: z.string().optional().describe("Raw content. Use this OR sourcePostId."),
      sourceTitle: z.string().optional().describe("Title, with sourceContent"),
      angle: z.string().optional().describe("e.g. 'educational' (default), 'story'"),
      length: z.enum(["short", "medium", "long"]).optional(),
      variations: z.number().int().min(1).max(3).optional().describe("Default 1"),
      founderContext: z.string().max(4000).optional().describe("Only real first-person facts the user gave. Without it, no first-person story."),
      allowLinks: z.boolean().optional().describe("false = no links (on top of sub rules). Default true."),
      allowMentions: z.boolean().optional().describe("false = no brand mentions (on top of sub rules). Default true."),
      brandId: brandOpt,
    },
    async ({ subreddit, subreddits, voiceId, sourcePostId, sourceContent, sourceTitle, angle, length, variations, founderContext, allowLinks, allowMentions, brandId }) => {
      const id = requireBrandId(brandId);
      if (subreddit === undefined && subreddits === undefined) {
        throw new Error("Provide either `subreddit` (single) or `subreddits` (fan-out to one draft per subreddit).");
      }
      const body: Record<string, unknown> = {};
      if (subreddit !== undefined) body.subreddit = subreddit;
      if (subreddits !== undefined) body.subreddits = subreddits;
      if (voiceId !== undefined) body.voiceId = voiceId;
      if (sourcePostId !== undefined) body.sourcePostId = sourcePostId;
      if (sourceContent !== undefined) body.sourceContent = sourceContent;
      if (sourceTitle !== undefined) body.sourceTitle = sourceTitle;
      if (angle !== undefined) body.angle = angle;
      if (length !== undefined) body.length = length;
      if (variations !== undefined) body.variations = variations;
      if (founderContext !== undefined) body.founderContext = founderContext;
      if (allowLinks !== undefined) body.allowLinks = allowLinks;
      if (allowMentions !== undefined) body.allowMentions = allowMentions;

      // The rewrite route creates a Post (not an Operation) and returns { jobId }.
      // It also returns `subredditNotice` (only when the target subreddit
      // isn't in the brand's pool yet) — captured here at kickoff since it's
      // computed synchronously in the route before the background job runs.
      // Poll the post endpoint inline — mirrors generate_post in posts.ts. Only
      // wait up to generateGracePollMs so we never hold the MCP request open
      // longer than the remote gateway tolerates.
      const resp = await api.post<{ jobId: string; subredditNotice?: string }>(
        apiPath`/api/agent/v1/brands/${id}/reddit/rewrite`,
        body
      );
      const postId = resp.jobId;
      const subredditNotice = resp.subredditNotice;
      const maxAttempts = Math.ceil(config.generateGracePollMs / config.pollIntervalMs);
      let post: Record<string, unknown> = {};
      let timedOut = false;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        await new Promise<void>((r) => setTimeout(r, config.pollIntervalMs));
        post = await api.get<Record<string, unknown>>(apiPath`/api/agent/v1/posts/${postId}`);
        const inner = (post.post ?? post) as Record<string, unknown>;
        const opStatus = inner.operationStatus as string | null | undefined;
        if (opStatus === "FAILED") {
          const errMsg =
            (inner.errorMessage as string | undefined) ??
            (inner.progressMessage as string | undefined) ??
            "Rewrite failed";
          throw new Error(`Reddit rewrite failed: ${errMsg}`);
        }
        if (opStatus === "COMPLETED") break;
        if (attempt === maxAttempts - 1) timedOut = true;
      }

      if (timedOut) {
        const noticeSuffix = subredditNotice ? `\n\n${subredditNotice}` : "";
        return {
          content: [{
            type: "text" as const,
            text: `Reddit rewrite still in progress. Poll get_post with postId: ${postId} until operationStatus is COMPLETED.${noticeSuffix}`,
          }],
        };
      }
      const inner = (post.post ?? post) as Record<string, unknown>;
      const savedIds = savedPostIds(inner.outputData);
      const drafts: Record<string, unknown>[] = [];
      for (const draftId of savedIds.slice(0, 12)) {
        try {
          const d = await api.get<Record<string, unknown>>(apiPath`/api/agent/v1/posts/${draftId}`);
          drafts.push({ id: draftId, ...((d.post ?? d) as Record<string, unknown>) });
        } catch {
          // A draft that cannot be read is left out; the job counts still report it.
        }
      }
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({ postId, ...shapeRewriteResult(inner, drafts, subredditNotice) }),
        }],
      };
    }
  );

  // ── List saved reddit posts ───────────────────────────────────────────────
  server.tool(
    "reddit_list_posts",
    "List saved Reddit drafts (from reddit_rewrite), cursor-paginated. Each has id, content, outputData (redditTitle, body, subreddit, etc.), assets and postKind (change with reddit_set_post_media), status and check. Only check state passed is approved: do not post needs_review, blocked or unchecked drafts as they are; rule_breaks/issues say why. metrics (views, upvotes, comments, status live|removed|hidden|deleted) is null until published and synced, not zero. For rollups and trends use reddit_performance.",
    {
      cursor: z.string().optional().describe("From the previous page"),
      limit: z.number().int().min(1).max(50).optional().describe("Default 20."),
      brandId: brandOpt,
    },
    async ({ cursor, limit, brandId }) => {
      const id = requireBrandId(brandId);
      const qs = new URLSearchParams();
      if (cursor) qs.set("cursor", cursor);
      if (limit !== undefined) qs.set("limit", String(limit));
      const suffix = apiQuery(qs);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/reddit/posts${suffix}`);
      return { content: [{ type: "text" as const, text: JSON.stringify(shapeDraftList(data)) }] };
    }
  );

  // ── Edit the text of a saved reddit draft ─────────────────────────────────
  server.tool(
    "reddit_edit_draft",
    "Edit title, body and/or first comment of a saved Reddit draft (from reddit_rewrite / reddit_list_posts). Each field sent replaces that text in full; others are kept. Free. Re-checked against subreddit rules: check.status passed|needs_review|blocked, check.ruleBreaks names the broken rule. Tell the user if not passed. Cannot change a post already live on Reddit.",
    {
      postId: z.string().describe("Draft id from reddit_list_posts"),
      title: z.string().min(1).max(300).optional(),
      body: z.string().min(1).max(40000).optional().describe("Full new body"),
      firstComment: z.string().max(10000).optional(),
      brandId: brandOpt,
    },
    async ({ postId, title, body, firstComment, brandId }) => {
      const id = requireBrandId(brandId);
      if (title === undefined && body === undefined && firstComment === undefined) {
        throw new Error("Send at least one of title, body or firstComment.");
      }
      const data = await api.patch<unknown>(apiPath`/api/agent/v1/brands/${id}/reddit/posts/${postId}`, { title, body, firstComment });
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── Set the media on a saved reddit draft ─────────────────────────────────
  server.tool(
    "reddit_set_post_media",
    "Attach media from the brand's asset library to a saved Reddit draft, replacing existing media. 1 image = image post, 2-20 images = gallery, exactly 1 video = video post. jpg/png/gif/webp or mp4/mov; no mixing images and video. Returns { postKind, assets, warning }. warning = the subreddit is known not to allow this kind (media is still saved): tell the user and consider another sub or kind. Nothing is posted to Reddit; the user sends the draft from the dashboard with the PostKing browser extension (if Reddit rejects the upload, only the title is filled).",
    {
      postId: z.string().describe("Reddit draft id from reddit_list_posts or reddit_rewrite."),
      assetIds: z.array(z.string().min(1)).max(20).describe("In display order, from list_assets (or upload_asset / import_asset_from_url first). [] clears media, back to text post."),
      brandId: brandOpt,
    },
    async ({ postId, assetIds, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.patch<unknown>(apiPath`/api/agent/v1/brands/${id}/reddit/posts/${postId}/media`, { assetIds });
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── Discover subreddits by user-directed search (sync, 15 credits) ────────
  server.tool(
    "reddit_discover_subreddits",
    "Search Reddit for subreddits by your own queries, beyond the brand-signal pool (reddit_generate_pool). Sorted by subscribers, flags already_in_pool. NSFW only for brands marked Adult. Tell the user when a sub is under 500 members or inactive (no post in 30 days). Costs 15 credits per call, even if cached. Next: reddit_add_to_pool with chosen names, or reddit_rewrite (auto-adds). Remove with reddit_remove_from_pool.",
    {
      queries: z
        .array(z.string().min(1))
        .min(1)
        .max(8)
        .describe("1-8 queries, e.g. ['ai agents','mcp']."),
      context: z
        .string()
        .optional()
        .describe("What the brand wants and excludes, e.g. 'Hermes the AI agent framework, not the fashion brand'. Recommended for ambiguous queries."),
      minSubs: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Default 500."),
      detail: detailParam("medium"),
      brandId: brandOpt,
    },
    async ({ queries, context, minSubs, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = { queries };
      if (context !== undefined) body.context = context;
      if (minSubs !== undefined) body.minSubs = minSubs;
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/reddit/discover`, body);
      const raw = data != null && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const list = Array.isArray(raw.subreddits)
        ? raw.subreddits
        : Array.isArray(raw.results)
          ? raw.results
          : Array.isArray(data)
            ? (data as unknown[])
            : [];
      const rows = (list as unknown[]).filter(
        (r): r is Record<string, unknown> => r != null && typeof r === "object"
      );
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            count: rows.length,
            creditsCharged: raw.creditsCharged,
            detail,
            subreddits: rows.map((r) => shapeDiscoveryRow(r, detail)),
          }),
        }],
      };
    }
  );

  // ── Add subreddits to the brand pool (sync, 0 credits) ────────────────────
  server.tool(
    "reddit_add_to_pool",
    "Add subreddits to the brand's pool by name. Free. Each is looked up live on Reddit (about + rules); existing names are updated. Partial success is normal: failures come back in failed [{name, reason, retryable}] while the rest commit. Report added and failed names with the reason. retryable true: the lookup failed (throttle/proxy), so retry, don't say the sub doesn't exist. false: it can't be added (nonexistent/banned/private). Subs under 500 members or with no post in 30 days are still added; check warnings and tell the user. Names typically come from reddit_discover_subreddits. Not needed before reddit_rewrite, which auto-adds off-pool subs.",
    {
      names: z
        .array(z.string().min(1))
        .min(1)
        .max(25)
        .describe("e.g. ['hermesagent','AI_Agents']; no r/ prefix, case-insensitive"),
      brandId: brandOpt,
    },
    async ({ names, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/reddit/pool/add`, { names });
      return { content: [{ type: "text" as const, text: JSON.stringify(shapeAddResult(data)) }] };
    }
  );

  // ── Remove subreddits from the brand pool (sync, 0 credits) ───────────────
  server.tool(
    "reddit_remove_from_pool",
    "Remove subreddits from the brand's pool (e.g. after reddit_rewrite auto-added unwanted ones). Free. Only unsubscribes this brand; can be re-added. Names not in the pool return in notFound and are not an error.",
    {
      names: z
        .array(z.string().min(1))
        .min(1)
        .max(50)
        .describe("Case-insensitive, no 'r/' needed, e.g. ['hermesagent']"),
      brandId: brandOpt,
    },
    async ({ names, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/reddit/pool/remove`, { names });
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );
}
