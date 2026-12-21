import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { config } from "../config.js";
import { etaFor } from "../etas.js";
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
    [
      "Returns the brand's pool of relevant subreddits — THIS IS the brand-level subreddit match (each scored).",
      "Use it to answer 'which/what/top N subreddits should my brand post in?' — NO content needed; pass `top` for a top-N list. Rows keep the order the API returns (subs that allow promotion first, then by brand fit); the tool does not re-sort.",
      "Each row: brand_fit (0-10, how well the community's readers match the brand), subscribers, activity (status + 'last post N days ago'), tiny (under 500 members), promo_policy and promo_label (e.g. 'Megathread only', 'No promotion'; null = promotion allowed), plus warnings. Subs under 500 members or with no post in 30 days are flagged — and skipped by reddit_suggest.",
      "(reddit_suggest is a different, content-specific step.)",
      "Reddit is a repurpose-to-Reddit workflow, NOT a scheduled publishing medium.",
    ].join(" "),
    {
      top: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Return only the first N rows, in the order the API returns them (best brand fit first within each promotion tier)"),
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
    [
      "Kick off async generation of a subreddit pool for the brand — finds relevant subreddits by crawling Reddit.",
      `Typically takes ${etaFor("brand_reddit_pool_generate")}.`,
      "Returns { operationId, status }. Poll get_job with the operationId until state=completed, then call reddit_get_pool to see results.",
      "Reddit is a repurpose-to-Reddit workflow, NOT a scheduled publishing medium.",
    ].join(" "),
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
    [
      "Given a brand's content (a blog post by id, or pasted title+text), return up to 8 best-fit subreddits from the brand's pool, each with 2-3 distinct posting angles (angle type + tailored title + framing hook), plus promotion mode, buyer intent, match score, and the key rule to watch. Use an angle's title/hook to then draft a native post via reddit_rewrite.",
      "Subs that allow promotion come first, then restricted ones (no promotion, megathread only), each labelled via promo_label with the quoted rule in `restrictions`; each group is ordered by score. Each row also shows activity ('last post N days ago') and past_removals (this brand's posts removed there). Subs under 500 members or with no post in 30 days are left out — the response reports how many.",
      "Pass `founderContext` (real first-person facts: founder story, numbers) ONLY if the user actually gave them; without it, angles use customer or observation framing, never a made-up first-person story.",
      "short {subreddit,match_score,promo_label,activity,angle} (angle = first angle only); medium adds reason,rule_to_watch,restrictions,past_removals,angles (all angles); full = raw.",
      "Synchronous, 0 credits.",
      "Requires the brand pool to exist — call reddit_generate_pool first if it doesn't.",
      "Flow step 2 of 4: pool → SUGGEST → rewrite → list_posts.",
    ].join(" "),
    {
      postId: z.string().optional().describe("BlogArticle ID to suggest for (use this OR title+content)"),
      title: z.string().optional().describe("Content title (required when not passing postId)"),
      content: z.string().optional().describe("Content body (optional; used with title when not passing postId)"),
      founderContext: z.string().max(2000).optional().describe("Real first-person facts (founder story, numbers). Only pass what the user supplied; never invent."),
      allowLinks: z.boolean().optional().describe("true = only suggest subreddits whose rules permit links. Default false (no filtering)."),
      allowMentions: z.boolean().optional().describe("true = only suggest subreddits that permit at least a brand mention. Default false (no filtering)."),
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
    [
      "Async. Rewrite a blog article (or raw content) into a Reddit-native post for one subreddit (`subreddit`) or several at once (`subreddits`) — multiple subreddits fan out to N drafts, one per subreddit.",
      "Typically takes ~30–90 sec per variation.",
      "Every subreddit in the batch is auto-added to the brand's pool at rewrite time — before any draft is reviewed — so use reddit_remove_from_pool to prune subs the user decides against. Billing stays 10 credits per draft: N subreddits = N×10 credits.",
      "Every draft is checked against the subreddit's stated rules and promotion policy, then saved with a check: passed (saved approved), needs_review or blocked (saved NOT approved, status 'created'). needs_review and blocked drafts must NOT be posted as they are — blocked ones list the rule and the quoted words that break it. The result shows counts { passed, needsReview, blocked } and each draft's check.",
      "Approving a needs_review or blocked draft (approve_post) returns CHECK_OVERRIDE_REQUIRED; never retry with override=true unless the user explicitly says to approve it anyway.",
      "Pass `founderContext` only with real first-person facts the user gave; otherwise the post is written as an observation, how-to or question.",
      "Returns quickly — if generation finishes within a short grace window, the finished Reddit post is returned inline; otherwise it returns a postId and a 'still in progress' status. Poll get_post with that postId until operationStatus is COMPLETED. Do NOT call reddit_rewrite again for the same request while it's pending.",
      "The subreddit does NOT need to be in the brand's pool — if it isn't, the rewrite still proceeds using general Reddit best-practices, and the result includes a `subredditNotice` string flagging that this subreddit hasn't been onboarded yet.",
      "Flow step 3 of 4: pool → suggest → REWRITE → list_posts.",
    ].join(" "),
    {
      subreddit: z.string().optional().describe("Single target subreddit name (legacy one-element alias; e.g. 'entrepreneur'). Pass this OR `subreddits`."),
      subreddits: z.array(z.string().min(1)).min(1).optional().describe("Target subreddit names — fans out to one draft per subreddit (e.g. from reddit_discover_subreddits picks). Pass this OR `subreddit`."),
      voiceId: z.string().optional().describe("Voice profile ID (use list_voices to get IDs; pass 'none' for no voice)"),
      sourcePostId: z.string().optional().describe("BlogArticle ID to rewrite (use this OR sourceContent)"),
      sourceContent: z.string().optional().describe("Raw content body to rewrite (use this OR sourcePostId)"),
      sourceTitle: z.string().optional().describe("Title of the source content (used with sourceContent)"),
      angle: z.string().optional().describe("Angle/framing for the post, e.g. 'educational', 'story' (default: 'educational')"),
      length: z.enum(["short", "medium", "long"]).optional().describe("Target post length"),
      variations: z.number().int().min(1).max(3).optional().describe("Number of variations to generate (default 1, max 3)"),
      founderContext: z.string().max(4000).optional().describe("Real first-person facts to draw on (founder story, numbers, a case study). Without it the post is written as an observation, how-to or question, never a first-person story."),
      allowLinks: z.boolean().optional().describe("Set false to keep links out of the drafts (applied on top of each subreddit's own rules). Default true."),
      allowMentions: z.boolean().optional().describe("Set false to keep brand mentions out of the drafts (applied on top of each subreddit's own rules). Default true."),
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
    [
      "List saved Reddit posts (outputs of reddit_rewrite). Cursor-paginated.",
      "Returns { posts: [{ id, platform, content, outputData, sessionId, voiceId, createdAt, metrics }], nextCursor }.",
      "outputData contains: redditTitle, body, notes, wordCount, angle, length, subreddit, variationIndex, check.",
      "Each post also has `assets` (media attached to the draft: [{ id, url, name, format }]) and `postKind` (text | image | gallery | video). Change them with reddit_set_post_media.",
      "Each post has `status` and a `check` summary: state passed (approved, ready) | needs_review | blocked | unchecked, with rule_breaks (rule + quoted words) or issues explaining why, and `ready_to_post`. needs_review and blocked drafts are NOT approved — do not post them as they are.",
      "Each post also has `metrics` once it has been published and synced from Reddit: { views (Reddit's approximate count, null if Reddit showed none), viewsText, upvotes (net score), upvoteRatio, comments, opReplies (our replies in the thread), subreddit, permalink, postedAt, status live|removed|hidden|deleted, lastSyncedAt }. metrics null = not published/synced yet (not zero). For rollups and trends use reddit_performance.",
      "Flow step 4 of 4: pool → suggest → rewrite → LIST_POSTS.",
    ].join(" "),
    {
      cursor: z.string().optional().describe("Pagination cursor from a previous page"),
      limit: z.number().int().min(1).max(50).optional().describe("Page size (default 20, max 50)"),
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
    [
      "Change the title, body and/or first comment of a saved Reddit draft (a post from reddit_rewrite / reddit_list_posts). Use this to change a Reddit post's title.",
      "Send only the fields you want to change; each one replaces the current text in full, and everything else on the draft is kept. Free.",
      "The draft is re-checked against the subreddit's rules. Returns { title, body, firstComment?, check, notes, status }: check.status is passed | needs_review | blocked, and check.ruleBreaks says which rule the new text breaks. Tell the user if it is not passed.",
      "Edits the saved draft only; it cannot change a post that is already live on Reddit (Reddit does not allow title edits).",
    ].join(" "),
    {
      postId: z.string().describe("Saved Reddit draft id (from reddit_list_posts)"),
      title: z.string().min(1).max(300).optional().describe("New title, up to 300 characters"),
      body: z.string().min(1).max(40000).optional().describe("Full new body"),
      firstComment: z.string().max(10000).optional().describe("New first comment"),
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
    [
      "Attach image, gallery or video media from the brand's asset library to a saved Reddit draft (a post from reddit_rewrite / reddit_list_posts). Replaces whatever media the draft had; pass an empty assetIds to clear it back to a text post.",
      "The post kind follows the files: 1 image = image post, 2-20 images = gallery, exactly 1 video = video post. Images are jpg/png/gif/webp, video is mp4/mov; images and video can't be mixed. Get asset ids from list_assets, or upload first with upload_asset / import_asset_from_url.",
      "Returns { postKind, assets, warning }. warning is set when the subreddit is known not to allow that kind of post (e.g. \"r/x doesn't allow video posts.\"); the media is still saved, so tell the user and consider another sub or kind.",
      "Nothing is posted to Reddit. The user sends the draft from the dashboard with the PostKing browser extension, which attaches the files on Reddit's submit page; the extension falls back to filling only the title if Reddit's page won't take the upload.",
    ].join(" "),
    {
      postId: z.string().describe("Saved Reddit draft id (from reddit_list_posts)"),
      assetIds: z.array(z.string().min(1)).max(20).describe("Asset ids in display order. [] clears the media."),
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
    [
      "Search Reddit for subreddits in any direction the user chooses — this is how you find communities BEYOND the brand-signal pool (reddit_generate_pool only uses brand signals; this takes explicit queries).",
      "Pass 1-8 search queries. Returns a ranked list sorted by subscribers desc, each row flagged already_in_pool (already in THIS brand's pool) and already_cached (already known to the platform), with found_via listing which queries surfaced it. Non-public subreddits are always excluded. Adult (NSFW) communities are included only for brands marked Adult (NSFW).",
      "A good `context` string is what disambiguates ambiguous queries — e.g. 'hermes' the AI-agent framework vs the fashion brand vs parcel delivery. Describe what the brand actually wants and what to exclude. `minSubs` (minimum member count) defaults to 500; communities under 500 members are not worth a post. Each row shows activity ('last post N days ago') and `tiny`; say plainly when a sub is under 500 members or inactive (no post in 30 days).",
      "Costs 15 credits per call, flat, regardless of cache state (the relevance filter always runs fresh against your context).",
      "short {display_name,subscribers,already_in_pool,activity,tiny}; medium adds title, truncated public_description, found_via, already_cached; full = raw.",
      "Flow: DISCOVER → user picks → either reddit_add_to_pool with the chosen names, or go straight to reddit_rewrite for the chosen subreddit(s) — rewriting for a subreddit auto-adds it to the pool. Prune any time with reddit_remove_from_pool.",
    ].join(" "),
    {
      queries: z
        .array(z.string().min(1))
        .min(1)
        .max(8)
        .describe("1-8 search queries, e.g. ['ai agents', 'mcp', 'llm tools']. Each is searched against Reddit's subreddit index."),
      context: z
        .string()
        .optional()
        .describe("Free-text disambiguation: what the brand wants and what to exclude (e.g. 'Hermes the AI agent framework — NOT the fashion brand, NOT parcel delivery'). Strongly recommended for ambiguous queries."),
      minSubs: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Minimum member count. Default 500."),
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
    [
      "Add subreddits to the brand's pool by name (1-25 per call). Free — 0 credits.",
      "Each name is resolved live from Reddit (about + rules) and merged into the brand's pool; already-present names are updated in place.",
      "PARTIAL SUCCESS IS NORMAL: names that can't resolve come back in failed: [{ name, reason, retryable }] while the rest still commit. A non-empty failed list is NOT an error — report which names were added and which failed, and quote the reason.",
      "`retryable: true` means the LOOKUP failed (Reddit throttled us, proxy hiccup) — the subreddit is probably fine, so retry the call rather than telling the user it doesn't exist. `retryable: false` means the subreddit itself can't be added (nonexistent/banned/private).",
      "Each added row shows brand_fit (0-10), activity ('last post N days ago') and tiny. A sub under 500 members or with no post in 30 days is still added — check `warnings` and tell the user plainly.",
      "Typical source: names the user picked from reddit_discover_subreddits results. Not required before reddit_rewrite — rewriting for an off-pool subreddit auto-adds it to the pool.",
    ].join(" "),
    {
      names: z
        .array(z.string().min(1))
        .min(1)
        .max(25)
        .describe("Subreddit display names to add, e.g. ['hermesagent', 'AI_Agents'] (no 'r/' prefix needed; case-insensitive)"),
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
    [
      "Remove subreddits from the brand's pool by name (1-50 per call, case-insensitive). Free — 0 credits.",
      "Brand-scoped un-subscribe ONLY — it never touches the platform's global subreddit cache, so re-adding later is cheap.",
      "Names not present in the pool come back in notFound: string[] — that is still success, not an error; the rest are removed.",
      "Use it to prune after a reddit_rewrite fan-out auto-added subreddits the user no longer wants, or any time the pool needs curating.",
    ].join(" "),
    {
      names: z
        .array(z.string().min(1))
        .min(1)
        .max(50)
        .describe("Subreddit display names to remove, e.g. ['hermesagent'] (no 'r/' prefix needed; case-insensitive)"),
      brandId: brandOpt,
    },
    async ({ names, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/reddit/pool/remove`, { names });
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );
}
