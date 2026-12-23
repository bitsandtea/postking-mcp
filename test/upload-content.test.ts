import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { api } from "../src/client.js";
import { registerVisualTools } from "../src/tools/visuals.js";

type Result = { isError?: boolean; content: { text: string }[] };
type Handler = (a: Record<string, unknown>) => Promise<Result>;

const handlers: Record<string, Handler> = {};
const descriptions: Record<string, string> = {};
registerVisualTools({
  tool: (name: string, description: string, _s: unknown, h: Handler) => {
    handlers[name] = h;
    descriptions[name] = description;
  },
} as never);

// Inside the working directory, which the folder rules in localFile.ts allow.
const root = realpathSync(mkdtempSync(join(process.cwd(), "tmp-upload-")));
const named = join(root, "named");
mkdirSync(named);
after(() => rmSync(root, { recursive: true, force: true }));

const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(32, 1)]);
const file = (path: string, content: string | Buffer) => {
  writeFileSync(path, content);
  return path;
};

const posts: unknown[] = [];
(api as { post: unknown }).post = async (_path: string, body: unknown) => {
  posts.push(body);
  return { asset: { id: "a1" } };
};

async function upload(filePath: string, extra: Record<string, unknown> = {}) {
  posts.length = 0;
  const res = await handlers.upload_asset({ filePath, brandId: "b1", ...extra });
  return { res, posted: posts.length };
}

test("documents, text, JSON and zip are read only from a folder the user named", async () => {
  delete process.env.POSTKING_UPLOAD_DIRS;
  for (const name of ["notes.txt", "export.json", "backup.zip", "statement.pdf", "letter.docx"]) {
    const { res, posted } = await upload(file(join(root, name), "private"));
    assert.equal(res.isError, true, name);
    assert.match(res.content[0].text, /POSTKING_UPLOAD_DIRS/);
    assert.equal(posted, 0, name);
  }
  process.env.POSTKING_UPLOAD_DIRS = named;
  const { res } = await upload(file(join(named, "export.json"), "{}"));
  assert.equal(res.isError, undefined);
  assert.match(res.content[0].text, /public/);
  const outside = await upload(join(root, "export.json"));
  assert.equal(outside.res.isError, true);
});

test("media content and the claimed type must agree with the file", async () => {
  process.env.POSTKING_UPLOAD_DIRS = named;
  const refused: Array<[string, string | Buffer, Record<string, unknown>]> = [
    ["secrets.png", "API=1", {}],
    ["secrets.mp4", "API=1", {}],
    ["secrets.svg", "API=1", {}],
    ["a.png", png, { mimeType: "text/plain" }],
    ["b.png", png, { fileName: "b.txt" }],
    ["c.png", png, { mimeType: "video/mp4" }],
  ];
  for (const [name, content, extra] of refused) {
    const { res, posted } = await upload(file(join(root, name), content), extra);
    assert.equal(res.isError, true, name);
    assert.equal(posted, 0, name);
  }
  const json = await upload(file(join(named, "d.json"), "{}"), { mimeType: "text/plain" });
  assert.equal(json.res.isError, true);
  for (const [name, content, extra] of [
    ["logo.png", png, { mimeType: "image/png" }],
    ["mislabelled.jpg", png, {}],
    ["icon.svg", '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>', { mimeType: "image/svg+xml" }],
  ] as const) {
    const { res, posted } = await upload(file(join(root, name), content), extra);
    assert.equal(res.isError, undefined, name);
    assert.equal(posted, 1, name);
  }
});

test("the tool says the stored file is public", () => {
  assert.match(descriptions.upload_asset, /public/);
});
