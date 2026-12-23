import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  BodyError,
  DEFAULT_MAX_BODY_BYTES,
  MAX_BATCH_LENGTH,
  assertContentLength,
  readJsonBody,
  sendBodyError,
} from "../src/transports/body.js";
import { SessionTable, type TrackedSession } from "../src/transports/sessionTable.js";
import { UploadLimitError, UploadRegistry, type UploadEntry } from "../src/uploadRegistry.js";

// ── Body limit ──────────────────────────────────────────────────────────────

async function withBodyServer<T>(limit: number, run: (port: number, seen: { bytesRead: number }) => Promise<T>): Promise<T> {
  const seen = { bytesRead: 0 };
  const server = http.createServer(async (req, res) => {
    try {
      const body = await readJsonBody(req, limit);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, body }));
    } catch (err) {
      seen.bytesRead = req.socket.bytesRead;
      if (err instanceof BodyError) return sendBodyError(res, req, err);
      res.writeHead(500).end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    return await run((server.address() as AddressInfo).port, seen);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

function post(port: number, chunks: Buffer[], headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/mcp", headers: { "content-type": "application/json", ...headers } }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (c) => parts.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts).toString() }));
    });
    req.on("error", (e) => reject(e));
    for (const c of chunks) req.write(c);
    req.end();
  });
}

test("default body limit covers a 10MB image sent as base64", () => {
  const base64Chars = Math.ceil((10 * 1024 * 1024) / 3) * 4;
  assert.ok(DEFAULT_MAX_BODY_BYTES > base64Chars + 4096);
});

test("a normal JSON body is parsed", async () => {
  await withBodyServer(1024, async (port) => {
    const res = await post(port, [Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }))]);
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).body.method, "ping");
  });
});

test("a declared Content-Length over the limit is refused with 413 before reading", async () => {
  await withBodyServer(100, async (port) => {
    const res = await post(port, [Buffer.alloc(500, 97)]);
    assert.equal(res.status, 413);
    assert.equal(JSON.parse(res.body).error.code, -32600);
  });
  const req = { headers: { "content-length": "101" } } as unknown as http.IncomingMessage;
  assert.throws(() => assertContentLength(req, 100), (e: unknown) => e instanceof BodyError && e.status === 413);
});

test("a chunked body without Content-Length is cut off at the limit, not buffered", async () => {
  await withBodyServer(64 * 1024, async (port, seen) => {
    const chunks = Array.from({ length: 200 }, () => Buffer.alloc(64 * 1024, 97)); // 12.5MB offered
    let status = 0;
    try {
      status = (await post(port, chunks, { "transfer-encoding": "chunked" })).status;
    } catch {
      status = 413; // the server drops the connection once it has answered; the client may only see the reset
    }
    assert.equal(status, 413);
    assert.ok(seen.bytesRead < 4 * 1024 * 1024, `server read ${seen.bytesRead} bytes`);
  });
});

test("invalid JSON is a 400 parse error, and an oversized batch is refused", async () => {
  await withBodyServer(1024 * 1024, async (port) => {
    const bad = await post(port, [Buffer.from("{nope")]);
    assert.equal(bad.status, 400);
    assert.equal(JSON.parse(bad.body).error.code, -32700);

    const ok = await post(port, [Buffer.from(JSON.stringify(Array.from({ length: MAX_BATCH_LENGTH }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "ping" }))))]);
    assert.equal(ok.status, 200);
    const big = await post(port, [Buffer.from(JSON.stringify(Array.from({ length: MAX_BATCH_LENGTH + 1 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "ping" }))))]);
    assert.equal(big.status, 400);
    assert.match(JSON.parse(big.body).error.message, /batch too large/);
  });
});

// ── Session caps ────────────────────────────────────────────────────────────

type S = TrackedSession & { id: string };
const limits = { perUser: 2, perClient: 5, global: 4, idleMs: 1000, reclaimIdleMs: 100 };
let seq = 0;
const mk = (userId: string | null, lastActivity: number, inFlight = 0): S => ({ id: `s${seq++}`, userId, lastActivity, inFlight });

function add(t: SessionTable<S>, s: S) {
  t.set(s.id, s);
  return s;
}

