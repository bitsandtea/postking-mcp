import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), put: vi.fn() }));
vi.mock("../src/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/client.js")>()),
  api,
}));
vi.mock("../src/state.js", () => ({ requireBrandId: (id?: string) => id ?? "b1" }));

import { registerContentHandoffTools } from "../src/tools/content-handoff.js";
import { annotationsFor } from "../src/toolAnnotations.js";

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
const tools = new Map<string, Handler>();
const descriptions = new Map<string, string>();
const captured = new Map<string, Record<string, z.ZodTypeAny>>();
registerContentHandoffTools({
  tool: (n: string, d: string, s: Record<string, z.ZodTypeAny>, h: Handler) => {
    captured.set(n, s);
    tools.set(n, h);
    descriptions.set(n, d);
  },
} as unknown as McpServer);
const run = async (name: string, args: Record<string, unknown> = {}) =>
  JSON.parse((await tools.get(name)!(args)).content[0].text);
const accepts = (name: string, args: unknown) => z.object(captured.get(name)!).safeParse(args).success;
const item = { type: "blog_article", id: "a1", status: "done", contentHash: "h" };

describe("content handoff tools", () => {
  beforeEach(() => vi.clearAllMocks());

  it("registers list and mark", () => {
    expect([...tools.keys()].sort()).toEqual(["handoff_list", "handoff_mark"]);
  });

  it("list: sends no query by default, joins types and passes limit", async () => {
    api.get.mockResolvedValue({ agentManagedAt: null, items: [] });
    expect(await run("handoff_list")).toEqual({ agentManagedAt: null, items: [] });
    expect(api.get).toHaveBeenCalledWith("/api/agent/v1/brands/b1/content/handoff");
    await run("handoff_list", { types: ["blog_article", "side_page"], limit: 5, brandId: "b2" });
    expect(api.get).toHaveBeenCalledWith("/api/agent/v1/brands/b2/content/handoff?types=blog_article%2Cside_page&limit=5");
  });

  it("list: limit and types bounds", () => {
    expect(accepts("handoff_list", { limit: 0 })).toBe(false);
    expect(accepts("handoff_list", { limit: 101 })).toBe(false);
    expect(accepts("handoff_list", { types: ["category"] })).toBe(false);
    expect(accepts("handoff_list", { types: [] })).toBe(false);
    expect(accepts("handoff_list", { limit: 100 })).toBe(true);
  });

  it("mark: POSTs items and returns partial results unmodified", async () => {
    const result = {
      results: [
        { type: "blog_article", id: "a1", ok: true, status: "done", warning: "url_differs", expectedUrl: "https://example.com/a" },
        { type: "side_page", id: "s1", ok: false, error: "note_required", message: "Add a note." },
      ],
      marked: 1,
      failed: 1,
    };
    api.post.mockResolvedValue(result);
    const items = [item, { type: "side_page", id: "s1", status: "failed" }];
    expect(await run("handoff_mark", { items })).toEqual(result);
    expect(api.post).toHaveBeenCalledWith("/api/agent/v1/brands/b1/content/handoff/mark", { items });
  });

  it("mark: item count, statuses and field limits", () => {
    const ok = (items: unknown[]) => accepts("handoff_mark", { items });
    expect(ok([])).toBe(false);
    expect(ok(Array(101).fill(item))).toBe(false);
    expect(ok(Array(100).fill(item))).toBe(true);
    expect(ok([{ ...item, status: "reopen" }])).toBe(false);
    expect(ok([{ ...item, type: "category" }])).toBe(false);
    expect(ok([{ ...item, liveUrl: "ftp://example.com/a" }])).toBe(false);
    expect(ok([{ ...item, note: "x".repeat(2001) }])).toBe(false);
    expect(ok([{ ...item, liveUrl: "https://example.com/a" }])).toBe(true);
    // Missing contentHash or note is reported per item by the API, not by failing the batch here.
    expect(ok([{ type: "side_page", id: "s1", status: "done" }])).toBe(true);
  });

  it("descriptions teach the loop, the approval and the honesty rules", () => {
    expect(descriptions.get("handoff_list")).toContain("publish on their site -> handoff_mark");
    expect(descriptions.get("handoff_list")).toContain("Ask the user before deleting");
    expect(descriptions.get("handoff_mark")).toContain("only what is really live");
  });

  it("annotations: list read-only, mark a plain write", () => {
    expect(annotationsFor("handoff_list")).toMatchObject({ readOnlyHint: true });
    expect(annotationsFor("handoff_mark")).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });
});
