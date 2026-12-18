import { describe, expect, it } from "vitest";
import { bodyHtmlToMarkdown, buildPasteKit } from "../src/tools/social-articles.js";
import { compactRewriteReport } from "../src/tools/medium-articles.js";

describe("bodyHtmlToMarkdown", () => {
  it("converts headings, lists, links and image markers", () => {
    const html =
      '<h2>Why</h2><p>Hello <strong>bold</strong> and <em>it</em> <a href="https://x.com/a">link</a>.</p>' +
      '<p data-image-marker="1"></p><ul><li>one</li><li>two</li></ul><ol><li>a</li><li>b</li></ol><blockquote><p>q</p></blockquote>';
    const md = bodyHtmlToMarkdown(html);
    expect(md).toContain("## Why");
    expect(md).toContain("Hello **bold** and *it* [link](https://x.com/a).");
    expect(md).toContain("[Image 1]");
    expect(md).toContain("- one\n- two");
    expect(md).toContain("1. a\n2. b");
    expect(md).toContain("> q");
    expect(md).not.toMatch(/<[a-z]/);
  });
});

describe("buildPasteKit", () => {
  it("returns title, markdown body, images, teaser and platform editor", () => {
    const kit = buildPasteKit({
      platform: "x",
      title: "T",
      subtitle: null,
      bodyHtml: '<p>hi</p><p data-image-marker="2"></p>',
      coverImage: { url: "https://c/img.png", alt: "cover" },
      inlineImages: [{ marker: 2, url: "https://c/2.png", alt: "two", caption: "cap" }],
      teaserPost: "go read",
    });
    expect(kit.bodyMarkdown).toBe("hi\n\n[Image 2]");
    expect(kit.coverImage?.url).toBe("https://c/img.png");
    expect(kit.inlineImages[0]).toEqual({ marker: 2, url: "https://c/2.png", alt: "two", caption: "cap" });
    expect(kit.editorUrl).toContain("x.com");
    expect(kit.teaserPost).toBe("go read");
  });

  it("lists empty slots as no image yet with their prompt", () => {
    const kit = buildPasteKit({
      platform: "linkedin",
      title: "T",
      bodyHtml: "<p>x</p>",
      coverImage: { marker: 0, url: null, alt: "c", prompt: "a cover" },
      inlineImages: [{ marker: 1, url: "https://c/1.png", alt: "one" }],
    });
    expect(kit.coverImage).toMatchObject({ url: null, status: "no image yet", prompt: "a cover" });
    expect(kit.imagesMissing).toEqual([0]);
  });
});

describe("bodyHtmlToMarkdown code", () => {
  it("fences pre/code blocks, keeps their blank lines and escapes, and backticks inline code", () => {
    const html = '<p>Run <code>pnpm i</code> now.</p><pre><code>if (a &lt; b) {\n\n\n  go("**x**");\n}</code></pre><p>after</p>';
    const md = bodyHtmlToMarkdown(html);
    expect(md).toContain("Run `pnpm i` now.");
    expect(md).toContain('```\nif (a < b) {\n\n\n  go("**x**");\n}\n```');
    expect(md.endsWith("after")).toBe(true);
    expect(md).not.toMatch(/<[a-z]/);
  });
});

describe("medium paste kit", () => {
  const report = {
    version: "rewrite",
    mode: "light",
    wordsKept: 0.8765,
    passed: false,
    checks: [
      { id: "a", label: "No em dashes", status: "pass", detail: "" },
      { id: "b", label: "Has a CTA link", status: "fail", detail: "none found", source: "code" },
      { id: "c", label: "Product name", status: "needs_input", detail: "which product?", source: "judge" },
    ],
    titleOptions: [{ hook: "question", title: "Why?" }],
    tags: ["seo"],
    needsInput: ["Add a real number"],
    changes: ["Shorter opening"],
    coverIdea: "a desk",
    draft: null,
  };

  it("uses the Medium editor, Medium steps and a compact report", () => {
    const kit = buildPasteKit({ platform: "medium", title: "T", bodyHtml: "<p>x</p>", rewriteReport: report }) as any;
    expect(kit.editorUrl).toBe("https://medium.com/new-story");
    expect(kit.steps.join(" ")).toContain("Send");
    expect(kit.rewriteReport).toMatchObject({ version: "rewrite", mode: "light", wordsKept: 0.88, passed: false, tags: ["seo"], titleOptions: ["Why?"], needsInput: ["Add a real number"], changes: ["Shorter opening"] });
    expect(kit.rewriteReport.failedChecks).toEqual(["Has a CTA link: none found", "Product name: which product?"]);
  });

  it("leaves linkedin and x kits without a report", () => {
    expect("rewriteReport" in buildPasteKit({ platform: "linkedin", title: "T", bodyHtml: "" })).toBe(false);
  });

  it("compactRewriteReport tolerates null", () => {
    expect(compactRewriteReport(null)).toBeNull();
  });
});