test("per-user cap: refuses while the user's sessions are recent, never touching other users", () => {
  const t = new SessionTable<S>(limits);
  const now = 10_000;
  const a1 = add(t, mk("a", now));
  const a2 = add(t, mk("a", now));
  const b1 = add(t, mk("b", now));
  const res = t.admit("a", now + 10);
  assert.equal(res.ok, false);
  assert.equal(res.ok === false && res.reason, "user_limit");
  assert.ok(t.get(a1.id) && t.get(a2.id) && t.get(b1.id));
});

test("per-user cap: the user may reclaim only their OWN least-recently-used idle session", () => {
  const t = new SessionTable<S>(limits);
  const now = 10_000;
  const b1 = add(t, mk("b", now - 500)); // older than a's, must survive
  const a1 = add(t, mk("a", now - 300));
  const a2 = add(t, mk("a", now - 200));
  const res = t.admit("a", now);
  assert.equal(res.ok, true);
  assert.deepEqual(res.evicted.map((e) => e.id), [a1.id]);
  assert.ok(t.get(a2.id) && t.get(b1.id) && !t.get(a1.id));
});

test("a session with a request in flight is never reclaimed or expired", () => {
  const t = new SessionTable<S>(limits);
  const now = 100_000;
  add(t, mk("a", 0, 1));
  add(t, mk("a", 0, 1));
  assert.equal(t.admit("a", now).ok, false);
  assert.equal(t.expireIdle(now).length, 0);
});

test("global cap refuses new sessions and evicts nobody live", () => {
  const t = new SessionTable<S>(limits);
  const now = 10_000;
  const live = ["a", "b", "c", "d"].map((u) => add(t, mk(u, now)));
  const res = t.admit("e", now + 10);
  assert.equal(res.ok === false && res.reason, "global_limit");
  assert.equal(t.size, 4);
  for (const s of live) assert.ok(t.get(s.id));
});

test("idle sessions expire and free the global cap", () => {
  const t = new SessionTable<S>(limits);
  const now = 10_000;
  for (const u of ["a", "b", "c"]) add(t, mk(u, now - 5000)); // idle
  add(t, mk("d", now));
  const res = t.admit("e", now);
  assert.equal(res.ok, true);
  assert.equal(res.evicted.length, 3);
  assert.equal(t.size, 1);
});

// ── Chunked upload caps ─────────────────────────────────────────────────────

type U = UploadEntry & { name?: string };
const ulimits = { perUserCount: 2, perUserChars: 100, globalCount: 3, globalChars: 150, maxUploadChars: 80, maxChunks: 1000, chunkOverheadChars: 0, idleMs: 1000 };
const mkU = (owner: string): U => ({ owner, chunks: new Map(), lastActivity: Date.now(), totalBufferedBytes: 0 });

test("uploads: per-user and global counts refuse new uploads, others' uploads stay", () => {
  const r = new UploadRegistry<U>(ulimits);
  r.add("a1", mkU("a"));
  r.add("a2", mkU("a"));
  assert.throws(() => r.add("a3", mkU("a")), UploadLimitError);
  r.add("b1", mkU("b"));
  assert.throws(() => r.add("c1", mkU("c")), /too many uploads/);
  assert.ok(r.get("a1", "a") && r.get("a2", "a") && r.get("b1", "b"));
});

test("uploads: byte caps are per upload, per user and global; a re-sent chunk is not double counted", () => {
  const r = new UploadRegistry<U>(ulimits);
  const a1 = mkU("a");
  r.add("a1", a1);
  r.setChunk("a1", a1, 0, "x".repeat(60));
  r.setChunk("a1", a1, 0, "y".repeat(60)); // replaces, still 60
  assert.equal(a1.totalBufferedBytes, 60);
  assert.throws(() => r.setChunk("a1", a1, 1, "z".repeat(30)), /too large/); // 90 > 80 per upload
  assert.equal(r.get("a1", "a"), undefined, "oversized upload is discarded");

  const a2 = mkU("a");
  const a3 = mkU("a");
  r.add("a2", a2);
  r.setChunk("a2", a2, 0, "x".repeat(70));
  r.add("a3", a3);
  assert.throws(() => r.setChunk("a3", a3, 0, "x".repeat(40)), /too much data/); // 110 > 100 per user
  const b1 = mkU("b");
  r.add("b1", b1);
  r.setChunk("b1", b1, 0, "x".repeat(70)); // 140 total, ok
  const c1 = mkU("c");
  r.add("c1", c1);
  assert.throws(() => r.setChunk("c1", c1, 0, "x".repeat(20)), /server is holding too much/); // 160 > 150 global
  assert.ok(r.get("a2", "a") && r.get("b1", "b"), "other users' uploads are untouched");
});

