// What a request, a session and a stream hold, and for how long. Fake time; everything stays on 127.0.0.1.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type http from "node:http";

process.env.POSTKING_MCP_TRANSPORT = "http";
process.env.POSTKING_INTERNAL_SECRET = "test-secret";
process.env.POSTKING_API_URL = "https://api.test.invalid";
process.env.POSTKING_RESOURCE_URI = "https://mcp.test.invalid/mcp";

const MINUTE = 60_000;
const realFetch = globalThis.fetch;
// Token "tok-<user>" is that user; "tok-<user>~<seconds>" expires that long after it is first checked.
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.endsWith("/api/oauth/introspect")) {
    const { token } = JSON.parse(String(init?.body)) as { token: string };
    const [sub, ttl] = token.slice(4).split("~");
    const exp = Math.floor(Date.now() / 1000) + Number(ttl ?? 86_400);
    return new Response(JSON.stringify({ active: true, sub, scope: "read write", token_type: "api_key", exp }), { status: 200 });
  }
  if (!url.startsWith("http://127.0.0.1:")) throw new Error(`unexpected outside call: ${url}`);
  return realFetch(input, init);
}) as typeof fetch;

let server: http.Server;
let base: string;
/** Tool calls waiting on the API; each entry lets one finish. */
const waiting: (() => void)[] = [];

beforeAll(async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    shouldAdvanceTime: true,
  });
  const { api } = await import("../src/client.js");
  vi.spyOn(api, "get").mockImplementation(
    () => new Promise((resolve) => waiting.push(() => resolve({ brands: [] } as never)))
  );
  const { runHttp } = await import("../src/transports/http.js");
  const KB = 1024;
  server = await runHttp({
    port: 0,
    // One body over 1000 bytes per user at a time, so a second one shows whether the first is still charged.
    bodyBudget: {
      totalBytes: 2000 * KB,
      perUserBytes: 500 * KB,
      largeBytes: 1000,
      totalLarge: 20,
      perUserLarge: 1,
      smallBytes: 500,
      smallReserveBytes: 100 * KB,
      perUserSmallBytes: 50 * KB,
    },
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const headers = (token: string, session?: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  ...(session ? { "mcp-session-id": session } : {}),
});
const initMessage = (clientInfo: Record<string, string> = { name: "t", version: "1" }) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo },
});
const post = (token: string, message: unknown, session?: string, signal?: AbortSignal) =>
  fetch(base, { method: "POST", headers: headers(token, session), body: JSON.stringify(message), signal });

async function initialize(token: string): Promise<string> {
  const res = await post(token, initMessage());
  await res.text();
  expect(res.status).toBe(200);
  return res.headers.get("mcp-session-id") as string;
}

/** Status of a large request, the only kind the per-user slot limits. */
async function largePing(token: string, session: string): Promise<number> {
  const res = await post(token, { jsonrpc: "2.0", id: 7, method: "ping", params: { pad: "x".repeat(4000) } }, session);
  await res.text();
  return res.status;
}

/** Waits for I/O without moving the faked clock. */
async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (await condition()) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error("condition never became true");
}
const settle = async () => {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
};

/** Starts a tool call with a large body that stays in the API until released. */
async function startHeldCall(token: string, session: string) {
  const abort = new AbortController();
  const before = waiting.length;
  const message = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_brands", arguments: { pad: "x".repeat(4000) } } };
  const answered = post(token, message, session, abort.signal)
    .then((res) => res.text())
    .catch(() => "aborted");
  await until(() => waiting.length > before);
  return { abort, answered, finish: waiting[before] };
}

describe("a body stays charged while its tool call runs", () => {
  it("after the client hangs up, however long the call takes", async () => {
    const token = "tok-hangup";
    const session = await initialize(token);
    const call = await startHeldCall(token, session);
    call.abort.abort();
    await call.answered;
    await settle();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(await largePing(token, session)).toBe(429);

    call.finish();
    await until(async () => (await largePing(token, session)) === 200);
  });

  it("after the session is deleted", async () => {
    const token = "tok-deleter";
    const session = await initialize(token);
    const call = await startHeldCall(token, session);
    const deleted = await fetch(base, { method: "DELETE", headers: headers(token, session) });
    expect(deleted.status).toBe(200);
    await call.answered;
    await settle();

    const next = await initialize(token);
    expect(await largePing(token, next)).toBe(429);
    call.finish();
    await until(async () => (await largePing(token, next)) === 200);
  });

  it("but not for ever when the call never settles", async () => {
    const token = "tok-stuck";
    const session = await initialize(token);
    const call = await startHeldCall(token, session);
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(await largePing(token, session)).toBe(429);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    await call.answered;
    // The half hour also idles the first session out, so a fresh one is used.
    expect(await largePing(token, await initialize(token))).toBe(200);
  });
});

