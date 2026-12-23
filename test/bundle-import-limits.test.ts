import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const net = vi.hoisted(() => ({ safeFetch: vi.fn(), get: vi.fn(), postMultipart: vi.fn() }));

vi.mock("../src/client.js", async (original) => ({
  ...(await original<typeof import("../src/client.js")>()),
  api: { get: net.get, postMultipart: net.postMultipart },
}));

vi.mock("../src/safeFetch.js", async (original) => ({
  ...(await original<typeof import("../src/safeFetch.js")>()),
  safeFetch: net.safeFetch,
}));

import { runWithUserId } from "../src/config.js";
import { BUNDLE_FETCH_DEADLINE_MS, fetchBundleFiles } from "../src/bundleImport.js";
import { FIRST_WAIT_MS, FREE_FAILURES, FREE_HOLD_MS, MAX_IMPORTS_TOTAL, MAX_WAIT_MS, WAIT_PER_HELD } from "../src/bundleImportSlots.js";
import { registerLpTools } from "../src/tools/lp.js";
import { SafeFetchError } from "../src/safeFetch.js";

type Result = { content: { text: string }[] };
type Handler = (args: unknown) => Promise<Result>;

function importTool(): Handler {
  let found: Handler | undefined;
  const server = {
    tool: (name: string, ...rest: unknown[]) => {
      if (name === "import_landing_page_bundle") found = rest[rest.length - 1] as Handler;
    },
  };
  registerLpTools(server as never);
  return found!;
}

const manifest = (n: number) => Array.from({ length: n }, (_, i) => ({ path: `f${i}.html`, url: `https://e.example/${i}` }));
const call = (handler: Handler, user: string) =>
  runWithUserId(user, () => handler({ brandId: "b1", files: manifest(1) })) as Promise<Result>;
/** Lets the brand lookup finish so the fetches have started. */
const tick = () => new Promise((r) => setImmediate(r));
const errorOf = async (result: Promise<Result>) => JSON.parse((await result).content[0].text).error as string;

/** Every fetch stays open until `finish()` fails it. */
function holdFetches() {
  const open: (() => void)[] = [];
  net.safeFetch.mockImplementation(
    () => new Promise((_resolve, reject) => open.push(() => reject(new Error("closed"))))
  );
  return { finish: () => open.splice(0).forEach((end) => end()) };
}

