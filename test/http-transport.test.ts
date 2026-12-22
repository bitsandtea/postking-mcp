// End-to-end checks of the hosted HTTP transport: body cap, session caps, redeploy 404.
process.env.POSTKING_MCP_TRANSPORT = "http";
process.env.POSTKING_INTERNAL_SECRET = "test-secret";
process.env.POSTKING_API_URL = "https://api.test.invalid";
process.env.POSTKING_RESOURCE_URI = "https://mcp.test.invalid/mcp";
process.env.POSTKING_MCP_MAX_BODY_BYTES = String(256 * 1024);

import { test, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";

// Introspection is the only outbound call the transport makes; answer it locally. Token "tok-<user>" -> that user.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.endsWith("/api/oauth/introspect")) {
    const { token } = JSON.parse(String(init?.body)) as { token: string };
    if (!token.startsWith("tok-")) return new Response(JSON.stringify({ active: false }), { status: 200 });
    return new Response(
      JSON.stringify({ active: true, sub: token.slice(4), scope: "read write", token_type: "api_key", exp: Math.floor(Date.now() / 1000) + 3600 }),
      { status: 200 }
    );
  }
  return realFetch(input as RequestInfo, init);
}) as typeof fetch;

const { runHttp } = await import("../src/transports/http.js");
const server = await runHttp({ port: 0 });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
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
const headersFor = (user: string, extra: Record<string, string> = {}) => ({
  authorization: `Bearer tok-${user}`,
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  ...extra,
});

async function initialize(user: string) {
  const res = await fetch(base, { method: "POST", headers: headersFor(user), body: initBody });
  await res.text();
  return { status: res.status, sessionId: res.headers.get("mcp-session-id") };
}

test("an oversized body gets 413 and creates no session", async () => {
  const res = await fetch(base, { method: "POST", headers: headersFor("big"), body: "x".repeat(300 * 1024) });
  assert.equal(res.status, 413);
  const again = await initialize("big");
  assert.equal(again.status, 200); // the server is still healthy and the user can still connect
});

test("a normal initialize works and a malformed body is a 400", async () => {
  const ok = await initialize("normal");
  assert.equal(ok.status, 200);
  assert.ok(ok.sessionId);
  const bad = await fetch(base, { method: "POST", headers: headersFor("normal2"), body: "{nope" });
  assert.equal(bad.status, 400);
});

test("a JSON-RPC batch over the cap is refused", async () => {
  const batch = JSON.stringify(Array.from({ length: 21 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "ping" })));
  const res = await fetch(base, { method: "POST", headers: headersFor("batch"), body: batch });
  assert.equal(res.status, 400);
});

test("per-user session cap refuses the 21st session, other users are unaffected, and old sessions keep working", async () => {
  const ids: string[] = [];
  for (let i = 0; i < 20; i++) {
    const r = await initialize("capped");
    assert.equal(r.status, 200, `session ${i}`);
    ids.push(r.sessionId as string);
  }
  const refused = await fetch(base, { method: "POST", headers: headersFor("capped"), body: initBody });
  assert.equal(refused.status, 429);
  assert.match(((await refused.json()) as { error: { message: string } }).error.message, /20 open sessions/);

  const other = await initialize("someone-else");
  assert.equal(other.status, 200);

  // The user's earlier sessions are still live (nothing was evicted to make room).
  const ping = await fetch(base, {
    method: "POST",
    headers: headersFor("capped", { "mcp-session-id": ids[0] }),
    body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
  });
  assert.equal(ping.status, 200);
  await ping.text();
});

test("an unknown session id is still a 404 (redeploy behaviour) and another user's id looks the same", async () => {
  const a = await initialize("owner");
  const stranger = await fetch(base, {
    method: "POST",
    headers: headersFor("stranger", { "mcp-session-id": a.sessionId as string }),
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
  });
  assert.equal(stranger.status, 404);
  const unknown = await fetch(base, {
    method: "POST",
    headers: headersFor("owner", { "mcp-session-id": "does-not-exist" }),
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
  });
  assert.equal(unknown.status, 404);
});

const rpc = (url: string, headers: Record<string, string>, method: string) =>
  fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 3, method }) });

test("/mcp/lite opens its own sessions, and a session id only works on the link that issued it", async () => {
  const liteRes = await fetch(`${base}/lite`, { method: "POST", headers: headersFor("lite"), body: initBody });
  assert.equal(liteRes.status, 200);
  assert.match(await liteRes.text(), /find_tools/);
  const liteId = liteRes.headers.get("mcp-session-id") as string;
  const fullId = (await initialize("lite")).sessionId as string;
  const session = (id: string) => headersFor("lite", { "mcp-session-id": id });

  const listed = await rpc(`${base}/lite`, session(liteId), "tools/list");
  assert.equal(listed.status, 200);
  assert.match(await listed.text(), /"name":"run_delete"/);

  for (const [url, id] of [[base, liteId], [`${base}/lite`, fullId]]) {
    const crossed = await rpc(url, session(id), "ping");
    assert.equal(crossed.status, 404);
    assert.match(await crossed.text(), /Session not found/);
  }
});

test("/mcp/lite answers pre-flight and has its own metadata path; other sub-paths stay 404", async () => {
  const origin = new URL(base).origin;
  assert.equal((await fetch(`${base}/lite`, { method: "OPTIONS" })).status, 204);

  const metadata = `${origin}/.well-known/oauth-protected-resource`;
  const own = await fetch(`${metadata}/mcp/lite`);
  assert.equal(own.status, 200);
  const document = (await own.json()) as { resource: string };
  assert.equal(document.resource, "https://mcp.test.invalid/mcp");
  assert.deepEqual(document, await (await fetch(metadata)).json());
  assert.equal((await fetch(`${metadata}/mcp/lite`, { method: "OPTIONS" })).status, 204);

  for (const url of [`${base}/other`, `${base}/lite/x`, `${metadata}/mcp/other`]) {
    assert.equal((await fetch(url, { method: "POST", headers: headersFor("lite"), body: initBody })).status, 404);
  }
});
