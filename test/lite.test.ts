// The lite link (/mcp/lite): what it lists, find_tools, and the run_* helpers.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { CATEGORIES, CATEGORY_NAMES, LITE_EVERYDAY, categoryOf } from "../src/categories.js";
import { annotationsFor } from "../src/toolAnnotations.js";

/** Every outbound request lands here; nothing reaches the network. */
const fetchStub = vi.fn<typeof fetch>();
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Only ever lower this number. */
const MAX_LITE_LIST_CHARS = 26_000;

const LITE_NAMES = [
  ...CATEGORIES.core.tools,
  ...LITE_EVERYDAY,
  "find_tools",
  "run_read",
  "run_write",
  "run_delete",
];

let full: McpClient;
let lite: McpClient;
let fullTools: Tool[];

beforeAll(async () => {
  vi.stubEnv("POSTKING_MCP_TRANSPORT", "stdio");
  vi.stubEnv("POSTKING_API_TOKEN", "test-token");
  vi.stubEnv("POSTKING_API_URL", "https://api.test.invalid");
  vi.stubGlobal("fetch", fetchStub);
  const { createServer } = await import("../src/server.js");
  const connect = async (options: { lite?: boolean }) => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([client.connect(clientSide), createServer(undefined, options).connect(serverSide)]);
    return client;
  };
  full = await connect({});
  lite = await connect({ lite: true });
  fullTools = (await full.listTools()).tools;
});

beforeEach(() => {
  fetchStub.mockReset();
  fetchStub.mockImplementation(async () => json({ success: true }));
});

afterAll(async () => {
  await full.close();
  await lite.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function call(client: McpClient, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as { text: string }[]).map((c) => c.text).join("\n");
  return { isError: result.isError === true, text };
}

const find = async (args: Record<string, unknown>) => JSON.parse((await call(lite, "find_tools", args)).text);

describe("categories", () => {
  it("puts every served tool in exactly one category, with no unknown names", () => {
    const mapped = CATEGORY_NAMES.flatMap((c) => [...CATEGORIES[c].tools] as string[]);
    expect(mapped.length).toBe(new Set(mapped).size);
    expect([...mapped].sort()).toEqual(fullTools.map((t) => t.name).sort());
  });

  it("matches the kind each tool is served with", () => {
    const differing = fullTools.filter((t) => {
      const expected = annotationsFor(t.name);
      return (
        t.annotations?.readOnlyHint !== expected.readOnlyHint ||
        t.annotations?.destructiveHint !== expected.destructiveHint
      );
    });
    expect(differing.map((t) => t.name)).toEqual([]);
  });
});

describe("the lite list", () => {
  it("lists exactly the core, everyday and helper tools", async () => {
    const { tools } = await lite.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...LITE_NAMES].sort());
    expect(tools).toHaveLength(30);
    expect(JSON.stringify(tools).length).toBeLessThanOrEqual(MAX_LITE_LIST_CHARS);
  });

  it("serves the listed tools exactly as the full link does", async () => {
    const { tools } = await lite.listTools();
    const shared = tools.filter((t) => fullTools.some((f) => f.name === t.name));
    expect(shared).toHaveLength(26);
    for (const tool of shared) expect(tool).toEqual(fullTools.find((f) => f.name === tool.name));
  });

  it("annotates the helpers", async () => {
    const { tools } = await lite.listTools();
    const hints = (name: string) => {
      const a = tools.find((t) => t.name === name)?.annotations;
      return [a?.readOnlyHint, a?.destructiveHint];
    };
    expect(hints("find_tools")).toEqual([true, false]);
    expect(hints("run_read")).toEqual([true, false]);
    expect(hints("run_write")).toEqual([false, false]);
    expect(hints("run_delete")).toEqual([false, true]);
  });

  it("adds the lite note to instructions no client will cut, and leaves the full ones alone", () => {
    const instructions = lite.getInstructions() ?? "";
    expect(instructions.startsWith(full.getInstructions() ?? "-")).toBe(true);
    expect(instructions).toContain("find_tools");
    expect(full.getInstructions()).not.toContain("find_tools");
    expect(instructions.length).toBeLessThanOrEqual(4_096);
  });

  it("does not put the helpers on the full link", async () => {
    expect(fullTools.filter((t) => t.name === "find_tools" || t.name.startsWith("run_r"))).toEqual([]);
    expect((await call(full, "run_read", { tool: "list_brands" })).text).toMatch(/run_read not found/);
  });
});

