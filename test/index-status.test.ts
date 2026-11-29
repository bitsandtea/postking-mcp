import { beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), put: vi.fn() }));
vi.mock("../src/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/client.js")>()),
  api,
}));
vi.mock("../src/state.js", () => ({ requireBrandId: (b?: string) => b ?? "brand1" }));

import { ApiError } from "../src/client.js";
import { registerIndexStatusTools } from "../src/tools/index-status.js";

type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>;

function tool(name: string): Handler {
  const tools = new Map<string, Handler>();
  registerIndexStatusTools({
    tool: (n: string, _d: string, _s: unknown, h: Handler) => {
      tools.set(n, h);
    },
  } as unknown as McpServer);
  return tools.get(name)!;
}

const row = (over: Record<string, unknown> = {}) => ({
  url: "https://x.com/a", contentType: "article", contentId: "c1", bucket: "indexed", coverageState: "Submitted and indexed",
  verdict: "PASS", googleCanonical: "https://x.com/a", userCanonical: "https://x.com/a", lastCrawlAt: "2026-11-28T00:00:00Z",
  inspectedAt: "2026-11-29T00:00:00Z", nextCheckAt: "2026-12-13T00:00:00Z", lastError: null, ...over,
});

describe("feature 165 index status tools", () => {
  beforeEach(() => vi.clearAllMocks());

  it("list: sends filters, drops zero buckets, includes canonicals only when they differ", async () => {
    api.get.mockResolvedValue({
      summary: { connected: true, total: 2, counts: { indexed: 1, other_canonical: 1, pending: 0 }, quota: { cap: 1500, usedToday: 3, day: "2026-11-29", resetsAt: "2026-11-30T08:00:00Z" } },
      rows: [row(), row({ url: "https://x.com/b", bucket: "other_canonical", googleCanonical: "https://x.com/c" })],
    });
    const out = JSON.parse((await tool("search_index_status")({ bucket: "other_canonical", limit: 50, offset: 0 })).content[0].text);
    expect(api.get.mock.calls[0][0]).toContain("bucket=other_canonical");
    expect(out.counts).toEqual({ indexed: 1, other_canonical: 1 });
    expect(out.quota.cap).toBe(1500);
    expect(out.rows[0].googleCanonical).toBeUndefined();
    expect(out.rows[1].googleCanonical).toBe("https://x.com/c");
    expect(out.rows[0].nextCheckAt).toBeUndefined();
  });

  it("list: not connected adds a note", async () => {
    api.get.mockResolvedValue({ summary: { connected: false, total: 0, counts: {}, quota: null }, rows: [] });
    const out = JSON.parse((await tool("search_index_status")({ limit: 50, offset: 0 })).content[0].text);
    expect(out.connected).toBe(false);
    expect(out.note).toContain("Search Console");
  });

  it("check: posts the url and returns the shaped row", async () => {
    api.post.mockResolvedValue({ row: row({ bucket: "crawled_not_indexed" }) });
    const out = JSON.parse((await tool("search_index_check")({ url: "https://x.com/a" })).content[0].text);
    expect(api.post).toHaveBeenCalledWith("/api/agent/v1/brands/brand1/search-performance/index-status/check", { url: "https://x.com/a" });
    expect(out.bucket).toBe("crawled_not_indexed");
  });

  it.each([[404, "not a live published page"], [409, "No active Google Search Console"]])("check: maps %i", async (status, text) => {
    api.post.mockRejectedValue(new ApiError(status, "x"));
    const res = await tool("search_index_check")({ url: "https://x.com/a" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain(text);
  });

  it("check: 429 reports resetsAt from the quota summary", async () => {
    api.post.mockRejectedValue(new ApiError(429, "daily_limit"));
    api.get.mockResolvedValue({ summary: { quota: { resetsAt: "2026-11-30T08:00:00Z" } }, rows: [] });
    const res = await tool("search_index_check")({ url: "https://x.com/a" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("2026-11-30T08:00:00Z");
  });
});
