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
  it("suggests force only for section-model sessions", () => {
    expect(staleApplyHint(false)).toContain("force=true");
    expect(staleApplyHint(true)).not.toContain("force=true");
    expect(staleApplyHint(true)).toContain("vibe_edit_landing_page");
  });
});

describe("staleApplyHint rerun", () => {
  it("points a raw stale apply at the free rerun when a session id is offered", () => {
    const hint = staleApplyHint(true, "sess_9");
    expect(hint).toContain('rerunOfSessionId="sess_9"');
    expect(hint).toContain("free");
    expect(staleApplyHint(false, "sess_9")).toContain("force=true");
  });
});