describe("overlong search text", () => {
  it.each(["a".repeat(400_000), " 'x".repeat(130_000)])("is refused at once", async (long) => {
    const started = performance.now();
    const found = await call(lite, "find_tools", { query: long });
    const ran = await call(lite, "run_read", { tool: long });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(found).toMatchObject({ isError: true, text: expect.stringContaining("limited to 1000 characters") });
    expect(ran.isError).toBe(true);
    expect(ran.text.length).toBeLessThan(500);
  });

  it("still takes a long sentence", async () => {
    const { matches } = await find({ query: `schedule a post ${"for the coming week ".repeat(20)}` });
    expect(matches.length).toBeGreaterThan(0);
  });
});

describe("run helpers", () => {
  const runnerFor = (name: string) => {
    const a = annotationsFor(name);
    return a.readOnlyHint ? "run_read" : a.destructiveHint ? "run_delete" : "run_write";
  };

  it("refuse every tool of another kind without running it", async () => {
    const wrong: string[] = [];
    for (const { name } of fullTools) {
      const right = runnerFor(name);
      for (const helper of ["run_read", "run_write", "run_delete"].filter((h) => h !== right)) {
        const res = await call(lite, helper, { tool: name, args: {} });
        if (!res.isError || !res.text.startsWith("Not run.") || !res.text.includes(`use ${right}.`)) {
          wrong.push(`${helper} ${name}: ${res.text.slice(0, 80)}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("give the same validation error as calling the tool directly", async () => {
    for (const name of ["get_post", "publish_blog_article", "delete_post"]) {
      const direct = await call(full, name, {});
      const viaHelper = await call(lite, runnerFor(name), { tool: name });
      expect(direct.isError).toBe(true);
      expect(direct.text).toContain("Input validation error");
      expect(viaHelper).toEqual(direct);
    }
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("run the tool with the same request and result as a direct call", async () => {
    const args = { postId: "p1", content: "new text", brandId: "b1" };
    const direct = await call(full, "update_post", args);
    const directRequest = fetchStub.mock.calls.map(([url, init]) => [String(url), init?.method, init?.body]);
    fetchStub.mockClear();
    const viaHelper = await call(lite, "run_delete", { tool: "update_post", args });
    expect(viaHelper).toEqual(direct);
    expect(directRequest).toHaveLength(1);
    expect(fetchStub.mock.calls.map(([url, init]) => [String(url), init?.method, init?.body])).toEqual(directRequest);
  });

  it("keep the email confirmation on deletes", async () => {
    fetchStub.mockImplementation(async () =>
      json({ status: "pending_email_confirmation", pendingActionId: "pa_1", expiresAt: "x", message: "m" }, 202)
    );
    const res = await call(lite, "run_delete", { tool: "delete_domain", args: { domainId: "d1", brandId: "b1" } });
    expect(res.isError).toBe(false);
    expect(res.text).toContain("nothing was deleted yet");
  });

  it("accept args sent as a JSON string", async () => {
    const res = await call(lite, "run_delete", {
      tool: "update_post",
      args: JSON.stringify({ postId: "p1", content: "new text", brandId: "b1" }),
    });
    expect(res.isError).toBe(false);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("hold the input cap for stringified args", async () => {
    const { MAX_TOOL_INPUT_ELEMENTS } = await import("../src/server.js");
    const keywordIds = Array.from({ length: MAX_TOOL_INPUT_ELEMENTS }, (_, i) => `kw_${i}`);
    const res = await call(lite, "run_delete", {
      tool: "seo_bulk_delete_keywords",
      args: JSON.stringify({ keywordIds, confirm: true, brandId: "b1" }),
    });
    expect(res.text).toMatch(/more than the maximum of 20000 elements/);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it.each(["not json", "[1]", '"text"', "null", [1], 5, null])("reject args %j", async (args) => {
    const res = await call(lite, "run_read", { tool: "list_brands", args });
    expect(res).toEqual({ isError: true, text: "`args` must be an object holding the tool's parameters." });
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("say where misplaced parameters belong", async () => {
    const res = await call(lite, "run_write", { tool: "update_post", postId: "p1" });
    expect(res.text).toContain("inside `args`");
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("suggest close names for an unknown tool", async () => {
    const res = await call(lite, "run_write", { tool: "publish_article_blog" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('Unknown tool "publish_article_blog"');
    expect(res.text).toContain("publish_blog_article");
    expect(res.text).toContain("find_tools");
    expect((await call(lite, "run_read", {})).text).toContain("needs `tool`");
  });

  it("cannot run a helper", async () => {
    for (const tool of ["run_read", "run_write", "run_delete", "find_tools"]) {
      const res = await call(lite, "run_write", { tool });
      expect(res.isError).toBe(true);
      expect(res.text).toContain("can't run another helper");
    }
  });
});

describe("find_tools", () => {
  it("returns full definitions for the best matches and names for the rest", async () => {
    const { matches, more } = await find({ query: "publish a blog article" });
    expect(matches).toHaveLength(5);
    expect(more.length).toBeGreaterThan(0);
    expect(more.length).toBeLessThanOrEqual(10);
    const hit = matches.find((m: { name: string }) => m.name === "publish_blog_article");
    const served = fullTools.find((t) => t.name === "publish_blog_article")!;
    expect(hit).toEqual({
      name: "publish_blog_article",
      category: "blog",
      run: "run_write",
      description: served.description,
      inputSchema: served.inputSchema,
    });
  });

  it("puts an exact name first and says how to run it", async () => {
    const first = async (query: string) => (await find({ query })).matches[0];
    expect(await first("get_post")).toMatchObject({ name: "get_post", run: "run_read" });
    expect(await first("delete_post")).toMatchObject({ name: "delete_post", run: "run_delete" });
    expect(await first("list_posts")).toMatchObject({ name: "list_posts", run: "call directly" });
  });

  it("finds tools from a plain request", async () => {
    const { matches } = await find({ query: "remove the picture from my post" });
    expect(matches.map((m: { name: string }) => m.name)).toContain("clear_post_visual");
  });

  it("limits a query to the category given", async () => {
    const { matches, more = [] } = await find({ query: "delete", category: "reddit" });
    const names = [...matches.map((m: { name: string }) => m.name), ...more];
    expect(names.length).toBeGreaterThan(0);
    expect(names.map((n: string) => categoryOf(n))).toEqual(names.map(() => "reddit"));
  });

  it("lists a category's tools with the helper and first sentence", async () => {
    const { tools } = await find({ category: "domains" });
    expect(tools.map((t: { name: string }) => t.name)).toEqual([...CATEGORIES.domains.tools]);
    for (const tool of tools) {
      expect(tool.run).toMatch(/^run_(read|write|delete)$/);
      const description = fullTools.find((t) => t.name === tool.name)!.description!;
      expect(description.startsWith(tool.summary)).toBe(true);
    }
  });

  it("lists the categories when given nothing", async () => {
    const { categories } = await find({});
    expect(categories.map((c: { category: string }) => c.category)).toEqual(CATEGORY_NAMES);
    expect(categories.reduce((n: number, c: { tools: number }) => n + c.tools, 0)).toBe(fullTools.length);
    for (const c of categories) expect(c.covers).toBeTruthy();
  });

  it("says so when nothing matches", async () => {
    const res = await find({ query: "zzqx" });
    expect(res.matches).toEqual([]);
    expect(res.note).toContain("Nothing matched");
    expect(res.categories).toHaveLength(CATEGORY_NAMES.length);
  });

  it("rejects an unknown category and makes no request", async () => {
    expect((await call(lite, "find_tools", { category: "nope" })).isError).toBe(true);
    expect((await call(lite, "find_tools", { query: 3 })).isError).toBe(true);
    expect(fetchStub).not.toHaveBeenCalled();
  });
});
