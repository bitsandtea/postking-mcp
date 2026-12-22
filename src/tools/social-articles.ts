import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { detailParam, projectList, type Projector } from "../detail.js";
import { languageParam } from "../languages.js";
import { compactRewriteReport, MEDIUM_EDITOR_URL, MEDIUM_STEPS, registerMediumArticleTools } from "./medium-articles.js";
import { apiPath, apiQuery } from "../apiPath.js";

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

const platformEnum = z.enum(["linkedin", "x"]);
/** Read/update tools also cover Medium versions (made by rewrite_for_medium / send_to_medium). */
const anyPlatformEnum = z.enum(["linkedin", "x", "medium"]);
const statusEnum = z.enum(["generating", "draft", "ready", "published", "failed"]);

const imageRefShape = {
  assetId: z.string().min(1).nullable().optional().describe("Image asset id from list_assets. Null/omitted keeps the existing slot (only alt/caption change)."),
  alt: z.string().optional(),
  caption: z.string().optional(),
  prompt: z.string().optional().describe("Stored generation prompt; blank keeps current."),
};

type Img = { marker?: number; url?: string | null; alt?: string; caption?: string; prompt?: string | null } | null | undefined;

/** Converts the article's constrained HTML (h2,h3,p,strong,em,ul,ol,li,blockquote,a,br + image placeholders) to markdown. */
export function bodyHtmlToMarkdown(html: string): string {
  let out = html ?? "";
  // Code first, kept aside so the passes below (and the blank-line squeeze) cannot touch it.
  const code: string[] = [];
  const stash = (md: string) => `\u0000CODE${code.push(md) - 1}\u0000`;
  const unescapeHtml = (t: string) => t.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  out = out.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner) => {
    const body = unescapeHtml(String(inner).replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")).replace(/^\n+|\n+$/g, "");
    return `\n\n${stash("```\n" + body + "\n```")}\n\n`;
  });
  out = out.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner) => stash("`" + unescapeHtml(String(inner).replace(/<[^>]+>/g, "")) + "`"));
  out = out.replace(/<p[^>]*data-image-marker="(\d+)"[^>]*>\s*<\/p>/gi, (_m, n) => `\n\n[Image ${n}]\n\n`);
  out = out.replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, (_m, t) => `\n\n## ${t}\n\n`);
  out = out.replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, (_m, t) => `\n\n### ${t}\n\n`);
  out = out.replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, t) =>
    "\n\n" + String(t).replace(/<\/?p[^>]*>/gi, "").trim().split("\n").map((l: string) => `> ${l}`).join("\n") + "\n\n"
  );
  out = out.replace(/<ol[^>]*>([\s\S]*?)<\/ol>/gi, (_m, inner) => {
    let i = 0;
    return "\n\n" + String(inner).replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_x, t) => `${++i}. ${String(t).trim()}\n`) + "\n";
  });
  out = out.replace(/<ul[^>]*>([\s\S]*?)<\/ul>/gi, (_m, inner) =>
    "\n\n" + String(inner).replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_x, t) => `- ${String(t).trim()}\n`) + "\n"
  );
  out = out.replace(/<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href, t) => `[${t}](${href})`);
  out = out.replace(/<(strong|b)>([\s\S]*?)<\/\1>/gi, "**$2**");
  out = out.replace(/<(em|i)>([\s\S]*?)<\/\1>/gi, "*$2*");
  out = out.replace(/<br\s*\/?>/gi, "\n");
  out = out.replace(/<\/p>/gi, "\n\n").replace(/<p[^>]*>/gi, "");
  out = out.replace(/<[^>]+>/g, "");
  out = out.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  out = out.replace(/\n{3,}/g, "\n\n").trim();
  return out.replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => code[Number(i)] ?? "");
}

const asRecord = (v: unknown): Record<string, unknown> =>
  v != null && typeof v === "object" ? (v as Record<string, unknown>) : {};

/** An image slot in the kit: filled slots carry the url; empty ones say so and keep their prompt. */
function slotKit(i: NonNullable<Img>) {
  return i.url
    ? { marker: i.marker, url: i.url, alt: i.alt, caption: i.caption }
    : { marker: i.marker, url: null, status: "no image yet", prompt: i.prompt ?? null, alt: i.alt, caption: i.caption };
}