test("uploads: expire after idle time, and belong to their owner", async () => {
  const r = new UploadRegistry<U>({ ...ulimits, idleMs: 30 });
  const a = mkU("a");
  r.add("a1", a);
  assert.equal(r.get("a1", "b"), undefined, "another user cannot use the upload");
  assert.equal(r.delete("a1", "b"), false, "another user cannot abort it");
  await new Promise((res) => setTimeout(res, 15));
  assert.ok(r.get("a1", "a"), "activity refreshes the idle timer");
  await new Promise((res) => setTimeout(res, 45));
  assert.equal(r.get("a1", "a"), undefined);
  r.add("a2", mkU("a"));
  r.add("a3", mkU("a"));
});

test("uploads: empty chunks and out-of-range indexes are rejected without discarding the upload", () => {
  const r = new UploadRegistry<U>({ ...ulimits, maxChunks: 4 });
  const a = mkU("a");
  r.add("a1", a);
  assert.throws(() => r.setChunk("a1", a, 0, ""), /Empty chunk/);
  assert.throws(() => r.setChunk("a1", a, 4, "x"), /out of range/);
  assert.throws(() => r.setChunk("a1", a, 1.5, "x"), /out of range/);
  assert.ok(r.get("a1", "a"), "upload survives a rejected chunk");
  r.setChunk("a1", a, 3, "x");
  assert.equal(a.chunks.size, 1);
});

test("uploads: per-chunk overhead counts toward caps, and a retried chunk is charged once", () => {
  const r = new UploadRegistry<U>({ ...ulimits, chunkOverheadChars: 10 });
  const a = mkU("a");
  r.add("a1", a);
  r.setChunk("a1", a, 0, "x".repeat(30));
  r.setChunk("a1", a, 0, "x".repeat(30)); // retry: still 30 + 10
  r.setChunk("a1", a, 1, "x".repeat(10)); // 40 + 20 = 60 <= 80
  assert.throws(() => r.setChunk("a1", a, 2, "x".repeat(15)), /too large/); // 55 + 30 = 85 > 80
});

test("uploads: out-of-order chunks with default limits assemble in index order", () => {
  const r = new UploadRegistry<U>();
  const a = mkU("a");
  r.add("a1", a);
  r.setChunk("a1", a, 2, "CC");
  r.setChunk("a1", a, 0, "AA");
  r.setChunk("a1", a, 1, "BB");
  r.setChunk("a1", a, 1, "BB");
  const joined = [0, 1, 2].map((i) => a.chunks.get(i)).join("");
  assert.equal(joined, "AABBCC");
});

// ── Who gives up a slot ─────────────────────────────────────────────────────

test("at the per-user cap an own session with only a stream open is replaced; one with a call never is", () => {
  const t = new SessionTable<S>({ ...limits, reclaimIdleMs: 0 });
  const now = 10_000;
  const calling = add(t, { ...mk("a", now - 900, 1), calls: 1 });
  const streaming = add(t, { ...mk("a", now - 800, 1), calls: 0 });
  const res = t.admit("a", now);
  assert.equal(res.ok, true);
  assert.deepEqual(res.evicted.map((e) => e.id), [streaming.id]);
  assert.ok(t.get(calling.id));
});

