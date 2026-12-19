import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionBelongsToUser } from "../src/transports/http.js";

test("a session is only usable by the user who opened it", () => {
  assert.equal(sessionBelongsToUser({ userId: "u1" }, "u1"), true);
  assert.equal(sessionBelongsToUser({ userId: "u1" }, "u2"), false);
  assert.equal(sessionBelongsToUser({ userId: "u1" }, null), false);
  assert.equal(sessionBelongsToUser({ userId: null }, null), false);
});
