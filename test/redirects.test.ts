import { beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), put: vi.fn() }));
vi.mock("../src/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/client.js")>()),
  api,
}));

import { registerRedirectTools } from "../src/tools/redirects.js";
import { registerBlogTools } from "../src/tools/blog.js";
import { registerBlogCtaTools } from "../src/tools/blog-ctas.js";
import { registerLpTools } from "../src/tools/lp.js";

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;

function tool(register: (s: McpServer) => void, name: string): Handler {
  const tools = new Map<string, Handler>();
  register({
    tool: (n: string, _d: string, _s: unknown, h: Handler) => {
      tools.set(n, h);
    },
  } as unknown as McpServer);
  return tools.get(name)!;
}

const redirect = { id: "r1", source: "/blog/old", target: "/blog/new", status: 301, origin: "delete", suggested: true };

describe("feature 163 redirects + indexing params", () => {
  beforeEach(() => {
    Object.values(api).forEach((m) => m.mockReset());
  });

  it("redirect_create posts source/target/status", async () => {
    api.post.mockResolvedValue({ redirect });
    const res = await tool(registerRedirectTools, "redirect_create")({ brandId: "b", source: "/a", target: "/b", status: 302 });
    expect(api.post).toHaveBeenCalledWith("/api/agent/v1/brands/b/redirects", { source: "/a", target: "/b", status: 302 });
    expect(res.content[0].text).toContain("301 /blog/old -> /blog/new");
  });

  it("redirect_create requires target unless 410", async () => {
    await expect(tool(registerRedirectTools, "redirect_create")({ brandId: "b", source: "/a" })).rejects.toThrow(/target/);
    api.post.mockResolvedValue({ redirect: { ...redirect, status: 410, target: null } });
    await tool(registerRedirectTools, "redirect_create")({ brandId: "b", source: "/a", status: 410 });
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it("redirect_list builds the query and returns nextCursor", async () => {
    api.get.mockResolvedValue({ redirects: [redirect], nextCursor: "c2" });
    const res = await tool(registerRedirectTools, "redirect_list")({ brandId: "b", limit: 10, contentType: "article", contentId: "x" });
    const url = new URL(api.get.mock.calls[0][0] as string, "https://x");
    expect(url.pathname).toBe("/api/agent/v1/brands/b/redirects");
    expect(url.searchParams.get("contentType")).toBe("article");
    expect(url.searchParams.get("limit")).toBe("10");
    expect(JSON.parse(res.content[0].text)).toMatchObject({ count: 1, nextCursor: "c2" });
  });

  it("redirect_delete calls DELETE", async () => {
    api.delete.mockResolvedValue({ deleted: true });
    await tool(registerRedirectTools, "redirect_delete")({ brandId: "b", redirectId: "r1" });
    expect(api.delete).toHaveBeenCalledWith("/api/agent/v1/brands/b/redirects/r1");
  });

  it("delete_blog_article sends redirectTo as a query param and reports the redirect", async () => {
    api.delete.mockResolvedValue({ deleted: true, redirect });
    const res = await tool(registerBlogTools, "delete_blog_article")({ brandId: "b", articleId: "a1", redirectTo: "/blog/new" });
    expect(api.delete).toHaveBeenCalledWith("/api/agent/v1/brands/b/blogs/a1?redirectTo=%2Fblog%2Fnew");
    expect(res.content[0].text).toContain("/blog/old -> /blog/new");
  });

  it("delete_blog_article omits the query when redirectTo is unset", async () => {
    api.delete.mockResolvedValue({});
    await tool(registerBlogTools, "delete_blog_article")({ brandId: "b", articleId: "a1" });
    expect(api.delete).toHaveBeenCalledWith("/api/agent/v1/brands/b/blogs/a1");
  });

  it("update_blog_article forwards redirectTo/robots/linkRel and surfaces redirect", async () => {
    api.patch.mockResolvedValue({ blog: { id: "a1", status: "draft" }, redirect });
    const linkRel = [{ domain: "x.com", rel: ["nofollow"] }];
    const res = await tool(registerBlogTools, "update_blog_article")({
      brandId: "b",
      articleId: "a1",
      status: "draft",
      redirectTo: "gone",
      robots: "noindex,follow",
      linkRel,
    });
    expect(api.patch.mock.calls[0][1]).toMatchObject({ redirectTo: "gone", robots: "noindex,follow", linkRel });
    expect(JSON.parse(res.content[0].text).redirect).toMatchObject({ id: "r1" });
  });

  it("blog_cta_add carries rel into the PATCHed ctas", async () => {
    api.get.mockResolvedValue({ blog: { id: "a1", ctas: [] } });
    api.patch.mockResolvedValue({ blog: { id: "a1", ctas: [] } });
    await tool(registerBlogCtaTools, "blog_cta_add")({
      brandId: "b",
      articleId: "a1",
      url: "https://x.com",
      label: "go",
      headline: "h",
      body: "b",
      anchor: { type: "end" },
      rel: ["sponsored"],
    });
    expect((api.patch.mock.calls[0][1] as any).ctas[0].rel).toEqual(["sponsored"]);
  });

  it("blog_cta_update accepts rel alone", async () => {
    api.get.mockResolvedValue({ blog: { id: "a1", ctas: [{ id: "c1", anchor: { type: "end" }, ctaHref: "u" }] } });
    api.patch.mockResolvedValue({ blog: { id: "a1", ctas: [] } });
    await tool(registerBlogCtaTools, "blog_cta_update")({ brandId: "b", articleId: "a1", ctaId: "c1", rel: ["ugc"] });
    expect((api.patch.mock.calls[0][1] as any).ctas[0].rel).toEqual(["ugc"]);
  });

  it("delete_landing_page / delete_side_page send redirectTo", async () => {
    api.delete.mockResolvedValue({ redirect: null });
    await tool(registerLpTools, "delete_landing_page")({ slug: "lp", confirm: true, redirectTo: "gone" });
    expect(api.delete).toHaveBeenCalledWith("/api/agent/v1/landing-pages/lp?redirectTo=gone");
    await tool(registerLpTools, "delete_side_page")({ slug: "lp", sideKey: "pricing", confirm: true, redirectTo: "none" });
    expect(api.delete.mock.calls[1][0]).toContain("?redirectTo=none");
  });

  it("set_side_page_state sends redirectTo on unpublish", async () => {
    api.post.mockResolvedValue({ publishedVersionId: "v1", redirect });
    const res = await tool(registerLpTools, "set_side_page_state")({ slug: "lp", sideKey: "pricing", published: false, redirectTo: "/" });
    expect(api.post.mock.calls[0][1]).toEqual({ published: false, redirectTo: "/" });
    expect(res.content[0].text).toContain("Redirect: 301");
  });

  it("edit_side_page and edit_landing_page forward robots", async () => {
    api.patch.mockResolvedValue({});
    await tool(registerLpTools, "edit_side_page")({ slug: "lp", sideKey: "p", robots: "noindex,nofollow", redirectTo: "none" });
    expect(api.patch.mock.calls[0][1]).toMatchObject({ robots: "noindex,nofollow", redirectTo: "none" });
    await tool(registerLpTools, "edit_landing_page")({ slug: "lp", robots: "noindex,follow" });
    expect(api.patch.mock.calls[1][1]).toMatchObject({ robots: "noindex,follow" });
  });
});
