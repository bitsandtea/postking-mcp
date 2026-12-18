import { describe, expect, it } from "vitest";
import { shapeSearchPerformance } from "../src/tools/search-performance-shape.js";

const rows = (n: number, start = 0) =>
  Array.from({ length: n }, (_, i) => ({ query: `q${start + i}`, page: `/p${start + i}`, clicks: 1, impressions: 10, ctr: 0.1, avgPosition: 3 }));

const base = { days: 90, sections: ["queries", "pages"] as ("queries" | "pages")[], granularity: "week" as const, detail: "short" as const };

describe("shapeSearchPerformance paging", () => {
  it("uses the server totals, not the sliced array, for total/truncated", () => {
    const out = shapeSearchPerformance(
      { success: true, topQueries: rows(50), topPages: rows(10), topQueriesTotal: 300, topPagesTotal: 10 },
      { ...base, limit: 50, offset: 0 }
    );
    expect(out.queriesTotal).toBe(300);
    expect(out.pagesTotal).toBe(10);
    expect(out.total).toBe(310);
    expect(out.truncated).toBe(true);
    expect(out.nextOffset).toBe(50);
    expect(String(out.note)).toContain("Showing 1-50 of 300 queries. Call again with offset=50");
  });

  it("reports nextOffset null and not truncated on the last page", () => {
    const out = shapeSearchPerformance(
      { success: true, topQueries: rows(20, 280), topPages: [], topQueriesTotal: 300, topPagesTotal: 0 },
      { ...base, sections: ["queries"], limit: 50, offset: 280 }
    );
    expect(out.truncated).toBe(false);
    expect(out.nextOffset).toBeNull();
    expect(out.offset).toBe(280);
  });

  it("falls back to array lengths when an old server sends no totals", () => {
    const out = shapeSearchPerformance({ success: true, topQueries: rows(50) }, { ...base, sections: ["queries"], limit: 10 });
    expect(out.total).toBe(50);
    expect(out.truncated).toBe(true);
    expect(out.nextOffset).toBeUndefined();
  });
});
