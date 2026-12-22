import { beforeAll, describe, expect, it } from "vitest";
import budgets from "./fixtures/tool-budgets.json";
import shapes from "./fixtures/tool-shapes.json";
import { served, withoutDescriptions } from "./servedTools.js";

/** Longest tool description allowed without its own entry in tool-budgets.json. */
const MAX_DESCRIPTION = 1_200;
/** Claude Code cuts server instructions past this. */
const MAX_INSTRUCTIONS = 4_096;

let list: Awaited<ReturnType<typeof served>>;
beforeAll(async () => {
  list = await served();
});

/**
 * Every connected agent loads this whole list, so it must not grow back.
 * Rules learned from bug fixes belong in error messages or read responses, not descriptions.
 */
describe("served tool list", () => {
  it("has exactly the snapshotted params and types", () => {
    // A deliberate schema change: update that tool's line in fixtures/tool-shapes.json.
    const live = Object.fromEntries(list.tools.map((t) => [t.name, withoutDescriptions(t.inputSchema)]));
    expect(live).toEqual(shapes);
  });

  it("keeps each tool description within its budget", () => {
    const ceilings: Record<string, number> = budgets.descriptions;
    const over = list.tools
      .map((t) => ({ tool: t.name, length: t.description?.length ?? 0, max: ceilings[t.name] ?? MAX_DESCRIPTION }))
      .filter((t) => t.length > t.max);
    expect(over).toEqual([]);
  });

  it("has no ceiling a tool no longer needs", () => {
    const lengths = new Map(list.tools.map((t) => [t.name, t.description?.length ?? 0]));
    const stale = Object.keys(budgets.descriptions).filter((name) => (lengths.get(name) ?? 0) <= MAX_DESCRIPTION);
    expect(stale).toEqual([]);
  });

  it("stays within the total budget", () => {
    // Only ever lower this number.
    expect(JSON.stringify(list.tools).length).toBeLessThanOrEqual(budgets.totalChars);
  });

  it("sends instructions no client will cut", () => {
    expect(list.instructions.length).toBeLessThanOrEqual(MAX_INSTRUCTIONS);
  });
});
