import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { mediumSendUrl } from "../links.js";
import { apiPath } from "../apiPath.js";

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

const asRecord = (v: unknown): Record<string, unknown> =>
  v != null && typeof v === "object" ? (v as Record<string, unknown>) : {};

export const MEDIUM_EDITOR_URL = "https://medium.com/new-story";

const text = (body: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }] });

/** rewriteReport as a compact block: what the user needs to review a Medium version. */
export function compactRewriteReport(report: unknown) {
  if (report == null || typeof report !== "object") return null;
  const r = asRecord(report);
  const checks = (Array.isArray(r.checks) ? r.checks : []).map(asRecord);
  const failedChecks = checks
    .filter((c) => c.status === "fail" || c.status === "needs_input")
    .map((c) => `${String(c.label ?? c.id ?? "check")}${c.detail ? `: ${String(c.detail)}` : ""}`);
  const titleOptions = (Array.isArray(r.titleOptions) ? r.titleOptions : []).map((t) => {
    const o = asRecord(t);
    return typeof t === "string" ? t : String(o.title ?? "");
  }).filter(Boolean);
  return {
    version: r.version ?? null,
    mode: r.mode ?? null,
    wordsKept: typeof r.wordsKept === "number" ? Math.round(r.wordsKept * 100) / 100 : null,
    passed: r.passed ?? null,
    failedChecks,
    titleOptions,
    tags: Array.isArray(r.tags) ? r.tags : [],
    needsInput: Array.isArray(r.needsInput) ? r.needsInput : [],
    changes: Array.isArray(r.changes) ? r.changes : [],
    coverIdea: r.coverIdea ?? "",
    draft: r.draft ?? null,
  };
}

export const MEDIUM_STEPS = [
  "Medium has no publishing API for new stories. Open https://medium.com/new-story (editorUrl) in the account you publish from.",
  "Easiest: have the user press Send in the PostKing browser extension (popup, Medium tab) or on the article's page in PostKing. It makes the Medium draft for them: the live article is imported (so Medium keeps the original as canonical link) and, for a rewrite, the text is swapped for this version. An article that is not published yet goes in as a new story with no link back.",
  "By hand instead: paste the title, subtitle and body (bodyMarkdown has [Image N] markers). Medium does not format pasted Markdown, so use 'Copy for Medium' on the article's page in PostKing (dashboardUrl from send_to_medium), which copies formatted text. Upload the cover, then each inline image at its marker.",
  "Set the story's canonical link to the blog article's public URL (Medium story settings > Advanced) so the original keeps its ranking. Add the tags from rewriteReport.tags (Medium allows 5).",
  "Review the draft and publish it on Medium yourself, then call update_social_article with publishedUrl.",
];

type Row = Record<string, unknown>;

function newestFirst(rows: Row[]): Row[] {
  return [...rows].sort((a, b) => Date.parse(String(b.createdAt ?? 0)) - Date.parse(String(a.createdAt ?? 0)));
}

