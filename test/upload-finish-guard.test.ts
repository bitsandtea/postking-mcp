import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { api } from "../src/client.js";
import { registerVisualTools } from "../src/tools/visuals.js";

type Result = { isError?: boolean; content: { text: string }[] };
type Handler = (a: Record<string, unknown>) => Promise<Result>;

const handlers: Record<string, Handler> = {};
registerVisualTools({
  tool: (name: string, _d: string, _s: unknown, h: Handler) => {
    handlers[name] = h;
  },
} as never);

// A valid 1x1 PNG header plus filler, so the image magic check passes.
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const b64 = png.toString("base64");
const half = Math.ceil(b64.length / 2);
const chunks = [b64.slice(0, half), b64.slice(half)];

const originalPost = api.post;
const originalFrom = Buffer.from;
let posts: { path: string; body: any }[];
let base64Decodes: number;

function mockPost(impl: () => Promise<unknown>) {
  (api as { post: unknown }).post = async (path: string, body?: unknown) => {
    posts.push({ path, body });
    return impl();
  };
}

function countBase64Decodes() {
  (Buffer as unknown as { from: unknown }).from = function (this: unknown, ...args: unknown[]) {
    if (args[1] === "base64") base64Decodes++;
    return (originalFrom as (...a: unknown[]) => Buffer).apply(Buffer, args);
  };
}

async function begin(): Promise<string> {
  const res = await handlers.upload_asset_begin({
    fileName: "a.png",
    mimeType: "image/png",
    fileSize: png.byteLength,
    sha256: createHash("sha256").update(png).digest("hex"),
    brandId: "b1",
  });
  const uploadId = JSON.parse(res.content[0].text).uploadId as string;
  for (let i = 0; i < chunks.length; i++) {
    await handlers.upload_asset_chunk({ uploadId, index: i, fileBase64Chunk: chunks[i] });
  }
  return uploadId;
}

beforeEach(() => {
  posts = [];
  base64Decodes = 0;
});

afterEach(() => {
  (api as { post: unknown }).post = originalPost;
  (Buffer as unknown as { from: unknown }).from = originalFrom;
});

async function raceFinishes(n: number) {
  const uploadId = await begin();
  let release!: (v: unknown) => void;
  const gate = new Promise((r) => (release = r));
  mockPost(() => gate.then(() => ({ asset: { id: "a1", url: "https://cdn/a.png" } })));
  countBase64Decodes();
  const calls = Array.from({ length: n }, () => handlers.upload_asset_finish({ uploadId }));
  // Let every loser return while the winner is parked on the network call.
  await new Promise((r) => setImmediate(r));
  const decodesWhileInFlight = base64Decodes;
  const postsWhileInFlight = posts.length;
  release(undefined);
  const results = await Promise.all(calls);
  return { uploadId, results, decodesWhileInFlight, postsWhileInFlight };
}

for (const n of [2, 20]) {
  test(`${n} concurrent finishes: exactly one copies and uploads, the rest fail fast`, async () => {
    const { results, decodesWhileInFlight, postsWhileInFlight } = await raceFinishes(n);
    // Only the winner assembled the buffer and reached the network, and it was in flight while the others returned.
    assert.equal(decodesWhileInFlight, 1);
    assert.equal(postsWhileInFlight, 1);
    assert.equal(posts.length, 1);
    assert.equal(base64Decodes, 1);
    const winners = results.filter((r) => !r.isError);
    const losers = results.filter((r) => r.isError);
    assert.equal(winners.length, 1);
    assert.equal(losers.length, n - 1);
    assert.match(winners[0].content[0].text, /"id": "a1"/);
    for (const l of losers) assert.match(l.content[0].text, /already being finished/);
  });
}

test("finish after a completed finish fails as unknown upload and does no work", async () => {
  const { uploadId } = await raceFinishes(1);
  posts = [];
  base64Decodes = 0;
  const res = await handlers.upload_asset_finish({ uploadId });
  assert.match(res.content[0].text, /Unknown or expired uploadId/);
  assert.equal(posts.length, 0);
  assert.equal(base64Decodes, 0);
});

test("winner failing at the network step keeps the upload so a retry can succeed", async () => {
  const uploadId = await begin();
  let fail!: (e: Error) => void;
  const gate = new Promise((_, rej) => (fail = rej));
  mockPost(() => gate);
  const first = handlers.upload_asset_finish({ uploadId });
  const second = await handlers.upload_asset_finish({ uploadId });
  assert.equal(second.isError, true);
  assert.match(second.content[0].text, /already being finished/);
  fail(new Error("network down"));
  await assert.rejects(first, /network down/);

  // The entry survives and the guard flag is cleared: a retry runs the full path.
  mockPost(async () => ({ asset: { id: "a2", url: "https://cdn/b.png" } }));
  const retry = await handlers.upload_asset_finish({ uploadId });
  assert.equal(retry.isError, undefined);
  assert.match(retry.content[0].text, /"id": "a2"/);
  const again = await handlers.upload_asset_finish({ uploadId });
  assert.match(again.content[0].text, /Unknown or expired uploadId/);
});

test("abort during an in-flight finish removes the upload and later finishes see it gone", async () => {
  const uploadId = await begin();
  let release!: (v: unknown) => void;
  mockPost(() => new Promise((r) => (release = r)));
  const first = handlers.upload_asset_finish({ uploadId });
  await handlers.upload_asset_abort({ uploadId });
  release({ asset: { id: "a3" } });
  await first;
  const res = await handlers.upload_asset_finish({ uploadId });
  assert.match(res.content[0].text, /Unknown or expired uploadId/);
});
