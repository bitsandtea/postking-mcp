import { beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../src/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/client.js")>()),
  api,
}));
vi.mock("../src/state.js", () => ({ requireBrandId: (b?: string) => b ?? "brand1" }));

import { registerSearchGoogleAiTool } from "../src/tools/search-google-ai.js";

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;

function tool(): Handler {
  let handler!: Handler;
  registerSearchGoogleAiTool({
    tool: (_n: string, _d: string, _s: unknown, h: Handler) => {
      handler = h;
    },
  } as unknown as McpServer);
  return handler;
}

const pages = Array.from({ length: 8 }, (_, i) => ({
  page: `https://x.com/p${i}`, contentAssetId: null, aiImpressions: 100 - i, aiClicks: 5, aiCtr: 0.05123456,
  classicImpressions: 900, classicClicks: 40, aiShare: 0.1, aiImpressionsDelta: 3, classicClicksDelta: null,
}));
const raw = {
  hasData: true, dataFloor: "2026-05-18", windowClampedToFloor: false, window: { from: "2026-11-13" },
  totals: { ai: { clicks: 10, impressions: 200, ctr: 0.05 }, classic: { clicks: 90, impressions: 1800, ctr: 0.05 }, aiShareOfImpressions: 0.1 },
  previousTotals: { ai: { clicks: 0, impressions: 0, ctr: 0 }, classic: { clicks: 0, impressions: 0, ctr: 0 }, aiShareOfImpressions: 0 },
  previousComparable: false,
  timeseries: [{ date: "2026-12-01", aiClicks: 1, aiImpressions: 10, classicClicks: 2, classicImpressions: 20 }, { date: "2026-12-03", aiClicks: 2, aiImpressions: 5, classicClicks: 1, classicImpressions: 4 }],
  bySurface: [{ surface: "search", clicks: 10, impressions: 200, ctr: 0.05 }],
  topPages: pages,
  probe: { probeCitedPages: 4, gscAiPages: 8, both: 2, probeOnly: 2, gscOnly: 6, agreement: 0.2, samples: { both: [], probeOnly: [], gscOnly: [] } },
};

describe("search_google_ai", () => {
  beforeEach(() => api.get.mockReset());

  it("calls the agent route and shapes short detail", async () => {
    api.get.mockResolvedValue(raw);
    const out = JSON.parse((await tool()({ days: 28, limit: 25, detail: "short" })).content[0].text);
    expect(api.get).toHaveBeenCalledWith("/api/agent/v1/brands/brand1/search-performance/google-ai?days=28&limit=25");
    expect(out.topPages).toHaveLength(5);
    expect(out.topPagesTotal).toBe(8);
    expect(out.timeseries).toBeUndefined();
    expect(out.probe.samples).toBeUndefined();
    expect(out.totals.aiShareOfImpressions).toBe(0.1);
  });

  it("buckets a weekly series at medium detail", async () => {
    api.get.mockResolvedValue(raw);
    const out = JSON.parse((await tool()({ days: 28, limit: 25, detail: "medium" })).content[0].text);
    expect(out.timeseriesWeekly).toEqual([{ date: "2026-11-30", aiClicks: 3, aiImpressions: 15, classicClicks: 3, classicImpressions: 24 }]);
    expect(out.topPages).toHaveLength(8);
  });

  it("explains an empty brand", async () => {
    api.get.mockResolvedValue({ ...raw, hasData: false, topPages: [] });
    const out = JSON.parse((await tool()({ days: 7, limit: 5, detail: "short" })).content[0].text);
    expect(out.note).toMatch(/No Google AI/);
  });
});