test("at the global cap a user without a session takes an idle slot from whoever holds the most", () => {
  const t = new SessionTable<S>({ ...limits, perUser: 10, global: 5 });
  const now = 10_000;
  const busy = add(t, mk("hog", now - 900, 1));
  const idle = add(t, mk("hog", now - 500));
  add(t, mk("hog", now - 100));
  const single = add(t, mk("b", now - 800));
  add(t, mk("c", now - 700));
  const res = t.admit("new", now);
  assert.equal(res.ok, true);
  assert.deepEqual(res.evicted.map((e) => e.id), [idle.id]);
  assert.ok(t.get(busy.id) && t.get(single.id));
});

test("the reserve is kept for users who hold no session", () => {
  const t = new SessionTable<S>({ ...limits, perUser: 10, global: 5, reserve: 2, reclaimIdleMs: 0 });
  const now = 10_000;
  const first = add(t, mk("a", now - 500));
  add(t, mk("a", now - 400, 1));
  add(t, mk("a", now - 300, 1));
  const replaced = t.admit("a", now);
  assert.equal(replaced.ok, true);
  assert.deepEqual(replaced.evicted.map((e) => e.id), [first.id]);
  add(t, mk("a", now, 1));
  const refused = t.admit("a", now);
  assert.equal(refused.ok === false && refused.reason, "global_limit");
  assert.equal(t.admit("new", now).ok, true);
});

// ── Upload metadata, age and finishing ──────────────────────────────────────

const named = (owner: string, name: string): U => ({ ...mkU(owner), name });

test("uploads: metadata is charged to the caps and has a longest length", () => {
  const r = new UploadRegistry<U>({ ...ulimits, maxStringChars: 80, maxMetadataChars: 90 });
  assert.throws(() => r.add("long", named("a", "x".repeat(81))), /too long/);
  r.add("a1", named("a", "x".repeat(70)));
  assert.throws(() => r.add("a2", named("a", "x".repeat(40))), /too much data/); // 110 > 100 per user
  r.add("b1", named("b", "x".repeat(70)));
  assert.throws(() => r.add("c1", named("c", "x".repeat(20))), /server is holding too much/); // 160 > 150 global
  const real = new UploadRegistry<U>();
  assert.throws(() => real.add("big", named("a", "x".repeat(1_000_000))), UploadLimitError);
});

test("uploads: a full server refuses the chunk but keeps the upload, and reserves room for small owners", () => {
  const r = new UploadRegistry<U>({ ...ulimits, reserveChars: 60, ordinaryOwnerChars: 30 });
  const a = mkU("a");
  const b = mkU("b");
  r.add("a1", a);
  r.add("b1", b);
  r.setChunk("a1", a, 0, "x".repeat(70));
  assert.throws(() => r.setChunk("b1", b, 0, "x".repeat(40)), /send it again/); // 110 > 150 - 60
  assert.ok(r.get("b1", "b"), "the upload survives");
  r.setChunk("b1", b, 0, "x".repeat(30)); // within an ordinary owner's share
});

test("uploads: expire at a maximum age whatever their activity, but not while finishing", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const r = new UploadRegistry<U>({ ...ulimits, idleMs: 1000, maxAgeMs: 2500 });
  const a = mkU("a");
  a.lastActivity = 0;
  r.add("a1", a);
  for (const at of [900, 1800, 2400]) {
    t.mock.timers.setTime(at);
    assert.ok(r.get("a1", "a"));
  }
  a.finishing = true;
  t.mock.timers.setTime(60_000);
  r.expireIdle();
  assert.equal(r.size, 1);
  a.finishing = false;
  assert.equal(r.get("a1", "a"), undefined);
});

test("uploads: an upload being finished cannot be aborted or added to, so its buffers stay charged", () => {
  const r = new UploadRegistry<U>({ ...ulimits, perUserCount: 1 });
  const a = mkU("a");
  r.add("a1", a);
  r.setChunk("a1", a, 0, "x".repeat(70));
  a.finishing = true;
  assert.equal(r.delete("a1", "a"), false);
  assert.throws(() => r.add("a2", mkU("a")), UploadLimitError);
  assert.throws(() => r.setChunk("a1", a, 1, "y".repeat(20)), /being finished/);
  assert.equal(r.size, 1);
  assert.equal(r.delete("a1"), true); // the finish itself removes it
  r.add("a2", mkU("a"));
});
