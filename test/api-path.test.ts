import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import {
  apiPath,
  apiQuery,
  apiRaw,
  assertSafeApiPath,
  pollApiPath,
  type ApiPath,
} from "../src/apiPath.js";
import { api } from "../src/client.js";

test("apiPath encodes every interpolation as one segment", () => {
  assert.equal(apiPath`/api/agent/v1/brands/${"b1"}/assets/${"a b"}`, "/api/agent/v1/brands/b1/assets/a%20b");
  // An injected "/", "?", "&", "#" or ".." cannot change the route.
  assert.equal(apiPath`/api/agent/v1/brands/${"x/../../y?z=1&w#f"}/assets`, "/api/agent/v1/brands/x%2F..%2F..%2Fy%3Fz%3D1%26w%23f/assets");
  assert.throws(() => apiPath`/api/agent/v1/brands/${".."}/assets`, /dot segment/);
  assert.throws(() => apiPath`/api/agent/v1/brands/${"."}/assets`, /dot segment/);
  assert.throws(() => apiPath`/api/agent/v1/brands/${""}/assets`, /empty/);
  assert.throws(() => apiPath`/api/agent/v1/brands/${undefined as unknown as string}/assets`, /empty or non-string/);
});

test("apiQuery and apiRaw are embedded without a second encoding", () => {
  const qs = new URLSearchParams({ limit: "5", q: "a b&c" });
  assert.equal(apiPath`/api/agent/v1/brands/${"b"}/posts${apiQuery(qs)}`, "/api/agent/v1/brands/b/posts?limit=5&q=a+b%26c");
  assert.equal(apiPath`/api/agent/v1/x${apiQuery(new URLSearchParams())}`, "/api/agent/v1/x");
  const base = apiPath`/api/agent/v1/brands/${"b"}/assets`;
  assert.equal(apiPath`${apiRaw(base)}/complete`, "/api/agent/v1/brands/b/assets/complete");
  assert.throws(() => apiQuery("a=1#frag"), /not percent-encoded/);
  assert.throws(() => apiQuery("a=../../x"), /not percent-encoded/);
  assert.equal(apiQuery("status=queued,filled").toString(), "?status=queued,filled");
});

test("assertSafeApiPath accepts the real endpoints", () => {
  for (const p of [
    "/api/agent/v1/me",
    "/api/agent/v1/brands/b1/posts?status=scheduled&from=2026-01-01T00%3A00%3A00.000Z",
    "/api/agent/v1/landing-pages/foo/side-pages/features~one",
    "/api/voice-profiles?slim=true",
    "/api/voice-profiles/warm-up",
  ]) {
    assert.equal(assertSafeApiPath(p), p);
  }
});

test("assertSafeApiPath refuses traversal in every encoding", () => {
  const bad = [
    "/api/agent/v1/../admin",
    "/api/agent/v1/brands/b/../../../admin",
    "/api/agent/v1/brands/%2e%2e/x",
    "/api/agent/v1/brands/%2E%2E/x",
    "/api/agent/v1/brands/%252e%252e/x",
    "/api/agent/v1/brands/%25252e%25252e/x",
    "/api/agent/v1/brands/..%2fx",
    "/api/agent/v1/brands/b%2f..%2f..%2fadmin",
    "/api/agent/v1/./me",
    "/api/agent/v1/brands/b/%2e",
    "/api/agent/v1\\..\\admin",
    "/api/agent/v1/brands/b%5Cc",
    "/api/agent/v1/me#frag",
    "/api/agent/v1/brands//x",
    "//evil.example/api/agent/v1/me",
    "/api/admin/users",
    "/api/agent/v1",
    "/api/voice-profiles/other",
    "api/agent/v1/me",
    "/api/agent/v1/me\n",
    "/api/agent/v1/brands/%zz",
  ];
  for (const p of bad) assert.throws(() => assertSafeApiPath(p), /unsafe PostKing API path/, p);
});

test("the client rejects an unsafe path before any network or token use", async () => {
  await assert.rejects(api.get("/api/agent/v1/brands/../../admin" as ApiPath), /unsafe PostKing API path/);
  await assert.rejects(api.post("/api/other/thing" as ApiPath, {}), /unsafe PostKing API path/);
  await assert.rejects(api.postMultipart("/api/agent/v1/%2e%2e/x" as ApiPath, new FormData()), /unsafe PostKing API path/);
});

test("get_job only accepts known poll URLs", () => {
  assert.equal(pollApiPath("/api/agent/v1/brands/b1/operations/op1"), "/api/agent/v1/brands/b1/operations/op1");
  assert.equal(
    pollApiPath("https://try.postking.app/api/agent/v1/landing-pages/foo/generate/status/op9?x=1"),
    "/api/agent/v1/landing-pages/foo/generate/status/op9?x=1"
  );
  assert.equal(pollApiPath("/api/agent/v1/landing-pages/foo/side-pages/generate/status/o"), "/api/agent/v1/landing-pages/foo/side-pages/generate/status/o");
  for (const p of [
    "/api/agent/v1/keys",
    "/api/agent/v1/brands/b1/operations/op1/cancel",
    "/api/agent/v1/brands/b1/operations/../keys",
    "/api/agent/v1/brands/b1/operations/%2e%2e%2fkeys",
    "/api/voice-profiles",
    "/api/posts/p1",
    "https://evil.example/x",
  ]) {
    assert.throws(() => pollApiPath(p), /PostKing/, p);
  }
});

// ── Static scan: nothing may hand api.* a raw (unencoded) template literal ──────────

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sourceFiles(p, out);
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

const SRC = join(import.meta.dirname, "../src");
const FILES = sourceFiles(SRC);

test("scan: api.* calls never receive a raw template literal or string", () => {
  const offenders: string[] = [];
  const call = /\bapi\.(get|post|put|patch|delete|postMultipart)\b(<(?:[^<>]|<(?:[^<>]|<[^<>]*>)*>)*>)?\(\s*(`|"|')/g;
  for (const file of FILES) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(call)) {
      const line = text.slice(0, m.index).split("\n").length;
      offenders.push(`${relative(SRC, file)}:${line}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("scan: no untagged template literal builds an /api/ path", () => {
  const offenders: string[] = [];
  const untagged = /(?<![A-Za-z0-9_$])`\/api\/[^`]*\$\{/g;
  for (const file of FILES) {
    if (file.endsWith("localFile.ts")) continue;
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(untagged)) {
      const line = text.slice(0, m.index).split("\n").length;
      const lineText = text.split("\n")[line - 1];
      // Prose in tool descriptions/comments is not a request path.
      if (/^\s*(\/\/|\*|")/.test(lineText) || /"[^"]*`\/api\//.test(lineText)) continue;
      offenders.push(`${relative(SRC, file)}:${line}  ${lineText.trim().slice(0, 100)}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("scan: only the audited files build a URL from config.apiUrl", () => {
  const allowed = new Set(["client.ts", "tools/auth.ts", "tools/user.ts", "oauth/introspect.ts", "config.ts"]);
  const offenders: string[] = [];
  for (const file of FILES) {
    const rel = relative(SRC, file);
    if (allowed.has(rel)) continue;
    if (/\$\{\s*config\.apiUrl\s*\}/.test(readFileSync(file, "utf8"))) offenders.push(rel);
  }
  assert.deepEqual(offenders, []);
});