/** Builds the copy-and-paste kit returned by get_social_article. */
export function buildPasteKit(article: Record<string, unknown>) {
  const bodyHtml = typeof article.bodyHtml === "string" ? article.bodyHtml : "";
  const cover = (article.coverImage ?? null) as Img;
  const inline = (Array.isArray(article.inlineImages) ? article.inlineImages : []) as NonNullable<Img>[];
  const platform = article.platform === "x" ? "x" : article.platform === "medium" ? "medium" : "linkedin";
  const medium = platform === "medium";
  return {
    title: article.title ?? null,
    subtitle: article.subtitle ?? null,
    bodyHtml,
    bodyMarkdown: bodyHtmlToMarkdown(bodyHtml),
    coverImage: cover ? slotKit(cover) : null,
    inlineImages: inline.map((i) => slotKit(i)),
    imagesMissing: [cover, ...inline].filter((i): i is NonNullable<Img> => !!i && !i.url).map((i) => i.marker ?? 0),
    teaserPost: article.teaserPost ?? null,
    editorUrl: medium ? MEDIUM_EDITOR_URL : platform === "x" ? "https://x.com/compose/articles" : "https://www.linkedin.com/article/new/",
    ...(medium ? { rewriteReport: compactRewriteReport(article.rewriteReport) } : {}),
    steps: medium
      ? MEDIUM_STEPS
      : [
          `Open the ${platform === "x" ? "X Articles" : "LinkedIn article"} editor.`,
          "Paste the title, subtitle and body (bodyMarkdown has [Image N] markers where images go).",
          "Upload the cover image, then upload each inline image at its [Image N] marker (download from the URLs). Slots with \"no image yet\" can be generated in the PostKing dashboard, filled with a brand asset via update_social_article, or skipped.",
          "Publish, then share the teaserPost. On X the teaserPost is the caption for the article (max 256 characters).",
          "Call update_social_article with publishedUrl set to the live URL.",
        ],
  };
}

function mediumSummary(report: unknown) {
  const r = compactRewriteReport(report);
  return r ? { version: r.version, mode: r.mode, passed: r.passed, wordsKept: r.wordsKept, sentToMedium: !!r.draft } : null;
}

const listProj: Projector<Record<string, unknown>> = {
  short: (a) => ({ id: a.id, platform: a.platform, title: a.title, status: a.status }),
  medium: (a) => ({
    id: a.id,
    platform: a.platform,
    title: a.title,
    status: a.status,
    wordCount: a.wordCount,
    targetKeyword: a.targetKeyword ?? null,
    publishedUrl: a.publishedUrl ?? null,
    createdAt: a.createdAt,
    metrics: a.metrics ?? null,
    ...(a.platform === "medium" ? { sourceBlogArticleId: a.sourceBlogArticleId ?? null, medium: mediumSummary(a.rewriteReport) } : {}),
  }),
};

