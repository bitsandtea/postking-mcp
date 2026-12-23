import { test } from "node:test";
import assert from "node:assert/strict";
import { getActiveBrandId, setActiveBrandId, MAX_SELECTIONS_PER_USER } from "../src/state.js";
import { runWithClient, runWithUserId } from "../src/config.js";
import { limitExports, MAX_EXPORTS_PER_USER, MAX_EXPORTS_TOTAL } from "../src/exportSlots.js";
import { registerExportTools } from "../src/tools/export.js";
import { api } from "../src/client.js";

const as = <T>(user: string, clientKey: string, fn: () => T) =>
  runWithUserId(user, () => runWithClient({ clientKey, allowedBrandIds: null, refreshAllowedBrandIds: async () => null }, fn)) as T;

test("only brand-id shaped values are kept", () => {
  as("shape", "k", () => {
    assert.equal(setActiveBrandId("x".repeat(16 * 1024 * 1024)), false);
    assert.equal(setActiveBrandId("a b"), false);
    assert.equal(getActiveBrandId(), null);
    assert.equal(setActiveBrandId("cm1abc-DEF_9"), true);
    assert.equal(getActiveBrandId(), "cm1abc-DEF_9");
  });
});

test("a user past their limit loses only their own oldest selection", () => {
  as("victim", "k0", () => setActiveBrandId("keep"));
  for (let i = 0; i < 6000; i++) as("flood", `k${i}`, () => setActiveBrandId(`b${i}`));
  assert.equal(as("victim", "k0", getActiveBrandId), "keep");
  assert.equal(as("flood", "k0", getActiveBrandId), null);
  assert.equal(as("flood", `k${6000 - MAX_SELECTIONS_PER_USER}`, getActiveBrandId), `b${6000 - MAX_SELECTIONS_PER_USER}`);
  assert.equal(as("flood", "k5999", getActiveBrandId), "b5999");
});

test("exports are limited per user and in all, and slots come back", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const run = limitExports(async () => {
    await gate;
    return "done";
  });
  const held: Promise<unknown>[] = [];
  const users = MAX_EXPORTS_TOTAL / MAX_EXPORTS_PER_USER;
  for (let u = 0; u < users; u++) {
    for (let i = 0; i < MAX_EXPORTS_PER_USER; i++) held.push(as(`u${u}`, "k", () => run({})));
    if (u === 0) assert.match(JSON.stringify(await as("u0", "k", () => run({}))), /already have/);
  }
  assert.match(JSON.stringify(await as("late", "k", () => run({}))), /busy/);
  release();
  await Promise.all(held);
  assert.equal(await as("u0", "k", () => run({})), "done");
});

test("the export tools run under the limit", async () => {
  const handlers: Record<string, (a: unknown) => Promise<{ isError?: boolean }>> = {};
  registerExportTools({ tool: (name: string, _d: string, _s: unknown, h: never) => (handlers[name] = h) } as never);
  const original = api.get;
  let release!: (v: unknown) => void;
  const gate = new Promise((r) => (release = r));
  (api as { get: unknown }).get = () => gate;
  try {
    for (const [name, handler] of Object.entries(handlers)) {
      const held = Array.from({ length: MAX_EXPORTS_PER_USER }, () => as("tools", "k", () => handler({ brandId: "b1", sideKey: "a" })));
      const over = await as("tools", "k", () => handler({ brandId: "b1", sideKey: "a" }));
      assert.equal(over.isError, true, name);
      release({});
      await Promise.all(held);
    }
    assert.equal(Object.keys(handlers).length, 5);
  } finally {
    (api as { get: unknown }).get = original;
  }
});