beforeEach(() => {
  net.get.mockResolvedValue({ brands: [{ id: "b1" }] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

const notFound = () => net.safeFetch.mockResolvedValue({ status: 404, headers: {}, url: "", body: Buffer.alloc(0) });
const found = () => net.safeFetch.mockResolvedValue({ status: 200, headers: {}, url: "", body: Buffer.from("x") });
const timeOut = () => net.safeFetch.mockRejectedValue(new SafeFetchError("request timed out"));

describe("bundle import limits", () => {
  it("runs one import per user and frees the slot when it ends", async () => {
    const handler = importTool();
    const held = holdFetches();
    const first = call(handler, "u1");
    await tick();
    expect(await errorOf(call(handler, "u1"))).toBe("bundle_import_busy");
    expect(net.safeFetch).toHaveBeenCalledTimes(1);
    held.finish();
    expect(await errorOf(first)).toBe("bundle_fetch_failed");

    const next = call(handler, "u1");
    await tick();
    expect(net.safeFetch).toHaveBeenCalledTimes(2);
    held.finish();
    expect(await errorOf(next)).toBe("bundle_fetch_failed");
  });

  it("caps imports across all users", async () => {
    const handler = importTool();
    const held = holdFetches();
    const running = Array.from({ length: MAX_IMPORTS_TOTAL }, (_, i) => call(handler, `user-${i}`));
    await tick();
    expect(await errorOf(call(handler, "one-more"))).toBe("bundle_import_busy");
    expect(net.safeFetch).toHaveBeenCalledTimes(MAX_IMPORTS_TOTAL);
    held.finish();
    await Promise.all(running);
  });

  it("starts no more fetches after one fails, and settles only when the open ones have", async () => {
    const open: ((err: Error) => void)[] = [];
    net.safeFetch.mockImplementation(() => new Promise((_resolve, reject) => open.push(reject)));
    let settled = false;
    const result = fetchBundleFiles(manifest(50)).catch((e: Error) => {
      settled = true;
      return e.message;
    });
    const started = open.length;
    open[0](new Error("first failure"));
    await new Promise((r) => setImmediate(r));
    expect(settled).toBe(false);
    open.slice(1).forEach((end) => end(new Error("later failure")));
    expect(await result).toContain("first failure");
    expect(net.safeFetch).toHaveBeenCalledTimes(started);
  });

  it("stops an import whose files take too long overall", async () => {
    vi.useFakeTimers();
    net.safeFetch.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + BUNDLE_FETCH_DEADLINE_MS);
      return { status: 200, headers: {}, url: "", body: Buffer.from("x") };
    });
    await expect(fetchBundleFiles(manifest(20))).rejects.toThrow(/did not all arrive within 5 minutes/);
    expect(net.safeFetch.mock.calls.length).toBeLessThan(20);
  });
});

describe("bundle import brand check", () => {
  it("takes no slot and fetches nothing for a brand the caller cannot reach", async () => {
    const handler = importTool();
    net.get.mockResolvedValue({ brands: [{ id: "other" }] });
    for (let i = 0; i <= MAX_IMPORTS_TOTAL; i++) {
      expect(await errorOf(call(handler, `stranger-${i}`))).toBe("brand_not_accessible");
    }
    expect(net.safeFetch).not.toHaveBeenCalled();
  });

  it("uses the only reachable brand when none is named", async () => {
    found();
    net.postMultipart.mockResolvedValue({ landingPage: {}, report: {} });
    await runWithUserId("solo", () => importTool()({ files: manifest(1) }));
    const form = net.postMultipart.mock.calls[0][1] as FormData;
    expect(form.get("brandId")).toBe("b1");
  });
});

describe("bundle import waiting time", () => {
  const minute = 60_000;
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

  it("lets an ordinary failure retry at once twice, then asks to wait, doubling up to the maximum", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const handler = importTool();
    notFound();
    for (let i = 0; i <= FREE_FAILURES; i++) {
      expect(await errorOf(call(handler, "retrier"))).toBe("bundle_fetch_failed");
    }
    for (const wait of [FIRST_WAIT_MS, 2 * FIRST_WAIT_MS, 4 * FIRST_WAIT_MS, MAX_WAIT_MS, MAX_WAIT_MS]) {
      later(wait - minute);
      expect(await errorOf(call(handler, "retrier"))).toBe("bundle_import_busy");
      later(minute);
      expect(await errorOf(call(handler, "retrier"))).toBe("bundle_fetch_failed");
    }
  });

  it("asks to wait after the first timeout", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const handler = importTool();
    timeOut();
    expect(await errorOf(call(handler, "hanger"))).toBe("bundle_fetch_failed");
    const refused = JSON.parse((await call(handler, "hanger")).content[0].text);
    expect(refused.error).toBe("bundle_import_busy");
    expect(refused.message).toContain("retry in 2 minutes");
    expect(net.safeFetch).toHaveBeenCalledTimes(1);
  });

  it("asks to wait after an import that held its slot long, even a successful one", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const handler = importTool();
    net.postMultipart.mockResolvedValue({ landingPage: {}, report: {} });
    const importLasting = async (ms: number) => {
      net.safeFetch.mockImplementation(async () => {
        later(ms);
        return { status: 200, headers: {}, url: "", body: Buffer.from("x") };
      });
      return (await call(handler, "slow")).content[0].text;
    };
    expect(await importLasting(FREE_HOLD_MS)).toContain("landingPage");
    expect(await importLasting(4 * minute)).toContain("landingPage");
    expect(await importLasting(0)).toContain("bundle_import_busy");
    later(4 * WAIT_PER_HELD * minute - 1);
    expect(await importLasting(0)).toContain("bundle_import_busy");
    later(1);
    expect(await importLasting(0)).toContain("landingPage");
  });

  it("starts the free retries again after a success", async () => {
    const handler = importTool();
    net.postMultipart.mockResolvedValue({ landingPage: {}, report: {} });
    for (let round = 0; round < 2; round++) {
      notFound();
      for (let i = 0; i < FREE_FAILURES; i++) await call(handler, "mixed");
      found();
      expect((await call(handler, "mixed")).content[0].text).toContain("landingPage");
    }
  });
});
