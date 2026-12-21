import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { apiPath, apiQuery } from "../apiPath.js";

/**
 * Reply drafts (feature 151): queue a Reddit comment / Quora answer for the
 * PostKing browser extension to fill in the user's own Chrome. The server is
 * only a mailbox; the extension fills the box and the user clicks submit.
 * There is deliberately no tool for filled/done — that is the extension's job.
 * reply_draft_update edits the body of a not-yet-posted draft (PATCH) and re-queues it.
 * Proxies `/api/agent/v1/brands/{id}/reply-drafts` and `/api/agent/v1/reply-drafts/{id}`.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

const STATUSES = ["queued", "filled", "posted", "removed", "stale", "done", "failed", "cancelled"] as const;

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });

export function registerReplyDraftTools(server: McpServer) {
  // ── reply_draft_create ───────────────────────────────────────────────
  server.tool(
    "reply_draft_create",
    [
      "Queues a draft. The PostKing extension fills it in the user's browser. The user posts it.",
      "Queue a reply for a Reddit thread (comment) or a Quora question (answer). Needs the PostKing Chrome extension installed and logged in with this brand selected; it checks for queued drafts about once a minute, opens the thread, and fills the comment/answer box. Nothing is ever submitted automatically: the user reviews the text and clicks Comment/Post themselves.",
      "Max 10 drafts per brand per day (11th is refused with a 429). Drafts cancelled before the extension filled them don't count. To bring back a cancelled draft, use reply_draft_update instead of creating a new one.",
      "threadUrl: Reddit must be a thread URL like https://www.reddit.com/r/<sub>/comments/<id>/…; Quora must be a question URL like https://www.quora.com/<question-slug> (not a profile, space, topic or /answer/ link). platform must match the URL. body is 1-10,000 characters.",
      "humanize (boolean, default false): runs PostKing's anti-slop + humanizer pass on the body before it's stored; the stored text is the cleaned version. Markdown (lists, bold, links, code) is kept; if the pass fails nothing is stored. Free.",
      "Reddit only: the community's rules are checked before saving. Where links or self-promotion are not allowed, markdown links are reduced to their text and links to the brand's own site are replaced with the brand name (third-party links are left and reported). If the rules cannot be loaded, the body is saved unchanged. The result includes ruleCheck (subreddit, policy, reason, linksReplaced, linksLeft, note); read ruleCheck.note.",
      "draft.tag says what the saved text carries: link (the brand's own link), mention (names the brand, no link) or value_only (neither). It is worked out from the text, so there is nothing to set; the extension shows it to the user.",
      "Returns { draft, humanized, ruleCheck? } with status 'queued'. Track it with reply_drafts_list (queued → filled once the extension has filled the box, → posted once the extension finds it live on Reddit (done when marked manually), or failed with an error such as 'Thread is archived').",
    ].join(" "),
    {
      platform: z.enum(["reddit", "quora"]).describe("Where the reply goes. Must match threadUrl."),
      threadUrl: z.string().min(1).describe("Reddit thread URL (/r/<sub>/comments/<id>/…) or Quora question URL."),
      body: z.string().min(1).max(10000).describe("The reply text (markdown for Reddit), 1-10,000 characters."),
      humanize: z
        .boolean()
        .optional()
        .default(false)
        .describe("Run PostKing's anti-slop + humanizer pass on the body before it's stored. The stored text is the cleaned version."),
      brandId: brandOpt,
    },
    async ({ platform, threadUrl, body, humanize, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<{ draft?: { ruleCheck?: { note?: string | null } } | null; humanized?: boolean }>(apiPath`/api/agent/v1/brands/${id}/reply-drafts`, {
        platform,
        threadUrl,
        body,
        ...(humanize ? { humanize: true } : {}),
      });
      const ruleCheck = data?.draft?.ruleCheck ?? null;
      return json({
        queued: true,
        humanized: data?.humanized ?? false,
        draft: data?.draft ?? null,
        ...(ruleCheck?.note ? { ruleNote: ruleCheck.note } : {}),
        next: "The extension fills it within about a minute if Chrome is open. The user then reviews and posts it. Check progress with reply_drafts_list.",
      });
    }
  );

  // ── reply_drafts_list ────────────────────────────────────────────────
  server.tool(
    "reply_drafts_list",
    [
      "List the brand's reply drafts, oldest first. Free, read-only.",
      "status filter: one of queued | filled | posted | removed | stale | done | failed | cancelled, or an array of them. Omit for all. limit 1-100 (default 50).",
      "queued = waiting for the extension; filled = text is in the box, waiting for the user to post; posted = the extension found it live on Reddit or Quora; removed = mods removed it or it is hidden from the public; stale = filled over 72h ago and never found live (re-queue it); done = user marked it posted (Quora / manual); failed = see `error`; cancelled.",
      "Each draft has a `tag`, read from its text: link (contains the brand's own link), mention (names the brand, no link) or value_only (neither). The extension shows it on the draft; edit the text to change it.",
      "Quora drafts also carry a `quora` field once the extension has found the answer live: { answerUrl, views, upvotes, shares, comments, status: live | removed, collapseType, lastSyncedAt }. The numbers are filled in by the extension's Quora sync about twice a day (lastSyncedAt says how fresh they are); `quora` is null until an answer was matched, and Reddit drafts never have it. A Quora draft moves to posted when the answer is found live and to removed when Quora deleted, hid or collapsed it.",
    ].join(" "),
    {
      status: z
        .union([z.enum(STATUSES), z.array(z.enum(STATUSES)).min(1)])
        .optional()
        .describe("Status or list of statuses to include."),
      limit: z.number().int().min(1).max(100).optional().describe("Max drafts to return (1-100, default 50)."),
      brandId: brandOpt,
    },
    async ({ status, limit, brandId }) => {
      const id = requireBrandId(brandId);
      const parts: string[] = [];
      if (status) parts.push(`status=${Array.isArray(status) ? status.join(",") : status}`);
      if (limit !== undefined) parts.push(`limit=${limit}`);
      const query = parts.join("&");
      const data = await api.get<{ drafts?: unknown[] }>(apiPath`/api/agent/v1/brands/${id}/reply-drafts${apiQuery(query)}`);
      const drafts = data?.drafts ?? [];
      return json({ count: drafts.length, drafts });
    }
  );

  // ── reply_draft_cancel ───────────────────────────────────────────────
  server.tool(
    "reply_draft_cancel",
    [
      "Cancel a reply draft (sets status to cancelled). Works on queued, filled or failed drafts. A cancelled draft can be brought back with reply_draft_update, which re-queues it without using a new daily slot.",
      "Cancelling does not remove text the extension already put into a Reddit/Quora box in the user's browser, and a draft that is already done cannot be cancelled (409). Get ids from reply_drafts_list.",
    ].join(" "),
    {
      draftId: z.string().min(1).describe("Draft id from reply_draft_create or reply_drafts_list."),
    },
    async ({ draftId }) => {
      const data = await api.delete<{ draft?: unknown }>(apiPath`/api/agent/v1/reply-drafts/${draftId}`);
      return json({ cancelled: true, draft: data?.draft ?? null });
    }
  );

  // ── reply_draft_update ───────────────────────────────────────────────
  server.tool(
    "reply_draft_update",
    [
      "Edit the text of a reply draft. Drafts that are queued, filled, failed, stale or cancelled can be edited (editing a cancelled draft re-queues it, the way to bring one back without a new daily slot); posted, removed or done drafts are refused with a 409.",
      "Saving re-queues the draft (status queued, error and filledAt cleared) so the PostKing extension fills the new text in the user's browser; the user still reviews and posts it themselves. Text already put into a Reddit/Quora box is not removed.",
      "body is the full replacement text, 1-10,000 characters. humanize (boolean, default false): run PostKing's anti-slop + humanizer pass on the body before it's stored; if the pass fails nothing is saved. Free.",
      "Reddit drafts get the same community-rules check as reply_draft_create: where links are not allowed they are rewritten or reported. Read ruleNote in the result. Returns { updated, humanized, draft, ruleNote? }. Get ids from reply_drafts_list.",
    ].join(" "),
    {
      id: z.string().min(1).describe("Draft id from reply_draft_create or reply_drafts_list."),
      body: z.string().min(1).max(10000).describe("The new reply text (markdown for Reddit), 1-10,000 characters."),
      humanize: z
        .boolean()
        .optional()
        .default(false)
        .describe("Run PostKing's anti-slop + humanizer pass on the body before it's stored. The stored text is the cleaned version."),
    },
    async ({ id, body, humanize }) => {
      const data = await api.patch<{ draft?: unknown; humanized?: boolean; ruleCheck?: { note?: string | null } | null }>(
        apiPath`/api/agent/v1/reply-drafts/${id}`,
        { body, ...(humanize ? { humanize: true } : {}) }
      );
      const note = data?.ruleCheck?.note;
      return json({
        updated: true,
        humanized: data?.humanized ?? false,
        draft: data?.draft ?? null,
        ...(note ? { ruleNote: note } : {}),
        next: "The draft is queued again; the extension fills the new text within about a minute if Chrome is open. Check progress with reply_drafts_list.",
      });
    }
  );

  // ── reddit_performance (153) ─────────────────────────────────────────
  server.tool(
    "reddit_performance",
    [
      "How the brand's PostKing-made Reddit posts and replies are doing. Free, read-only.",
      "Data comes from the PostKing extension, which reads the user's own Reddit profile every few hours and keeps only items made from PostKing drafts (Reddit post drafts + reply drafts).",
      "days: 7 | 30 | 90 (default 7). account: optional Reddit username to filter by (the brand may have used several accounts; the result's accounts[] lists each with status active|suspended|not_found and its own stats, and is never filtered). Returns { account, accounts, sync, kpis (views, posted, upvotes, removed — each with previous period — and toPost), toPost (drafts and reply drafts still waiting, oldest first), ambiguous (posts needing the user to confirm which draft they came from), posted (each live item: subreddit, permalink, postedAt, views, upvotes, comments, status live|removed|hidden|deleted), communities (per subreddit: views, typical upvotes, removed %), byType (posts vs replies), insights }.",
      "Views exist for posts only (Reddit doesn't count views on comments). Use removals per community before suggesting where to post next. sync.lastSyncAt null means the extension hasn't synced yet.",
    ].join(" "),
    {
      days: z.union([z.literal(7), z.literal(30), z.literal(90)]).optional().describe("Window in days: 7, 30 or 90 (default 7)."),
      account: z.string().max(40).optional().describe("Only count items posted from this Reddit account (case-insensitive). Omit for all accounts."),
      brandId: brandOpt,
    },
    async ({ days, account, brandId }) => {
      const id = requireBrandId(brandId);
      const perfQuery = new URLSearchParams({ days: String(days ?? 7) });
      if (account?.trim()) perfQuery.set("account", account.trim());
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/reddit/performance${apiQuery(perfQuery)}`);
      return json(data);
    }
  );
}
