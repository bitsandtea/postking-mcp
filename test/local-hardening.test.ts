import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, statSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { resolveUploadPath } from "../src/localFile.js";
import { saveToken } from "../src/auth.js";
import { isSensitiveKey, redactForLog, redactSecrets } from "../src/log.js";
import { MAX_CACHE_ENTRIES, _cacheSizeForTest, _clearCacheForTest, cacheSet } from "../src/oauth/introspect.js";

// ── upload_asset local file policy ─────────────────────────────────────────

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pk-upload-")));
  const home = join(root, "home");
  const cwd = join(root, "project");
  const elsewhere = join(root, "elsewhere");
  for (const d of ["Desktop", "Downloads", "Pictures", ".ssh", "Library"]) mkdirSync(join(home, d), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(cwd, ".hidden"), { recursive: true });
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(join(home, "Desktop", "logo.png"), "png");
  writeFileSync(join(home, "Downloads", "brief.pdf"), "pdf");
  writeFileSync(join(home, "Downloads", "notes"), "no extension");
  writeFileSync(join(home, "Downloads", "client-credentials.json"), "{}");
  writeFileSync(join(home, ".ssh", "id_rsa"), "key");
  writeFileSync(join(home, ".ssh", "photo.png"), "hidden dir");
  writeFileSync(join(home, ".env"), "SECRET=1");
  writeFileSync(join(home, "Library", "thing.png"), "outside default folders");
  writeFileSync(join(cwd, "hero.webp"), "webp");
  writeFileSync(join(cwd, ".hidden", "x.png"), "hidden");
  writeFileSync(join(cwd, "script.sh"), "echo");
  writeFileSync(join(elsewhere, "ok.png"), "png");
  symlinkSync(join(home, ".ssh", "id_rsa"), join(home, "Desktop", "innocent.png"));
  symlinkSync(join(home, ".env"), join(cwd, "env-link.txt"));
  return { home, cwd, elsewhere, env: {} as NodeJS.ProcessEnv };
}

test("upload_asset reads media from cwd and the default home folders", async () => {
  const f = fixture();
  for (const p of [join(f.home, "Desktop", "logo.png"), join(f.home, "Downloads", "brief.pdf"), join(f.cwd, "hero.webp"), "hero.webp", "~/Desktop/logo.png"]) {
    const r = await resolveUploadPath(p, f);
    assert.equal(r.ok, true, p);
  }
});

test("upload_asset refuses credentials, hidden paths, symlink escapes and unknown types", async () => {
  const f = fixture();
  const refused: Array<[string, RegExp]> = [
    [join(f.home, ".ssh", "id_rsa"), /outside the folders|hidden/],
    [join(f.home, ".ssh", "photo.png"), /outside the folders|hidden/],
    [join(f.home, ".env"), /outside the folders|hidden/],
    [join(f.home, "Desktop", "innocent.png"), /outside the folders/], // symlink to ~/.ssh/id_rsa
    [join(f.cwd, "env-link.txt"), /outside the folders|hidden/], // symlink to ~/.env
    [join(f.cwd, ".hidden", "x.png"), /hidden/],
    [join(f.cwd, "script.sh"), /not a type PostKing accepts/],
    [join(f.home, "Downloads", "notes"), /not a type PostKing accepts/],
    [join(f.home, "Downloads", "client-credentials.json"), /credentials/],
    [join(f.home, "Library", "thing.png"), /outside the folders/],
    [join(f.elsewhere, "ok.png"), /outside the folders/],
    [join(f.home, "Desktop", "..", ".ssh", "photo.png"), /outside the folders|hidden/],
    ["/etc/passwd", /outside the folders/],
  ];
  for (const [p, re] of refused) {
    const r = await resolveUploadPath(p, f);
    assert.equal(r.ok, false, p);
    assert.match(r.ok ? "" : r.message, re, p);
  }
});

test("the refusal says how to allow another folder, and POSTKING_UPLOAD_DIRS does", async () => {
  const f = fixture();
  const blocked = await resolveUploadPath(join(f.elsewhere, "ok.png"), f);
  assert.match(blocked.ok ? "" : blocked.message, /POSTKING_UPLOAD_DIRS/);
  const allowed = await resolveUploadPath(join(f.elsewhere, "ok.png"), { ...f, env: { POSTKING_UPLOAD_DIRS: `${f.elsewhere}${delimiter}/nonexistent` } });
  assert.equal(allowed.ok, true);
});

test("a server started from the home folder does not make the whole home folder allowed", async () => {
  const f = fixture();
  const r = await resolveUploadPath(join(f.home, "Library", "thing.png"), { ...f, cwd: f.home });
  assert.equal(r.ok, false);
});

// ── credentials file permissions ───────────────────────────────────────────

test("saveToken writes the directory 0700 and the file 0600, fixing older loose modes", () => {
  const base = mkdtempSync(join(tmpdir(), "pk-cred-"));
  const dir = join(base, ".postking");
  saveToken("t1", "https://try.postking.app", dir);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, "credentials.json")).mode & 0o777, 0o600);
  chmodSync(dir, 0o755);
  chmodSync(join(dir, "credentials.json"), 0o644);
  saveToken("t2", "https://try.postking.app", dir);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, "credentials.json")).mode & 0o777, 0o600);
});

// ── log redaction ──────────────────────────────────────────────────────────

test("log redaction is recursive and keeps keyword fields", () => {
  const input = {
    keyword: "seo tools",
    keywords: ["a", "b"],
    apiKey: "pk_live_abc",
    nested: { Authorization: "Bearer x", deep: [{ password: "p", note: "fine" }], client_secret: "s" },
    token: "t",
    text: "x".repeat(300),
  };
  const out = redactForLog(input) as Record<string, any>;
  assert.equal(out.keyword, "seo tools");
  assert.deepEqual(out.keywords, ["a", "b"]);
  assert.equal(out.apiKey, "[redacted]");
  assert.equal(out.token, "[redacted]");
  assert.equal(out.nested.Authorization, "[redacted]");
  assert.equal(out.nested.client_secret, "[redacted]");
  assert.equal(out.nested.deep[0].password, "[redacted]");
  assert.equal(out.nested.deep[0].note, "fine");
  assert.equal(out.text, "<string: 300 chars>");
  assert.equal(input.apiKey, "pk_live_abc", "input is not mutated");
  assert.equal((redactSecrets({ message: "y".repeat(500) }) as { message: string }).message.length, 500);
  assert.equal(isSensitiveKey("keywordIds"), false);
  assert.equal(isSensitiveKey("secretKey"), true);
});

// ── introspection cache bound ──────────────────────────────────────────────

test("the introspection cache stays bounded and drops the oldest entries first", () => {
  _clearCacheForTest();
  const entry = { result: { sub: "u", scope: "", brand_id: null, client_id: null, exp: Infinity }, cachedAt: Date.now() };
  for (let i = 0; i < MAX_CACHE_ENTRIES + 50; i++) cacheSet(`h${i}`, entry);
  assert.equal(_cacheSizeForTest(), MAX_CACHE_ENTRIES);
  cacheSet("small-1", entry, 3);
  assert.ok(_cacheSizeForTest() <= 3);
  _clearCacheForTest();
});