export function registerSocialArticleTools(server: McpServer) {
  // ── Generate (async) ──────────────────────────────────────────────────────
  server.tool(
    "generate_social_article",
    "Write a new long-form LinkedIn (Pulse) or X article in that platform's style. Text only, 25 credits; returns a cover slot and inline image slots, empty. LinkedIn: 1,200-2,500 words, expert voice, indexed by Google and AI answer engines. X: 800-2,000 words, punchy, reach-oriented, not reliably indexed.\nSource: topic, seoBriefId or sourceBlogArticleId. A blog is research input only; never paste a blog verbatim into LinkedIn.\nNo publishing API: get_social_article returns title, body, image URLs and a teaser post; the user pastes them in, then call update_social_article with publishedUrl. For images, use the PostKing dashboard or existing assets via update_social_article (coverImage / inlineImages, free).\nAsync: returns articleId and operationId; poll get_job(operationId, wait: true), then get_social_article.",
    {
      platform: platformEnum.describe(""),
      topic: z.string().min(1).optional().describe("Required unless sourceBlogArticleId or seoBriefId is given."),
      sourceBlogArticleId: z.string().optional().describe("From list_blogs. Research input only (facts, citations), not rewritten."),
      seoBriefId: z.string().optional().describe("From seo_list_briefs. Its keyword and outline guide the article."),
      targetKeyword: z.string().optional().describe("LinkedIn only: front-loaded in the title (becomes the URL slug)."),
      voiceProfileId: z.string().optional().describe("From list_voices."),
      imageCount: z.number().int().min(2).max(5).optional().describe("Inline image slots (default 3), plus a cover. Images cost 30 credits each when generated."),
      language: languageParam("Output language. Omit for the brand's language."),
      brandId: brandOpt,
    },
    async ({ brandId, ...body }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<any>(apiPath`/api/agent/v1/brands/${id}/social-articles`, body);
      const article = data?.article ?? null;
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            articleId: article?.id ?? null,
            operationId: data?.operationId ?? article?.operationId ?? null,
            status: article?.status ?? "generating",
            note: "Generation is async. Poll get_job(operationId, wait: true) until state is 'completed' (or 'failed'), then call get_social_article to read the paste kit. Do not resubmit while it is running.",
          }, null, 2),
        }],
      };
    }
  );

  // ── Get (with paste kit) ──────────────────────────────────────────────────
  server.tool(
    "get_social_article",
    "Get a LinkedIn/X/Medium article plus a paste kit (title, subtitle, bodyHtml, bodyMarkdown with [Image N] markers, image URLs with alt/caption, teaser post, editor URL). No publishing API: have the user paste it into the LinkedIn/X editor, then call update_social_article with publishedUrl once live. If status is 'generating', poll get_job with the article's operationId; 'failed' carries error. Medium versions (from rewrite_for_medium or send_to_medium) add rewriteReport (title options, tags, needed author input, changes, words kept, failed checks): review with the user before send_to_medium. Medium editor: https://medium.com/new-story; the user presses Send in the PostKing extension to make the draft.",
    {
      articleId: z.string(),
      brandId: brandOpt,
    },
    async ({ articleId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<any>(apiPath`/api/agent/v1/brands/${id}/social-articles/${articleId}`);
      const article = asRecord(data?.article ?? data);
      const ready = article.status !== "generating" && article.status !== "failed";
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            article,
            pasteKit: ready ? buildPasteKit(article) : null,
            note: article.status === "generating"
              ? "Still generating. Poll get_job(operationId, wait: true), then call this again."
              : article.status === "failed"
                ? `Generation failed: ${String(article.error ?? "unknown error")}. Generate again.`
                : article.platform === "medium"
                ? "Review the rewriteReport with the user. To send: send_to_medium, then the user presses Send in the PostKing extension (it makes the Medium draft; nothing is published). Or paste by hand, then call update_social_article with publishedUrl."
                : "Have the user paste this into the editor, then call update_social_article with publishedUrl.",
          }, null, 2),
        }],
      };
    }
  );

  // ── List ──────────────────────────────────────────────────────────────────
  server.tool(
    "list_social_articles",
    "List LinkedIn/X/Medium long-form articles; medium = Medium versions of blog articles. Use get_social_article for the paste kit. detail full includes bodies. metrics is always null: views/reactions are not collected (not zero). Don't report performance from this tool.",
    {
      platform: anyPlatformEnum.optional().describe(""),
      status: statusEnum.optional().describe(""),
      sourceBlogArticleId: z.string().optional().describe("Only articles made from this blog article (list_blogs)."),
      detail: detailParam("short"),
      brandId: brandOpt,
    },
    async ({ platform, status, sourceBlogArticleId, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const qs = new URLSearchParams();
      if (platform) qs.set("platform", platform);
      if (status) qs.set("status", status);
      if (sourceBlogArticleId) qs.set("sourceBlogArticleId", sourceBlogArticleId);
      const q = qs.toString();
      const data = await api.get<any>(apiPath`/api/agent/v1/brands/${id}/social-articles${apiQuery(q)}`);
      const rows = (Array.isArray(data?.articles) ? data.articles : []) as Record<string, unknown>[];
      return { content: [{ type: "text" as const, text: JSON.stringify({ articles: projectList(detail, rows, listProj), count: rows.length, ...(typeof data?.metricsNote === "string" ? { metricsNote: data.metricsNote } : {}) }) }] };
    }
  );

  // ── Update ────────────────────────────────────────────────────────────────
  registerMediumArticleTools(server);

  server.tool(
    "update_social_article",
    "Edit a LinkedIn/X/Medium article, or record publication. After the user pastes it into LinkedIn/X, call with publishedUrl (marks it published). Medium versions: edit the same way and set status 'ready' (see send_to_medium; the PostKing extension makes the Medium draft). Free. Empty image slots can be filled with a brand asset here, or users generate images in the dashboard.",
    {
      articleId: z.string().describe("Social article ID"),
      title: z.string().min(1).optional(),
      subtitle: z.string().nullable().optional(),
      bodyHtml: z.string().optional().describe(`Only h2, h3, p, strong, em, ul, ol, li, blockquote, a, br (Medium also pre, code); other tags are stripped. Keep image placeholders as <p data-image-marker="N"></p>.`),
      teaserPost: z.string().nullable().optional().describe("Companion post sharing the article. On X it is the article's caption (max 256 chars, plain text)."),
      targetKeyword: z.string().nullable().optional(),
      publishedUrl: z.string().url().nullable().optional().describe("Live URL after pasting. Marks the article published."),
      status: z.enum(["draft", "ready", "published"]).optional(),
      coverImage: z.object(imageRefShape).nullable().optional().describe("Swap cover for a brand asset; null clears it."),
      inlineImages: z
        .array(z.object({ marker: z.number().int().min(1), ...imageRefShape }))
        .optional()
        .describe("Replaces the full inline image list. Every marker must exist as a placeholder in bodyHtml."),
      brandId: brandOpt,
    },
    async ({ articleId, brandId, ...patch }) => {
      const id = requireBrandId(brandId);
      const data = await api.patch<any>(apiPath`/api/agent/v1/brands/${id}/social-articles/${articleId}`, patch);
      const article = asRecord(data?.article ?? data);
      return { content: [{ type: "text" as const, text: JSON.stringify({ article: { id: article.id, platform: article.platform, title: article.title, status: article.status, publishedUrl: article.publishedUrl ?? null, wordCount: article.wordCount, ...(article.platform === "medium" ? { rewriteReport: compactRewriteReport(article.rewriteReport) } : {}) }, updated: true }, null, 2) }] };
    }
  );
}
