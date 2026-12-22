import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), put: vi.fn() }));
vi.mock("../src/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/client.js")>()),
  api,
}));
vi.mock("../src/state.js", () => ({ requireBrandId: (id?: string) => id ?? "b1" }));

import { registerAgentUpdateTools } from "../src/tools/agent-updates.js";
import { annotationsFor } from "../src/toolAnnotations.js";

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
const tools = new Map<string, Handler>();
const descriptions = new Map<string, string>();
const captured = new Map<string, Record<string, unknown>>();
registerAgentUpdateTools({
  tool: (n: string, d: string, s: Record<string, unknown>, h: Handler) => {
    captured.set(n, s);
    tools.set(n, h);
    descriptions.set(n, d);
  },
} as unknown as McpServer);
const run = async (name: string, args: Record<string, unknown> = {}) =>
  JSON.parse((await tools.get(name)!(args)).content[0].text);

describe("agent update tools", () => {
  beforeEach(() => vi.clearAllMocks());

  it("registers list, get and reply only (no create or delete)", () => {
    expect([...tools.keys()].sort()).toEqual(["agent_update_get", "agent_update_reply", "agent_updates_list"]);
  });

  it("list: defaults to open and passes limit", async () => {
    api.get.mockResolvedValue({ updates: [{ id: "u1" }] });
    expect(await run("agent_updates_list", { status: "open" })).toEqual({ count: 1, updates: [{ id: "u1" }] });
    expect(api.get).toHaveBeenCalledWith("/api/agent/v1/brands/b1/agent-updates?status=open");
    await run("agent_updates_list", { status: "done", limit: 5, brandId: "b2" });
    expect(api.get).toHaveBeenCalledWith("/api/agent/v1/brands/b2/agent-updates?status=done&limit=5");
  });

  it("get: encodes the id", async () => {
    api.get.mockResolvedValue({ update: { id: "a b", body: "# x" } });
    expect(await run("agent_update_get", { id: "a b" })).toEqual({ update: { id: "a b", body: "# x" } });
    expect(api.get).toHaveBeenCalledWith("/api/agent/v1/agent-updates/a%20b");
  });

  it("reply: POSTs only the reply text and returns the decided state and reason", async () => {
    api.post.mockResolvedValue({ state: "partial", reason: "One item skipped.", reply: { id: "r1" }, update: { id: "u1" }, duplicate: false });
    const out = await run("agent_update_reply", { id: "u 1", reply: "Did two of three" });
    expect(api.post).toHaveBeenCalledWith("/api/agent/v1/agent-updates/u%201/replies", { reply: "Did two of three" });
    expect(out).toMatchObject({ stored: true, state: "partial", reason: "One item skipped." });
  });

  it("reply has no status input and rejects an empty reply over MCP", () => {
    const schema = captured.get("agent_update_reply")!;
    expect(Object.keys(schema)).toEqual(["id", "reply"]);
    expect(z.object(schema).safeParse({ id: "u1", reply: "" }).success).toBe(false);
    expect(z.object(schema).safeParse({ id: "u1", reply: "   " }).success).toBe(false);
    expect(z.object(schema).safeParse({ id: "u1", reply: "x".repeat(20001) }).success).toBe(false);
    expect(z.object(schema).safeParse({ id: "u1", reply: "ok" }).success).toBe(true);
  });

  it("descriptions teach the loop and the honesty and approval rules", () => {
    expect(descriptions.get("agent_updates_list")).toContain("agent_update_get");
    expect(descriptions.get("agent_update_get")).toContain("normal approvals");
    expect(descriptions.get("agent_update_reply")).toContain("decides the state; you don't choose it");
    expect(descriptions.get("agent_update_reply")).toContain("send a clearer reply");
    const reply = (captured.get("agent_update_reply")!.reply as z.ZodTypeAny).description;
    expect(reply).toContain("Truthfully");
    expect(reply).toContain("what you skipped or refused and why");
    expect(reply).toContain("Never claim unapplied work");
    expect(reply).toContain("No secrets");
  });

  it("annotations: list and get read-only, reply a non-destructive write", () => {
    expect(annotationsFor("agent_updates_list")).toMatchObject({ readOnlyHint: true });
    expect(annotationsFor("agent_update_get")).toMatchObject({ readOnlyHint: true });
    expect(annotationsFor("agent_update_reply")).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });
});
