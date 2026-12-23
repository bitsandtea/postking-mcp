// How much of PostKing's answers the hosted server holds, for whom, and for how long. Everything stays on 127.0.0.1.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import http from "node:http";

process.env.POSTKING_MCP_TRANSPORT = "http";
process.env.POSTKING_INTERNAL_SECRET = "test-secret";
process.env.POSTKING_API_URL = "https://api.test.invalid";
process.env.POSTKING_RESOURCE_URI = "https://mcp.test.invalid/mcp";

const KB = 1024;
const realFetch = globalThis.fetch;
let answerBytes = 100 * KB;
/** While set, API answers wait for it. */
let gate: Promise<void> | null = null;
let apiCalls = 0;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.endsWith("/api/oauth/introspect")) {
    const { token } = JSON.parse(String(init?.body)) as { token: string };
    const exp = Math.floor(Date.now() / 1000) + 86_400;
    return new Response(JSON.stringify({ active: true, sub: token.slice(4), scope: "read write", token_type: "api_key", exp }), { status: 200 });
  }
  if (url.startsWith("https://api.test.invalid/")) {
    apiCalls++;
    await gate;
    return new Response(JSON.stringify({ brands: [{ id: "b1", name: "x".repeat(answerBytes) }] }), { status: 200 });
  }
  return realFetch(input, init);
}) as typeof fetch;

let server: http.Server;
let base: string;

beforeAll(async () => {
  const { runHttp } = await import("../src/transports/http.js");
  server = await runHttp({
    port: 0,
    drainMs: 2000,
    answerBudget: {
      totalBytes: 64 * KB * KB,
      perUserBytes: 9 * KB * KB,
      largeBytes: 60 * KB * KB,
      totalLarge: 20,
      perUserLarge: 20,
      smallBytes: 10 * KB,
      smallReserveBytes: 100 * KB,
      perUserSmallBytes: 50 * KB,
    },
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});
afterEach(() => {
  answerBytes = 100 * KB;
  gate = null;
  apiCalls = 0;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  globalThis.fetch = realFetch;
});

const headers = (token: string, session?: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  ...(session ? { "mcp-session-id": session } : {}),
});
async function open(token: string): Promise<string> {
  const res = await fetch(base, {
    method: "POST",
    headers: headers(token),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
  });
  await res.text();
  return res.headers.get("mcp-session-id") as string;
}
let nextId = 2;
const listBrands = () => JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name: "list_brands", arguments: { detail: "full" } } });
const call = (token: string, session: string) => fetch(base, { method: "POST", headers: headers(token, session), body: listBrands() });

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("condition never became true");
}

describe("readJson", () => {
  it("stops at the limit and returns answers under it", async () => {
    const { readJson } = await import("../src/client.js");
    await expect(readJson(new Response(JSON.stringify("x".repeat(100))), 10)).rejects.toThrow(/too large/);
    expect(await readJson(new Response('"\u00e9"'))).toBe("\u00e9");
  });
});

describe("answers held for one user", () => {
  it("are given back once the client has read them", async () => {
    answerBytes = 5 * KB * KB;
    const session = await open("tok-reader");
    for (let i = 0; i < 3; i++) expect(await (await call("tok-reader", session)).text()).toContain("xxxx");
  });

  it("count while a client does not read, and that client is cut off after the deadline", async () => {
    answerBytes = 6 * KB * KB;
    const [slow, other] = [await open("tok-slow"), await open("tok-other")];
    let closed = false;
    const req = http.request(base, { method: "POST", headers: headers("tok-slow", slow) }, (res) => {
      res.pause();
      res.on("error", () => {});
      res.on("close", () => (closed = true));
    });
    req.on("error", () => (closed = true));
    req.on("socket", (socket) => socket.on("close", () => (closed = true)));
    req.end(listBrands());
    await until(() => apiCalls === 1);
    await new Promise((r) => setTimeout(r, 100));

    expect(await (await call("tok-slow", slow)).text()).toMatch(/Too many requests at once/);
    expect(await (await call("tok-other", other)).text()).toContain("xxxx");

    await new Promise((r) => setTimeout(r, 2300));
    expect(await (await call("tok-slow", slow)).text()).toContain("xxxx");
    req.destroy();
    await until(() => closed);
  });
});

describe("requests one user runs at once", () => {
  it("are limited, without touching another user", async () => {
    const { MAX_RUNNING_PER_USER } = await import("../src/transports/http.js");
    const [many, other] = [await open("tok-many"), await open("tok-calm")];
    let release = () => {};
    gate = new Promise((r) => (release = r));
    answerBytes = 10;
    const held = Array.from({ length: MAX_RUNNING_PER_USER }, () => call("tok-many", many));
    await until(() => apiCalls === MAX_RUNNING_PER_USER);

    expect((await call("tok-many", many)).status).toBe(429);
    const calm = call("tok-calm", other);
    await until(() => apiCalls === MAX_RUNNING_PER_USER + 1);
    release();
    expect((await calm).status).toBe(200);
    for (const res of await Promise.all(held)) await res.text();
    const after = await call("tok-many", many);
    expect(after.status).toBe(200);
    await after.text();
  });
});
