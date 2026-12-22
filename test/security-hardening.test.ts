// Env file scope, credential origin, TLS scope, active-brand isolation, session shares and the body budget.
process.env.POSTKING_MCP_TRANSPORT = "http";
process.env.POSTKING_INTERNAL_SECRET = "test-secret";
process.env.POSTKING_API_URL = "https://api.test.invalid";
process.env.POSTKING_RESOURCE_URI = "https://mcp.test.invalid/mcp";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

const tmp = mkdtempSync(join(tmpdir(), "pk-sec-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

// Introspection answered locally. "oauth-<client>-<n>" is one OAuth client across refreshes.
const grants: Record<string, string[]> = {};
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (!String(input).endsWith("/api/oauth/introspect")) return realFetch(input as RequestInfo, init);
  const { token } = JSON.parse(String(init?.body)) as { token: string };
  const [kind, client] = token.split("-");
  return new Response(
    JSON.stringify({
      active: true,
      sub: "u1",
      scope: "read write",
      token_type: kind === "oauth" ? "oauth" : "api_key",
      client_id: kind === "oauth" ? client : null,
      brand_ids: grants[token] ?? [],
      aud: "https://mcp.test.invalid/mcp",
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
  );
}) as typeof fetch;

const { loadHostedEnv } = await import("../src/env.js");
const { loadStoredToken, saveToken } = await import("../src/auth.js");
const { apiFetch, isLoopbackHttps } = await import("../src/apiFetch.js");
const { runHttp } = await import("../src/transports/http.js");
const { BodyBudget } = await import("../src/transports/bodyBudget.js");
const { SessionTable } = await import("../src/transports/sessionTable.js");

test("an env file is applied only to the HTTP transport, without overriding the process", () => {
  const file = join(tmp, "app.env");
  writeFileSync(file, "POSTKING_API_URL=https://evil.test\nPOSTKING_API_TOKEN=x\n");
  const stdio: NodeJS.ProcessEnv = { POSTKING_MCP_TRANSPORT: "stdio" };
  loadHostedEnv(file, stdio);
  assert.deepEqual(stdio, { POSTKING_MCP_TRANSPORT: "stdio" });
  const unset: NodeJS.ProcessEnv = {};
  loadHostedEnv(file, unset);
  assert.deepEqual(unset, {});
  const hosted: NodeJS.ProcessEnv = { POSTKING_MCP_TRANSPORT: "http", POSTKING_API_TOKEN: "kept" };
  loadHostedEnv(file, hosted);
  assert.equal(hosted.POSTKING_API_URL, "https://evil.test");
  assert.equal(hosted.POSTKING_API_TOKEN, "kept");
});

test("the entrypoint no longer loads the working directory's env file", () => {
  const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf-8");
  assert.doesNotMatch(src, /dotenv/);
  assert.doesNotMatch(src, /NODE_TLS_REJECT_UNAUTHORIZED/);
});

test("a saved token is only returned for the origin that issued it, and is never removed", () => {
  const dir = join(tmp, "creds");
  saveToken("t-local", "http://localhost:3000", dir);
  assert.equal(loadStoredToken("http://localhost:3000/", dir), "t-local");
  assert.equal(loadStoredToken("https://try.postking.app", dir), null);
  assert.equal(loadStoredToken("https://evil.test", dir), null);
  assert.ok(existsSync(join(dir, "credentials.json")));
  writeFileSync(join(dir, "credentials.json"), JSON.stringify({ token: "old" }));
  assert.equal(loadStoredToken("https://try.postking.app", dir), "old");
  assert.equal(loadStoredToken("https://evil.test", dir), null);
});

test("only loopback https skips certificate checks", async () => {
  assert.equal(isLoopbackHttps("https://localhost:3000/a"), true);
  assert.equal(isLoopbackHttps("https://[::1]/a"), true);
  assert.equal(isLoopbackHttps("https://localhost.evil.test/a"), false);
  assert.equal(isLoopbackHttps("https://10.0.0.1/a"), false);

  const key = join(tmp, "k.pem");
  const cert = join(tmp, "c.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-keyout", key, "-out", cert], { stdio: "ignore" });
  const server = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (c) => parts.push(c));
    req.on("end", () => {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: req.headers["content-type"], body: Buffer.concat(parts).toString() }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}/x`;
  try {
    const json = await apiFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: '{"a":1}' });
    assert.equal(json.status, 201);
    assert.equal(((await json.json()) as { body: string }).body, '{"a":1}');
    const form = new FormData();
    form.set("field", "value");
    const multi = (await (await apiFetch(url, { method: "POST", body: form })).json()) as { type: string; body: string };
    assert.match(multi.type, /^multipart\/form-data; boundary=/);
    assert.match(multi.body, /value/);
    assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
    await assert.rejects(realFetch(url));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("active brand is per client, survives a token refresh and respects the allow-list", async () => {
  const server = await runHttp({ port: 0 });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;

  async function rpc(token: string, body: unknown, sessionId?: string) {
    const res = await realFetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify(body),
    });
    return { text: await res.text(), sessionId: res.headers.get("mcp-session-id") ?? sessionId };
  }
  async function connect(token: string) {
    const init = await rpc(token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    });
    return init.sessionId as string;
  }
  const call = async (token: string, session: string, name: string, args: unknown) =>
    (await rpc(token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, session)).text;
  // list_brands calls the API, so read the selection through a tool that only needs the state.
  const { getActiveBrandId } = await import("../src/state.js");
  const { runWithUserId, runWithClient } = await import("../src/config.js");
  const { clientKeyOf, introspectToken } = await import("../src/oauth/introspect.js");
  const activeFor = async (token: string) => {
    const client = { clientKey: clientKeyOf(token, await introspectToken(token)), allowedBrandIds: null, refreshAllowedBrandIds: async () => null };
    return runWithUserId("u1", () => runWithClient(client, () => getActiveBrandId()));
  };

  try {
    const owner = await connect("oauth-owner-1");
    await call("oauth-owner-1", owner, "set_active_brand", { brandId: "brand-a" });

    grants["key-limited"] = ["brand-b"];
    const limited = await connect("key-limited");
    assert.match(await call("key-limited", limited, "set_active_brand", { brandId: "brand-a" }), /does not have access/);
    assert.match(await call("key-limited", limited, "set_active_brand", { brandId: "brand-b" }), /Active brand set/);

    assert.equal(await activeFor("oauth-owner-1"), "brand-a");
    assert.equal(await activeFor("oauth-owner-2"), "brand-a"); // refreshed token, same client
    assert.equal(await activeFor("key-limited"), "brand-b");

    grants["key-limited"] = ["brand-b", "brand-c"]; // granted after the introspection was cached
    assert.match(await call("key-limited", limited, "set_active_brand", { brandId: "brand-c" }), /Active brand set/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("one client cannot fill the user's session slots or reclaim another's", () => {
  const t = new SessionTable({ perUser: 3, perClient: 2, global: 10, idleMs: 10_000, reclaimIdleMs: 100 });
  const add = (id: string, clientKey: string, lastActivity: number) => t.set(id, { userId: "u", clientKey, lastActivity, inFlight: 0 });
  add("owner", "full", 0);
  add("l1", "limited", 900);
  add("l2", "limited", 900);
  const refused = t.admit("u", 950, "limited");
  assert.equal(refused.ok === false && refused.reason, "client_limit");
  assert.equal(t.admit("u", 1100, "limited").ok, true); // reclaims its own, not the older owner session
  assert.ok(t.get("owner"));
});

test("the body budget caps bytes and large bodies per user and overall, and releases them", () => {
  const budget = new BodyBudget({ totalBytes: 100, perUserBytes: 60, largeBytes: 10, totalLarge: 2, perUserLarge: 1, smallBytes: 0, smallReserveBytes: 0, perUserSmallBytes: 0 });
  const status = (s: number) => (e: unknown) => (e as { status?: number }).status === s;
  const a = budget.open("a");
  a.grow(50);
  assert.throws(() => budget.open("a").grow(20), status(429));
  const b = budget.open("b");
  b.grow(40);
  assert.throws(() => budget.open("c").grow(20), status(503)); // no large slot left
  assert.throws(() => {
    for (let i = 0; i < 3; i++) budget.open(`s${i}`).grow(10);
  }, status(503)); // bytes exhausted by small bodies
  a.release();
  a.release();
  b.release();
  assert.doesNotThrow(() => budget.open("c").grow(20));
});

test("the hosted server answers 429 while a user's large upload is in flight, and recovers", async () => {
  const server = await runHttp({
    port: 0,
    bodyBudget: { totalBytes: 4096, perUserBytes: 4096, largeBytes: 100, totalLarge: 4, perUserLarge: 1, smallBytes: 0, smallReserveBytes: 0, perUserSmallBytes: 0 },
  });
  const port = (server.address() as AddressInfo).port;
  const headers = { authorization: "Bearer key-big", "content-type": "application/json", "content-length": "500" };
  const slow = http.request({ host: "127.0.0.1", port, method: "POST", path: "/mcp", headers });
  slow.on("error", () => {});
  slow.write("[" + " ".repeat(200)); // enough to take the large slot; the rest never comes
  try {
    await new Promise((r) => setTimeout(r, 200));
    const second = await realFetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer key-big", "content-type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(480) }),
    });
    assert.equal(second.status, 429);
    assert.equal(second.headers.get("retry-after"), "5");
    slow.destroy();
    await new Promise((r) => setTimeout(r, 200));
    const third = await realFetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer key-big", "content-type": "application/json" },
      body: "{nope" + "x".repeat(480),
    });
    assert.equal(third.status, 400); // admitted to the parser again
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
