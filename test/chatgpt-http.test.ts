// The /chatgpt path on the hosted transport: metadata, challenge, audience per path.
process.env.POSTKING_MCP_TRANSPORT = "http";
process.env.POSTKING_INTERNAL_SECRET = "test-secret";
process.env.POSTKING_API_URL = "https://api.test.invalid";
process.env.POSTKING_RESOURCE_URI = "https://mcp.test.invalid/mcp";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";

// Token "tok-<path>" is an OAuth token issued for https://mcp.test.invalid/<path>.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (String(input).endsWith("/api/oauth/introspect")) {
    const { token } = JSON.parse(String(init?.body)) as { token: string };
    return new Response(
      JSON.stringify({
        active: true,
        sub: "u1",
        scope: "write",
        token_type: "oauth",
        client_id: "c1",
        aud: `https://mcp.test.invalid/${token.slice(4)}`,
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
      { status: 200 }
    );
  }
  return realFetch(input as RequestInfo, init);
}) as typeof fetch;

const { runHttp } = await import("../src/transports/http.js");
const server = await runHttp({ port: 0 });
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => {
  server.closeAllConnections();
  server.close();
});

const initBody = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } },
});

async function post(path: string, token?: string) {
  const res = await fetch(origin + path, {
    method: "POST",
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: initBody,
  });
  await res.text();
  return res;
}

test("metadata and the 401 challenge name the /chatgpt resource", async () => {
  const meta = (await (await fetch(`${origin}/.well-known/oauth-protected-resource/chatgpt`)).json()) as { resource: string };
  assert.equal(meta.resource, "https://mcp.test.invalid/chatgpt");
  const res = await post("/chatgpt");
  assert.equal(res.status, 401);
  assert.match(res.headers.get("www-authenticate") ?? "", /oauth-protected-resource\/chatgpt"/);
  const full = await post("/mcp");
  assert.match(full.headers.get("www-authenticate") ?? "", /oauth-protected-resource"/);
});

test("a token only works on the path it was issued for, cached or not", async () => {
  for (let i = 0; i < 2; i++) {
    assert.equal((await post("/chatgpt", "tok-chatgpt")).status, 200);
    assert.equal((await post("/mcp", "tok-chatgpt")).status, 401);
    assert.equal((await post("/mcp", "tok-mcp")).status, 200);
    assert.equal((await post("/chatgpt", "tok-mcp")).status, 401);
  }
});
