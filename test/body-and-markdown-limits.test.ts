import { describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { BodyError, readJsonBody, sendBodyError, type BodyDeadlines } from "../src/transports/body.js";
import { BodyBudget } from "../src/transports/bodyBudget.js";
import { bodyHtmlToMarkdown } from "../src/tools/htmlToMarkdown.js";
import { api } from "../src/client.js";
import { registerKnowledgeTools } from "../src/tools/knowledge.js";

const MiB = 1024 * 1024;

async function withBodyServer(deadlines: BodyDeadlines, run: (port: number, budget: BodyBudget) => Promise<void>) {
  const budget = new BodyBudget();
  const server = http.createServer(async (req, res) => {
    const lease = budget.open("u");
    res.once("close", () => lease.release());
    try {
      await readJsonBody(req, 16 * MiB, lease, deadlines);
      res.writeHead(200).end();
    } catch (err) {
      if (err instanceof BodyError) return sendBodyError(res, req, err);
      res.writeHead(500).end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    await run((server.address() as AddressInfo).port, budget);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

function open(port: number, declared: number) {
  const req = http.request({ host: "127.0.0.1", port, method: "POST", headers: { "content-length": String(declared) } });
  const status = new Promise<number>((resolve) => {
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", () => resolve(0));
  });
  req.flushHeaders();
  return { req, status };
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("request body budget", () => {
  it("charges only bytes that arrived, not the declared length", async () => {
    await withBodyServer({ idleMs: 5000, totalMs: 5000 }, async (port, budget) => {
      const { req } = open(port, 16 * MiB);
      await pause(100);
      expect(budget.heldBytes).toBe(0);
      req.write("[1234");
      await pause(100);
      expect(budget.heldBytes).toBe(5);
      req.destroy();
    });
  });

  it("refuses a body that stops arriving and frees what it held", async () => {
    await withBodyServer({ idleMs: 150, totalMs: 5000 }, async (port, budget) => {
      const { req, status } = open(port, 1000);
      req.write("[");
      expect(await status).toBe(408);
      await pause(50);
      expect(budget.heldBytes).toBe(0);
    });
  });

  it("refuses a body that trickles past the total deadline", async () => {
    await withBodyServer({ idleMs: 1000, totalMs: 250 }, async (port) => {
      const { req, status } = open(port, 1000);
      const trickle = setInterval(() => req.write(" "), 40);
      try {
        expect(await status).toBe(408);
      } finally {
        clearInterval(trickle);
      }
    });
  });
});

describe("markdown conversion of hostile stored HTML", () => {
  const hostile: [string, string][] = [
    ["paragraph openers in a link", `<a href="https://a.test/${"<p".repeat(100_000)}">x</a>`],
    ["heading openers in a link", `<a href="https://a.test/${"<h2>".repeat(50_000)}">x</a>`],
    ["unclosed wrappers", "<blockquote><ul><li><strong>".repeat(8_000)],
    ["unterminated tags", "<a ".repeat(70_000)],
    ["unterminated quotes", '<a href="'.repeat(22_000)],
    ["newlines in code", `<pre>${"\n".repeat(200_000)}x</pre>`],
    ["deep nesting", "<blockquote>x<br>".repeat(8_000) + "</blockquote>".repeat(8_000)],
  ];

  it.each(hostile)("finishes quickly: %s", (_name, html) => {
    const started = performance.now();
    bodyHtmlToMarkdown(html);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("body budget", () => {
  it("keeps room for ordinary calls while large bodies fill the rest", () => {
    const budget = new BodyBudget();
    const MiB = 1024 * 1024;
    let refused = 0;
    for (let i = 0; i < 6; i++) {
      try {
        budget.open(`user${i}`).grow(16 * MiB);
      } catch {
        refused++;
      }
    }
    expect(refused).toBe(1);
    expect(() => budget.open("someone-else").grow(64 * 1024)).not.toThrow();
  });

  it("keeps room for ordinary calls while a few users send many bodies of any size", () => {
    const KiB = 1024;
    for (const size of [1024 * KiB, 65 * KiB, 64 * KiB, 500]) {
      const budget = new BodyBudget();
      for (const user of ["a", "b", "c", "d", "e"]) {
        for (let i = 0; i < 2000; i++) {
          try {
            budget.open(user).grow(size);
          } catch {
            break;
          }
        }
      }
      expect(() => budget.open("someone-else").grow(500)).not.toThrow();
    }
  });

  it("always admits one ordinary call per account, even when others filled the reserve", () => {
    const budget = new BodyBudget();
    for (let user = 0; user < 40; user++) {
      for (let i = 0; i < 16; i++) {
        try {
          budget.open(`user${user}`).grow(64 * 1024);
        } catch {
          break;
        }
      }
    }
    const lease = budget.open("someone-else");
    expect(() => lease.grow(10 * 1024)).not.toThrow();
    expect(() => lease.grow(60 * 1024)).not.toThrow();
    expect(() => budget.open("someone-else").grow(1024)).toThrow();
  });

  it("moves a growing body out of the reserve and gives everything back", () => {
    const budget = new BodyBudget();
    const leases = Array.from({ length: 20 }, () => budget.open("u"));
    // Each passes through the reserve on its way: twenty at once would not fit there.
    for (const lease of leases) for (const kib of [30, 64, 100]) lease.grow(kib * 1024);
    expect(budget.heldBytes).toBe(20 * 100 * 1024);
    for (const lease of leases) {
      lease.release();
      lease.release();
    }
    expect(budget.heldBytes).toBe(0);
  });
});

describe("knowledge_create", () => {
  it("does not send an account-wide item to the API", async () => {
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>>();
    registerKnowledgeTools({ tool: (name: string, ...rest: unknown[]) => handlers.set(name, rest.at(-1) as never) } as never);
    const post = vi.spyOn(api, "post").mockResolvedValue({});
    const create = handlers.get("knowledge_create")!;

    const refused = await create({ name: "n", contentType: "text", content: "c", isGlobal: true, brandId: "b1" });
    expect(refused.isError).toBe(true);
    expect(post).not.toHaveBeenCalled();

    await create({ name: "n", contentType: "text", content: "c", isGlobal: false, brandId: "b1" });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1]).not.toHaveProperty("isGlobal");
    post.mockRestore();
  });
});
