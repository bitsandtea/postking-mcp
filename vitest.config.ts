import { readFileSync, readdirSync } from "node:fs";
import { defineConfig } from "vitest/config";

// test/ holds two kinds of file: vitest ones, and node:test ones that `npm test` runs through tsx.
const vitestFiles = readdirSync("test")
  .filter((f) => f.endsWith(".test.ts"))
  .map((f) => `test/${f}`)
  .filter((f) => readFileSync(f, "utf8").includes('from "vitest"'));

export default defineConfig({
  test: { include: vitestFiles, maxWorkers: 2 },
});
