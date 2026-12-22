import { beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), put: vi.fn() }));
vi.mock("../src/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/client.js")>()),
  api,
}));
vi.mock("../src/state.js", () => ({ requireBrandId: (id?: string) => id ?? "b1" }));

import { ApiError } from "../src/client.js";
import { registerReplyDraftTools } from "../src/tools/reply-drafts.js";
import { annotationsFor } from "../src/toolAnnotations.js";

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
const tools = new Map<string, Handler>();
const descriptions = new Map<string, string>();
const shapes = new Map<string, Record<string, { description?: string }>>();
registerReplyDraftTools({
  tool: (n: string, d: string, s: Record<string, { description?: string }>, h: Handler) => {
    tools.set(n, h);
    descriptions.set(n, d);
    shapes.set(n, s);
  },
} as unknown as McpServer);
const run = async (name: string, args: Record<string, unknown> = {}) =>
  JSON.parse((await tools.get(name)!(args)).content[0].text);

const draft = { id: "d1", status: "queued" };

describe("reply draft tools", () => {
  beforeEach(() => vi.clearAllMocks());

  it("registers exactly these tools (no filled/done setter)", () => {
    expect([...tools.keys()].sort()).toEqual(["reddit_performance", "reply_draft_cancel", "reply_draft_create", "reply_draft_update", "reply_drafts_list"]);
  });

  it("create: description carries the contract sentence", () => {
    const d = descriptions.get("reply_draft_create");
    expect(d).toContain("Queue a draft");
    expect(d).toContain("The PostKing Chrome extension");
    expect(d).toContain("Nothing is submitted automatically: the user reviews and posts it.");
  });

  it("create: POSTs platform/threadUrl/body to the brand route", async () => {
    api.post.mockResolvedValue({ draft });
    const args = { platform: "reddit", threadUrl: "https://www.reddit.com/r/x/comments/abc/t/", body: "hi" };
    expect(await run("reply_draft_create", args)).toMatchObject({ queued: true, humanized: false, draft });
    expect(api.post).toHaveBeenCalledWith("/api/agent/v1/brands/b1/reply-drafts", args);
  });

  it("create: humanize=true is sent and humanized is surfaced", async () => {
    api.post.mockResolvedValue({ draft, humanized: true });
    const args = { platform: "reddit", threadUrl: "https://www.reddit.com/r/x/comments/abc/t/", body: "hi" };
    expect(await run("reply_draft_create", { ...args, humanize: true })).toMatchObject({ humanized: true, draft });
    expect(api.post).toHaveBeenCalledWith("/api/agent/v1/brands/b1/reply-drafts", { ...args, humanize: true });
  });

  it("create: humanize=false is not sent", async () => {
    api.post.mockResolvedValue({ draft, humanized: false });
    const args = { platform: "reddit", threadUrl: "https://www.reddit.com/r/x/comments/abc/t/", body: "hi" };
    await run("reply_draft_create", { ...args, humanize: false });
    expect(api.post).toHaveBeenCalledWith("/api/agent/v1/brands/b1/reply-drafts", args);
  });

  it("create: description documents humanize", () => {
    expect(shapes.get("reply_draft_create")!.humanize.description).toContain("anti-slop/humanizer pass before storing");
  });

  it("create: 429 surfaces the server message", async () => {
    const msg = "Daily limit reached: 10 reply drafts per brand per day. Try again tomorrow.";
    api.post.mockRejectedValue(new ApiError(429, msg));
    await expect(run("reply_draft_create", { platform: "quora", threadUrl: "https://www.quora.com/q", body: "x" })).rejects.toThrow(msg);
  });

  it("list: no filter hits the bare path", async () => {
    api.get.mockResolvedValue({ drafts: [draft] });
    expect(await run("reply_drafts_list")).toEqual({ count: 1, drafts: [draft] });
    expect(api.get).toHaveBeenCalledWith("/api/agent/v1/brands/b1/reply-drafts");
  });

  it("list: Quora drafts pass the quora field through; description explains it", async () => {
    const quora = { answerUrl: "https://www.quora.com/q/answer/Me", views: 10, upvotes: 2, shares: 0, comments: 1, status: "live", collapseType: null, lastSyncedAt: "2026-12-10T10:00:00.000Z" };
    api.get.mockResolvedValue({ drafts: [{ ...draft, platform: "quora", quora }, { ...draft, id: "d2", quora: null }] });
    const out = (await run("reply_drafts_list")) as { drafts: Array<{ quora: unknown }> };
    expect(out.drafts[0].quora).toEqual(quora);
    expect(out.drafts[1].quora).toBeNull();
    const d = descriptions.get("reply_drafts_list") ?? "";
    expect(d).toContain("Quora drafts found live also have quora {");
    expect(d).toContain("views, upvotes, shares, comments");
    expect(d).toContain("about twice a day");
  });

  it("list: single status and limit", async () => {
    api.get.mockResolvedValue({ drafts: [] });
    await run("reply_drafts_list", { status: "queued", limit: 5 });
    expect(api.get).toHaveBeenCalledWith("/api/agent/v1/brands/b1/reply-drafts?status=queued&limit=5");
  });

  it("list: status array becomes a comma list", async () => {
    api.get.mockResolvedValue({ drafts: [] });
    await run("reply_drafts_list", { status: ["queued", "filled"] });
    expect(api.get).toHaveBeenCalledWith("/api/agent/v1/brands/b1/reply-drafts?status=queued,filled");
  });

  it("cancel: DELETEs by encoded id", async () => {
    api.delete.mockResolvedValue({ draft: { id: "a b", status: "cancelled" } });
    expect(await run("reply_draft_cancel", { draftId: "a b" })).toMatchObject({ cancelled: true });
    expect(api.delete).toHaveBeenCalledWith("/api/agent/v1/reply-drafts/a%20b");
  });

  it("update: PATCHes body by encoded id, humanize omitted when false", async () => {
    api.patch.mockResolvedValue({ draft, humanized: false });
    expect(await run("reply_draft_update", { id: "a b", body: "new", humanize: false })).toMatchObject({ updated: true, humanized: false, draft });
    expect(api.patch).toHaveBeenCalledWith("/api/agent/v1/reply-drafts/a%20b", { body: "new" });
  });

  it("update: humanize=true is sent and ruleNote surfaced", async () => {
    api.patch.mockResolvedValue({ draft, humanized: true, ruleCheck: { note: "r/x does not allow links." } });
    const out = await run("reply_draft_update", { id: "d1", body: "new", humanize: true });
    expect(out).toMatchObject({ humanized: true, ruleNote: "r/x does not allow links." });
    expect(api.patch).toHaveBeenCalledWith("/api/agent/v1/reply-drafts/d1", { body: "new", humanize: true });
  });

  it("update: 409 surfaces the server message; description names editable statuses", async () => {
    const msg = "This reply is already done and can't be edited.";
    api.patch.mockRejectedValue(new ApiError(409, msg));
    await expect(run("reply_draft_update", { id: "d1", body: "x" })).rejects.toThrow(msg);
    expect(descriptions.get("reply_draft_update")).toContain("queued, filled, failed, stale or cancelled");
  });

  it("annotations: update is a non-destructive idempotent write", () => {
    expect(annotationsFor("reply_draft_update")).toMatchObject({ destructiveHint: false, readOnlyHint: false, idempotentHint: true });
  });

  it("annotations: cancel is destructive, list is read-only, create is a plain write", () => {
    expect(annotationsFor("reply_draft_cancel")).toMatchObject({ destructiveHint: true, readOnlyHint: false });
    expect(annotationsFor("reply_drafts_list")).toMatchObject({ readOnlyHint: true });
    expect(annotationsFor("reddit_performance")).toMatchObject({ readOnlyHint: true });
    expect(annotationsFor("reply_draft_create")).toMatchObject({ destructiveHint: false, readOnlyHint: false });
  });
});
