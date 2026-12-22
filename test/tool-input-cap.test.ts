// One tool call's arguments are capped by element count.
process.env.POSTKING_MCP_TRANSPORT = "stdio";
process.env.POSTKING_API_TOKEN = "test-token";
process.env.POSTKING_API_URL = "https://api.test.invalid";

import { test } from "node:test";
import assert from "node:assert/strict";

const sent: number[] = [];
globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
  sent.push((JSON.parse(String(init?.body)) as { keywordIds: string[] }).keywordIds.length);
  return new Response(JSON.stringify({ deleted: true }), { headers: { "content-type": "application/json" } });
}) as typeof fetch;

const { createServer, MAX_TOOL_INPUT_ELEMENTS } = await import("../src/server.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

async function bulkDelete(ids: number) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  const server = createServer();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try {
    const result = await client.callTool({
      name: "seo_bulk_delete_keywords",
      arguments: { keywordIds: Array.from({ length: ids }, (_, i) => `kw_${i}`), confirm: true, brandId: "b1" },
    });
    return JSON.stringify(result);
  } finally {
    await client.close();
    await server.close();
  }
}

// The three argument fields count too.
const largest = MAX_TOOL_INPUT_ELEMENTS - 3;

test("a bulk keyword call right at the cap is accepted", async () => {
  assert.doesNotMatch(await bulkDelete(largest), /maximum of|"isError":true/);
  assert.deepEqual(sent, [largest]);
});

test("one element over the cap is refused before anything is sent", async () => {
  sent.length = 0;
  assert.match(await bulkDelete(largest + 1), /more than the maximum of 20000 elements/);
  assert.deepEqual(sent, []);
});
