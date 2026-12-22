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
    "Queue a draft Reddit comment or Quora answer. The PostKing Chrome extension (installed, logged in, this brand selected) checks about once a minute, opens the thread and fills the box. Nothing is submitted automatically: the user reviews and posts it. Free. Max 10 drafts per brand per day (429 after); drafts cancelled before being filled don't count. To revive a cancelled draft use reply_draft_update, not a new one.\nReddit only: community rules are checked before saving. Where links or self-promotion are banned, markdown links become their text and links to the brand's site become the brand name; third-party links are left and reported. If rules can't load, the body is saved unchanged. Read ruleCheck.note in the result.\nReturns {draft, humanized, ruleCheck?} with status queued. draft.tag is derived from the text: link (brand's link), mention (brand name, no link) or value_only. Track with reply_drafts_list.",
    {
      platform: z.enum(["reddit", "quora"]).describe("Must match threadUrl."),
      threadUrl: z.string().min(1).describe("Reddit thread URL (https://www.reddit.com/r/<sub>/comments/<id>/…) or Quora question URL (https://www.quora.com/<question-slug>; not a profile, space, topic or /answer/ link)."),
      body: z.string().min(1).max(10000).describe("Reply text, markdown for Reddit."),
      humanize: z
        .boolean()
        .optional()
        .default(false)
        .describe("Clean the body with the anti-slop/humanizer pass before storing. Markdown is kept. If the pass fails, nothing is stored."),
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
    "List the brand's reply drafts, oldest first. Free, read-only. Statuses: queued = waiting for the extension; filled = text in the box, waiting for the user to post; posted = found live on Reddit/Quora; removed = removed by mods or hidden (Quora: deleted, hidden or collapsed); stale = filled over 72h ago and never found live (re-queue it); done = user marked posted manually; failed = see error; cancelled. tag: link (brand's link), mention (brand name, no link) or value_only; edit the text to change it. Quora drafts found live also have quora {answerUrl, views, upvotes, shares, comments, status: live|removed, collapseType, lastSyncedAt}, synced about twice a day; null until matched. Reddit drafts never have it.",
    {
      status: z
        .union([z.enum(STATUSES), z.array(z.enum(STATUSES)).min(1)])
        .optional()
        .describe("One status or a list. Omit for all."),
      limit: z.number().int().min(1).max(100).optional().describe("Default 50."),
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
    "Cancel a queued, filled or failed reply draft; done drafts can't be cancelled (409). reply_draft_update can re-queue it without using a new daily slot. Doesn't remove text the extension already put in the Reddit/Quora box in the user's browser.",
    {
      draftId: z.string().min(1).describe("From reply_draft_create or reply_drafts_list."),
    },
    async ({ draftId }) => {
      const data = await api.delete<{ draft?: unknown }>(apiPath`/api/agent/v1/reply-drafts/${draftId}`);
      return json({ cancelled: true, draft: data?.draft ?? null });
    }
  );

  // ── reply_draft_update ───────────────────────────────────────────────
  server.tool(
    "reply_draft_update",
    "Replace the text of a reply draft. Allowed for queued, filled, failed, stale or cancelled drafts (cancelled is re-queued without using a new daily slot); posted, removed or done get a 409. Saving re-queues it so the extension fills the new text; the user still posts it. Text already in a Reddit/Quora box is not removed. Free. Reddit drafts get the same community-rules check as reply_draft_create; read ruleNote. Returns {updated, humanized, draft, ruleNote?}.",
    {
      id: z.string().min(1).describe("Draft id from reply_draft_create or reply_drafts_list."),
      body: z.string().min(1).max(10000).describe("Full new reply text, markdown for Reddit."),
      humanize: z
        .boolean()
        .optional()
        .default(false)
        .describe("Clean the body with the anti-slop/humanizer pass before storing. If it fails, nothing is saved."),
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
    "Performance of the brand's PostKing-made Reddit posts and replies. Free, read-only. Synced every few hours by the PostKing extension; sync.lastSyncAt null = not synced yet. Returns kpis, toPost (waiting drafts), posted (live items with permalink, views, upvotes, comments, status), communities, byType, insights, ambiguous (posts needing user to confirm source draft), accounts. Views exist for posts only, not comments. Check removals per community before suggesting where to post next.",
    {
      days: z.union([z.literal(7), z.literal(30), z.literal(90)]).optional().describe("Default 7."),
      account: z.string().max(40).optional().describe("Filter by Reddit username (case-insensitive); accounts[] is never filtered. Omit for all."),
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
