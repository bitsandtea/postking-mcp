import { beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "../src/server.js";
import { annotationsFor } from "../src/toolAnnotations.js";

async function list(chatgpt: boolean) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([client.connect(clientSide), createServer(undefined, { chatgpt }).connect(serverSide)]);
  const { tools } = await client.listTools();
  const instructions = client.getInstructions() ?? "";
  await client.close();
  return { tools: new Map<string, Tool>(tools.map((t) => [t.name, t])), instructions };
}

let full: Awaited<ReturnType<typeof list>>;
let gpt: Awaited<ReturnType<typeof list>>;
beforeAll(async () => {
  full = await list(false);
  gpt = await list(true);
});

describe("website check and hand-written articles", () => {
  it.each([
    ["create_blog_article", false, false],
    ["site_check_start", false, true],
    ["site_check_status", true, false],
  ])("%s is served on /mcp and /chatgpt", (name, readOnlyHint, openWorldHint) => {
    for (const served of [full, gpt]) {
      expect(served.tools.get(name)?.annotations).toMatchObject({
        readOnlyHint,
        destructiveHint: false,
        openWorldHint,
      });
    }
    expect(gpt.instructions).toContain(name);
  });
});

describe("destructive hints", () => {
  it("marks tools that overwrite or remove content", () => {
    for (const name of [
      "update_post", "set_post_cards", "refresh_blog_article", "enrich_blog_article", "seo_merge_clusters",
      "update_blog_article", "reddit_edit_draft", "storyline_set_brief", "knowledge_update",
    ]) {
      expect(annotationsFor(name), name).toMatchObject({ destructiveHint: true, readOnlyHint: false });
    }
  });

  it("does not mark a restore that loses nothing", () => {
    expect(annotationsFor("storyline_restore")).toMatchObject({ destructiveHint: false, readOnlyHint: false });
  });
});
