import { beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const post = vi.hoisted(() => vi.fn());
vi.mock("../src/client.js", async () => {
  const actual = await vi.importActual<typeof import("../src/client.js")>("../src/client.js");
  return { ...actual, api: { post, get: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() } };
});

import { registerLpTools } from "../src/tools/lp.js";

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;

function tool(name: string) {
  const tools = new Map<string, { description: string; handler: Handler }>();
  const server = {
    tool: (n: string, description: string, _shape: unknown, handler: Handler) => {
      tools.set(n, { description, handler });
    },
  } as unknown as McpServer;
  registerLpTools(server);
  return tools.get(name)!;
}

describe("landing page tool descriptions", () => {
  beforeEach(() => post.mockReset());

  it("documents the title.prefix example and the poll URL", () => {
    expect(tool("set_landing_page_section").description).toContain("field='title.prefix'");
    expect(tool("regenerate_landing_page").description).toContain("pollUrl");
  });
});
