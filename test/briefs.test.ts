import { describe, expect, it } from "vitest";
import { unwrapBrief } from "../src/tools/seo/briefs.js";

describe("unwrapBrief", () => {
  it("unwraps { brief } and passes bare rows through", () => {
    const row = { id: "b1" };
    expect(unwrapBrief({ brief: row })).toBe(row);
    expect(unwrapBrief(row)).toBe(row);
  });
});

import { getBriefProj } from "../src/tools/seo/briefs.js";

describe("getBriefProj on the wrapped API response", () => {
  const wrapped = {
    brief: {
      id: "b1",
      type: "landing",
      status: "drafted",
      title: "Hub",
      briefData: { targetUrl: "/for-x", sections: [1, 2] },
      roadmapItem: { title: "Roadmap T", cluster: { id: "c1", name: "Cluster A" } },
    },
  };
  it("short", () => {
    expect(getBriefProj.short(wrapped)).toEqual({ id: "b1", type: "landing", status: "drafted" });
  });
  it("medium", () => {
    expect(getBriefProj.medium(wrapped)).toEqual({
      id: "b1", type: "landing", status: "drafted", title: "Hub",
      clusterName: "Cluster A", briefSummary: "outline present", sidePageUrl: "/for-x", kind: null,
      truths: [], truthConflicts: [],
    });
  });
  it("medium includes compact truths + conflicts", () => {
    const withTruths = {
      ...wrapped,
      truths: [{ truthId: "t1", slug: "s", name: "N", reason: "r", contentHash: "h", snapshot: "x", status: "changed" }],
      truthConflicts: [{ truthIds: ["t1", "t2"], note: "n" }],
    };
    const out = getBriefProj.medium(withTruths) as Record<string, unknown>;
    expect(out.truths).toEqual([{ truthId: "t1", name: "N", reason: "r", status: "changed" }]);
    expect(out.truthConflicts).toEqual([{ truthIds: ["t1", "t2"], note: "n" }]);
  });
});

import { sidePageBriefSummary } from "../src/tools/seo/briefs.js";

describe("side_page brief summary (183)", () => {
  it("summarises a deep side_page brief", () => {
    expect(
      sidePageBriefSummary({
        briefType: "side_page",
        pageType: "how_to",
        keyword: "how to x",
        title: { h1: "How to X", seoTitle: "How to X" },
        targetKey: "how-to-x",
        targeting: { wordCountRange: [1800, 3000] },
        outline: { layout: "guide", steps: [{}, {}, {}, {}, {}] },
      })
    ).toBe("how_to side page: How to X (5 items, 1800-3000 words) → /how-to-x");
  });

  it("counts usecase job rows", () => {
    expect(
      sidePageBriefSummary({ briefType: "side_page", pageType: "use_case", keyword: "k", outline: { jobs: [{ rows: [1, 2] }, { rows: [1, 2, 3] }] } })
    ).toBe("use_case side page: k (5 items)");
  });

  it("ignores other brief shapes", () => {
    expect(sidePageBriefSummary({ title: "Blog" })).toBeNull();
    expect(sidePageBriefSummary(null)).toBeNull();
  });

  it("getBriefProj medium uses it", () => {
    const out = getBriefProj.medium({
      brief: { id: "b", type: "side_page", status: "pending_review", briefData: { briefType: "side_page", pageType: "feature", keyword: "k", outline: { rows: [1, 2, 3, 4] } } },
    }) as Record<string, unknown>;
    expect(out.briefSummary).toBe("feature side page: k (4 items)");
  });
});