export function registerMediumArticleTools(server: McpServer) {
  server.tool(
    "rewrite_for_medium",
    [
      "Make a Medium version of an existing blog article, in the background. mode 'light' (default) keeps the author's wording and only edits the title, subtitle, opening, typos, anything Medium cannot show, and the ending. mode 'full' rewrites everything.",
      "It runs the anti-slop pass on what it writes. It costs credits like generate_social_article (text only, reserved up front, refunded if it fails). The blog article itself is never changed.",
      "Async: returns { articleId, operationId }. Poll get_job(operationId, wait: true) until 'completed', then review the result with the user via get_social_article (it shows the rewrite report: title options, tags, what needs the author's input, changes, words kept, failed checks). Do not resubmit while it runs: a second request returns the running one.",
      "Then call send_to_medium to queue it for the PostKing extension. Nothing reaches Medium until the user presses Send there.",
    ].join(" "),
    {
      sourceBlogArticleId: z.string().min(1).describe("Blog article id (list_blogs). It does not have to be published; without a public URL Medium just cannot link back to it."),
      mode: z.enum(["light", "full"]).optional().describe("light (default): edit the author's text lightly. full: rewrite everything."),
      instructions: z.string().optional().describe("Extra direction for the rewrite, e.g. a product to mention or a tone."),
      brandId: brandOpt,
    },
    async ({ brandId, ...rest }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<any>(apiPath`/api/agent/v1/brands/${id}/social-articles/medium`, { ...rest, version: "rewrite" });
      const article = data?.article ?? null;
      return text({
        articleId: article?.id ?? null,
        operationId: data?.operationId ?? article?.operationId ?? null,
        status: article?.status ?? "generating",
        note: "Async. Poll get_job(operationId, wait: true) until state is 'completed' (or 'failed'), then call get_social_article to review it with the user. Do not resubmit while it is running.",
      });
    }
  );

  server.tool(
    "send_to_medium",
    [
      "Queue a Medium version for sending. Pass exactly one of articleId (an existing Medium version) or sourceBlogArticleId (a blog article).",
      "With sourceBlogArticleId: version 'as_is' (free) creates a Medium version that imports the blog article unchanged; version 'rewrite' (default) uses the newest draft or ready rewrite for that blog, or tells you to call rewrite_for_medium first (this tool never starts a paid rewrite). With articleId the version is simply marked ready.",
      "IMPORTANT: this does NOT create anything in Medium. The draft does not exist in Medium until the user presses Send in the PostKing browser extension (popup, Medium tab) or on the article's page in PostKing, in a browser logged in to Medium. An agent cannot drive the user's browser. Nothing is ever published automatically: the extension only makes a draft and the user publishes it on Medium.",
      "Returns the dashboard link. The blog article does not have to be published: without a public https URL the draft is a new story with no canonical link back to the blog (the result warns about it).",
    ].join(" "),
    {
      articleId: z.string().optional().describe("Medium version id (from rewrite_for_medium or list_social_articles with platform medium)."),
      sourceBlogArticleId: z.string().optional().describe("Blog article id (list_blogs)."),
      version: z.enum(["rewrite", "as_is"]).optional().describe("With sourceBlogArticleId only. rewrite (default): use the newest existing rewrite. as_is: send the blog article unchanged (free)."),
      brandId: brandOpt,
    },
    async ({ articleId, sourceBlogArticleId, version, brandId }) => {
      if ((articleId ? 1 : 0) + (sourceBlogArticleId ? 1 : 0) !== 1) {
        throw new Error("Pass exactly one of articleId or sourceBlogArticleId.");
      }
      const id = requireBrandId(brandId);
      let article: Row;

      if (sourceBlogArticleId && (version ?? "rewrite") === "as_is") {
        const data = await api.post<any>(apiPath`/api/agent/v1/brands/${id}/social-articles/medium`, { sourceBlogArticleId, version: "as_is" });
        article = asRecord(data?.article ?? data);
      } else if (sourceBlogArticleId) {
        const data = await api.get<any>(apiPath`/api/agent/v1/brands/${id}/social-articles?platform=medium&sourceBlogArticleId=${sourceBlogArticleId}`);
        const rows = (Array.isArray(data?.articles) ? data.articles : []).map(asRecord);
        const rewrites = newestFirst(rows.filter((r: Row) => asRecord(r.rewriteReport).version === "rewrite" && (r.status === "draft" || r.status === "ready")));
        if (!rewrites.length) {
          return text({
            sent: false,
            nextStep: `There is no finished rewrite for blog article ${sourceBlogArticleId}. Call rewrite_for_medium({ sourceBlogArticleId }) first (it costs credits, so ask the user), review it with get_social_article, then call send_to_medium with the articleId. For the unchanged article use version "as_is" (free).`,
          });
        }
        article = rewrites[0];
        if (article.status !== "ready") {
          const patched = await api.patch<any>(apiPath`/api/agent/v1/brands/${id}/social-articles/${String(article.id ?? "")}`, { status: "ready" });
          article = asRecord(patched?.article ?? patched);
        }
      } else {
        if (!articleId) throw new Error("Provide articleId (or sourceBlogArticleId).");
        const patched = await api.patch<any>(apiPath`/api/agent/v1/brands/${id}/social-articles/${articleId}`, { status: "ready" });
        article = asRecord(patched?.article ?? patched);
      }

      const warnings: string[] = [];
      const idOfArticle = String(article.id ?? articleId ?? "");
      try {
        const payload = asRecord(await api.get<any>(apiPath`/api/agent/v1/brands/${id}/social-articles/${idOfArticle}/medium-draft`));
        if (payload.liveUrl == null) {
          warnings.push("The blog article is not published yet, so the Medium draft cannot link back to it (no canonical link). It can still be sent. Tell the user.");
        }
      } catch (e) {
        warnings.push(`Could not check whether the blog article is public (${e instanceof Error ? e.message : String(e)}).`);
      }
      const report = asRecord(article.rewriteReport);
      return text({
        sent: false,
        queued: true,
        article: { id: idOfArticle, platform: article.platform ?? "medium", title: article.title ?? null, status: article.status ?? "ready", version: report.version ?? null },
        dashboardUrl: mediumSendUrl(id, idOfArticle),
        ...(warnings.length ? { warnings } : {}),
        note: "Marked ready. The draft does NOT exist in Medium yet: the user has to press Send in the PostKing browser extension (popup, Medium tab) or on that PostKing page, in a browser logged in to Medium. Nothing is published automatically; the extension only creates a draft and the user publishes it on Medium.",
      });
    }
  );
}