describe("opening a session", () => {
  it("refuses a large initialize and counts the bytes read, not the declared length", async () => {
    const big = initMessage({ name: "x".repeat(100 * 1024), version: "1" });
    const declared = await post("tok-bigclient", big);
    expect(declared.status).toBe(413);
    expect(declared.headers.get("mcp-session-id")).toBeNull();

    const chunked = await fetch(base, {
      method: "POST",
      headers: headers("tok-bigchunked"),
      body: new Blob([JSON.stringify(big)]).stream(),
      duplex: "half",
    } as RequestInit).then(
      (res) => res.status,
      () => 413 // the server drops the connection once it has answered
    );
    expect(chunked).toBe(413);
  });

  it("accepts initialize alone in a batch, and nothing but initialize", async () => {
    const batched = await post("tok-batch", [initMessage()]);
    await batched.text();
    expect(batched.status).toBe(200);
    expect(batched.headers.get("mcp-session-id")).toBeTruthy();

    for (const body of [{ jsonrpc: "2.0", id: 1, method: "ping" }, [initMessage(), { jsonrpc: "2.0", id: 2, method: "ping" }]]) {
      const res = await post("tok-noinit", body);
      await res.text();
      expect(res.status).toBe(400);
      expect(res.headers.get("mcp-session-id")).toBeNull();
    }
    const get = await fetch(base, { headers: headers("tok-noinit") });
    expect(get.status).toBe(400);
  });

  it("keeps no session when initialization fails", async () => {
    // Refused by the transport for its Accept header; 30 of these would fill the 20 slots of one client.
    for (let i = 0; i < 30; i++) {
      const res = await fetch(base, {
        method: "POST",
        headers: { ...headers("tok-failing"), accept: "text/plain" },
        body: JSON.stringify(initMessage()),
      });
      await res.text();
      expect(res.status).toBe(406);
    }
    await initialize("tok-failing");
  });

  it("lets a user at their cap replace their own oldest session", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 21; i++) ids.push(await initialize("tok-reconnects"));
    const ping = async (id: string) => {
      const res = await post("tok-reconnects", { jsonrpc: "2.0", id: 3, method: "ping" }, id);
      await res.text();
      return res.status;
    };
    expect(await ping(ids[0])).toBe(404);
    expect(await ping(ids[1])).toBe(200);
  });
});

describe("standalone streams", () => {
  async function openStream(token: string, session: string) {
    const res = await fetch(base, { headers: headers(token, session) });
    expect(res.status).toBe(200);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const state = { ended: false };
    void (async () => {
      try {
        while (!(await reader.read()).done);
      } catch {
        // cut off by the server
      }
      state.ended = true;
    })();
    return state;
  }

  it("end after a maximum lifetime, and the same session can open another", async () => {
    const token = "tok-streams";
    const session = await initialize(token);
    const stream = await openStream(token, session);
    await vi.advanceTimersByTimeAsync(14 * MINUTE);
    await settle();
    expect(stream.ended).toBe(false);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await until(() => stream.ended);
    await openStream(token, session);
  });

  it("end no later than the token that opened them", async () => {
    const token = "tok-shortlived~120";
    const session = await initialize(token);
    const stream = await openStream(token, session);
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    await until(() => stream.ended);
  });
});

describe("a real client", () => {
  it("connects, lists tools and keeps working after its stream was ended", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    let streams = 0;
    const transport = new StreamableHTTPClientTransport(new URL(base), {
      requestInit: { headers: { authorization: "Bearer tok-real" } },
      fetch: (url, init) => {
        if (init?.method === "GET") streams++;
        return fetch(url, init);
      },
    });
    const client = new Client({ name: "real", version: "1" });
    await client.connect(transport);
    expect((await client.listTools()).tools.length).toBeGreaterThan(20);
    await until(() => streams === 1);
    await settle();
    await vi.advanceTimersByTimeAsync(16 * MINUTE);
    await until(async () => {
      await vi.advanceTimersByTimeAsync(100);
      return streams === 2;
    });
    expect((await client.listTools()).tools.length).toBeGreaterThan(20);
    await client.close();
  });
});
