import { describe, expect, it } from "vitest";
import { lpDraftHeader } from "../src/tools/lp.js";

describe("lpDraftHeader", () => {
  it("reads versionId/status/previewUrl from _meta and slug from input", () => {
    const h = lpDraftHeader("home", {
      content: { hero: {} },
      config: { pageName: "Home" },
      _meta: { versionId: 7, status: "DRAFT", previewUrl: "https://x/p", isDraft: true },
    });
    expect(h).toEqual({ slug: "home", versionId: 7, status: "DRAFT", name: "Home", previewUrl: "https://x/p" });
  });

  it("omits undefined fields", () => {
    expect(lpDraftHeader("a", {})).toEqual({ slug: "a" });
  });
});

import { staleApplyHint } from "../src/tools/lp.js";

describe("staleApplyHint", () => {
  it("offers the free re-run when the server says it is available", () => {
    const hint = staleApplyHint(true, "sess_9");
    expect(hint).toContain('rerunOfSessionId="sess_9"');
    expect(hint).toContain("free");
  });

  it("says a new edit is needed when no re-run is available", () => {
    const hint = staleApplyHint(false, "sess_9");
    expect(hint).not.toContain("rerunOfSessionId=");
    expect(hint).toContain("new edit");
    expect(staleApplyHint(true)).toContain("new edit");
  });
});
