import { beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), put: vi.fn() }));
vi.mock("../src/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/client.js")>()),
  api,
}));

import { registerLpTools } from "../src/tools/lp.js";
import { annotationsFor } from "../src/toolAnnotations.js";

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;

function tool(name: string): Handler {
  const tools = new Map<string, Handler>();
  registerLpTools({
    tool: (n: string, _d: string, _s: unknown, h: Handler) => {
      tools.set(n, h);
    },
  } as unknown as McpServer);
  return tools.get(name)!;
}

const PATH = "/api/agent/v1/landing-pages/my-lp/related-pages";

describe("related pages tools", () => {
  beforeEach(() => {
    Object.values(api).forEach((m) => m.mockReset());
  });

  it("get reads the settings", async () => {
    api.get.mockResolvedValue({ slug: "my-lp", settings: { excludeFolders: ["subreddits"] } });
    const res = await tool("get_related_pages_settings")({ slug: "my-lp" });
    expect(api.get).toHaveBeenCalledWith(PATH);
    expect(JSON.parse(res.content[0].text).settings.excludeFolders).toEqual(["subreddits"]);
  });

  it("set sends the partial update", async () => {
    api.put.mockResolvedValue({ slug: "my-lp" });
    await tool("set_related_pages_settings")({ slug: "my-lp", exclude: { folders: ["subreddits"] } });
    expect(api.put).toHaveBeenCalledWith(PATH, { exclude: { folders: ["subreddits"] }, include: undefined, reset: undefined });
  });

  it("set refuses an empty change", async () => {
    await expect(tool("set_related_pages_settings")({ slug: "my-lp" })).rejects.toThrow("exclude, include or reset");
    expect(api.put).not.toHaveBeenCalled();
  });

  it("annotates read and write", () => {
    expect(annotationsFor("get_related_pages_settings").readOnlyHint).toBe(true);
    expect(annotationsFor("set_related_pages_settings").destructiveHint).toBe(true);
  });
});
