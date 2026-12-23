import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api, ApiError } from "../client.js";
import { requireBrandId } from "../state.js";
import { linkRelParam, redirectNote, redirectToParam, robotsParam, extractRedirect, withRedirectTo } from "../redirect-shared.js";
import { detailParam, project, projectList, truncate, type Projector } from "../detail.js";
import { languageParam, SUPPORTED_LANGUAGE_CODES } from "../languages.js";
import { isCannibalizationGuardError, cannibalizationGuardResult } from "../cannibalizationGuard.js";
import { blogCtaEntryShape } from "./blog-ctas.js";
import { apiPath, apiQuery } from "../apiPath.js";
import { isoDateTime } from "../inputSchemas.js";

// LIST tools must never carry article bodies — full bodies overflow small MCP clients.
const HEAVY_ARTICLE_KEYS = ["postText", "postContent", "postContentHtml", "postContentHTML", "postContentMarkdown", "content", "body", "postBody", "bodyHtml"];
function stripHeavy(a: Record<string, unknown>): Record<string, unknown> {
  const c = { ...a };
  for (const k of HEAVY_ARTICLE_KEYS) delete c[k];
  return c;
}

/**
 * Projects an article's CTA state for read-back. `ctas[]` is the column the
 * dashboard editor and the renderer actually read; `sidePageInfo` is the
 * legacy single-CTA mirror the server keeps in sync with it. Both are
 * surfaced so a caller can verify what a `cta`/`sidePageInfo` write landed
 * on instead of having to trust a bare 200.
 */
function projectCtas(a: any) {
  const ctas = Array.isArray(a?.ctas) ? a.ctas : [];
  const spi = a?.sidePageInfo && typeof a.sidePageInfo === "object" ? a.sidePageInfo : null;
  return {
    ctas: ctas.map((c: any) => ({
      id: c?.id,
      anchor: c?.anchor,
      url: c?.ctaHref ?? null,
      label: c?.ctaButtonText ?? null,
      headline: c?.header ?? null,
      body: c?.ctaText ?? null,
      sidePageId: c?.sidePageId ?? null,
      slug: c?.slug ?? null,
      source: c?.ctaSource ?? null,
      style: c?.style ?? "strong",
    })),
    ctaCount: ctas.length,
    sidePageInfo: spi
      ? {
          id: spi.id ?? null,
          slug: spi.slug ?? null,
          headline: spi.header ?? null,
          body: spi.ctaText ?? null,
          label: spi.ctaButtonText ?? null,
          url: spi.ctaHref ?? null,
          source: spi.ctaSource ?? null,
        }
      : null,
  };
}

function slimArticle(a: any) {
  return {
    id: a.id,
    title: a.postTitle ?? a.title,
    status: a.status,
    slug: a.postUrl ?? a.postSlug ?? a.slug,
    excerpt: typeof a.postExcerpt === "string" ? a.postExcerpt.slice(0, 150) : null,
    category: a.category?.name ?? null,
    author: a.author ? `${a.author.authorFirstName} ${a.author.authorLastName}`.trim() : null,
    createdAt: a.createdAt,
    publicationId: a.blogId,
    featuredImageUrl: a.postImage ?? null,
    updatedAt: a.updatedAt ?? null,
    postDate: a.postDate ?? null,
  };
}

/** slimArticle + the article's CTA state — the write-echo shape, so a caller
 * can confirm what a `cta`/`sidePageInfo` write actually persisted. Kept out
 * of slimArticle itself since that also backs list_blogs' per-row projection. */
function slimArticleWithCtas(a: any) {
  return { ...slimArticle(a), ...projectCtas(a) };
}

export function registerBlogTools(server: McpServer) {
  // ── List publications & articles ──────────────────────────────────────────
  server.tool(
    "list_blogs",
    "List blog publications and articles. No article bodies even with detail='full'; use get_blog_article. Row count is set by limit, not detail: for a full title list raise limit, keep detail short, page past 200 with offset. Multilingual brands: check languageCode before generating into a publication, as two can differ only by language.",
    {
      status: z.enum(["draft", "published"]).optional(),
      updatedSince: z.string().optional().describe("ISO-8601; only articles updated at or after. For incremental sync prefer list_content_changes."),
      detail: detailParam("short"),
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().min(0).default(0).describe("Articles to skip, for paging."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ status, updatedSince, detail, limit, offset, brandId }) => {
      const id = requireBrandId(brandId);
      // Filters, paging and body omission are applied server-side. An older backend
      // ignores the params and returns everything; the client-side logic below
      // then does the same work (detected by the absence of `pagination`).
      const qs = new URLSearchParams({ limit: String(limit), offset: String(offset), includeBody: detail === "full" ? "true" : "false" });
      if (status) qs.set("status", status);
      if (updatedSince) qs.set("updatedSince", updatedSince);
      const data = await api.get<Record<string, unknown>>(apiPath`/api/agent/v1/brands/${id}/blogs${apiQuery(qs)}`);
      const serverPage = (data as any)?.pagination as { total?: number } | undefined;
      const rawPubs = (Array.isArray((data as any)?.publications) ? (data as any).publications : []) as Record<string, unknown>[];
      const allArticles = (Array.isArray((data as any)?.blogs) ? (data as any).blogs : []) as Record<string, unknown>[];

      // Compute statusBreakdown over the FULL set before any status filter so the agent always sees the true split
      let statusBreakdown: Record<string, number> = {};
      if (serverPage && (data as any)?.statusBreakdown) {
        statusBreakdown = (data as any).statusBreakdown as Record<string, number>;
      } else {
        for (const a of allArticles) {
          const s = typeof a.status === "string" ? a.status : "unknown";
          statusBreakdown[s] = (statusBreakdown[s] ?? 0) + 1;
        }
      }

      // Apply status/updatedSince filter for returned rows (a no-op when the server already did it)
      const sinceMs = updatedSince ? Date.parse(updatedSince) : null;
      let filteredArticles = allArticles.filter(
        (a) =>
          (!status || a.status === status) &&
          (sinceMs === null || Number.isNaN(sinceMs) || Date.parse(String(a.updatedAt ?? "")) >= sinceMs)
      );
      const total = typeof serverPage?.total === "number" ? serverPage.total : filteredArticles.length;
      filteredArticles = serverPage ? filteredArticles.slice(0, limit) : filteredArticles.slice(offset, offset + limit);
      const count = filteredArticles.length;
      const truncated = total > offset + count;

      const pubProj: Projector<Record<string, unknown>> = {
        short: (p) => ({ id: p.id, name: p.title, languageCode: p.languageCode ?? null, hostingMode: p.hostingMode ?? null, siteBaseUrl: p.siteBaseUrl ?? null }),
        medium: (p) => ({
          id: p.id,
          title: p.title,
          description: p.description,
          languageCode: p.languageCode ?? null,
          pathPrefix: p.pathPrefix ?? null,
          domain: (p.domain as string | null) ?? null,
          hostingMode: p.hostingMode ?? null,
          siteBaseUrl: p.siteBaseUrl ?? null,
          articlePattern: p.articlePattern ?? null,
          categoryPattern: p.categoryPattern ?? null,
          uncategorizedSegment: p.uncategorizedSegment ?? null,
          trailingSlash: p.trailingSlash ?? (typeof p.articlePattern === "string" ? p.articlePattern.endsWith("/") : false),
          layout: p.layout,
          articleCount: (p._count as Record<string, unknown>)?.blogArticles ?? null,
        }),
      };
      // BlogArticle has no language column of its own — it inherits its
      // language from its parent publication (blogId, exposed here as
      // publicationId). Resolve that locally from the publications array
      // this same response already carries, rather than fabricating or
      // adding a round-trip.
      const pubLangById = new Map<unknown, unknown>(rawPubs.map((p) => [p.id, p.languageCode ?? null]));
      const artProj: Projector<Record<string, unknown>> = {
        short: (a) => ({
          id: a.id,
          title: a.postTitle ?? a.title,
          slug: a.postUrl ?? a.postSlug ?? a.slug,
          status: a.status,
          languageCode: pubLangById.get(a.blogId) ?? null,
          updatedAt: a.updatedAt ?? null,
          postDate: a.postDate ?? null,
        }),
        medium: (a) => ({ ...slimArticle(a), languageCode: pubLangById.get(a.blogId) ?? null }),
      };
      const result: Record<string, unknown> = {
        count,
        total,
        offset,
        truncated,
        statusBreakdown,
        detail,
        publications: projectList(detail, rawPubs, pubProj),
        articles: detail === "full" ? filteredArticles.map(stripHeavy) : projectList(detail, filteredArticles, artProj),
      };
      if (truncated) {
        result.note = `Showing ${count} of ${total} articles from offset ${offset}. Pass offset=${offset + count} for the next page, or a status filter to narrow the list.`;
      }
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
      };
    }
  );

  // ── Create publication ────────────────────────────────────────────────────
  server.tool(
    "create_publication",
    "Create a blog publication (container for articles). Returns publicationId, needed by generate_blog_post.",
    {
      title: z.string().describe("Publication name"),
      description: z.string().optional(),
      layout: z.string().optional(),
      languageCode: z
        .enum(SUPPORTED_LANGUAGE_CODES)
        .optional()
        .describe(
          "Default: brand's content language. Must be enabled on the brand (get_brand_languages / add_brand_language) else 403."
        ),
      hostingMode: z
        .enum(["postking", "self_hosted", "external"])
        .optional()
        .describe("postking (default); self_hosted = your app renders via /api/blog-posts?blogId=<publicationId>; external = your own site serves it (no domain connected, URLs from siteBaseUrl + patterns). Change later with set_publication_hosting_mode."),
      siteBaseUrl: z.string().nullable().optional().describe("https origin (optional path) for public URLs, e.g. https://example.com. Overrides connected domain. null clears."),
      articlePattern: z.string().nullable().optional().describe("Tokens {slug} (required), {category}, {lang}, e.g. '/blog/{category}/{slug}/'. Default '{pathPrefix}/{slug}'. null clears."),
      categoryPattern: z.string().nullable().optional().describe("Category hub path with {category}, e.g. '/blog/{category}/'. Must not match the same URL as articlePattern. Default derived from it. null clears."),
      uncategorizedSegment: z.string().nullable().optional().describe("{category} value for uncategorized articles. Default 'uncategorized'. null clears."),
      trailingSlash: z.boolean().optional().describe("true = article and category URLs end with '/' (default false). Rewrites the stored patterns."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ title, description, layout, languageCode, hostingMode, siteBaseUrl, articlePattern, categoryPattern, uncategorizedSegment, trailingSlash, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<any>(apiPath`/api/agent/v1/brands/${id}/blogs`, {
        title,
        description,
        layout,
        // Omitted when the caller said nothing, so the server can tell
        // "no override" from an explicit language code (JSON.stringify drops undefined).
        languageCode,
        hostingMode,
        siteBaseUrl,
        articlePattern,
        categoryPattern,
        uncategorizedSegment,
        trailingSlash,
      });
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ id: data.id, title: data.title, languageCode: data.languageCode ?? null, hostingMode: data.hostingMode ?? "postking", siteBaseUrl: data.siteBaseUrl ?? null, articlePattern: data.articlePattern ?? null, categoryPattern: data.categoryPattern ?? null, trailingSlash: data.trailingSlash ?? false }, null, 2) }],
      };
    }
  );

  // ── Update publication ────────────────────────────────────────────────────
  // Mirrors Blog.ctaDestinations' write-path validation (types/blog-cta-destinations.ts,
  // MAX_CTA_DESTINATIONS/MAX_CTA_DESTINATION_LABEL/MAX_CTA_DESTINATION_DESCRIPTION) —
  // every field is required per entry; this is a full-replace ordered list, not a patch.
  const ctaDestinationShape = z.object({
    id: z.string().min(1).describe("Stable id: keep when editing, new for new entries."),
    label: z.string().min(1).max(80).describe(`Short name, e.g. "Book a demo".`),
    url: z.string().min(1).describe(`Absolute http(s) URL or path starting with "/". No "//host".`),
    description: z.string().min(1).max(400).describe("What it is and for whom; used to pick relevant CTAs."),
    tier: z.enum(["primary", "secondary", "tertiary"]).describe("primary = main money link, owns end CTA; secondary = preferred for section CTAs; tertiary = last resort."),
    enabled: z.boolean().describe("false = kept but never picked."),
  }).strict();
  const ctaSettingsShape = z.object({
    defaultCtaCount: z.number().int().min(0).max(6).optional().describe("CTAs auto-generated per article."),
    autoGenerate: z.boolean().optional().describe("Turn auto CTA generation on/off."),
    sectionCtaStyle: z.enum(["strong", "light"]).optional().describe("Style of after_h2 CTAs; end CTA is always strong."),
  }).strict().describe("Any omitted sub-field keeps its current/default value — this is a merge, not a full replace, of the settings object itself.");

  server.tool(
    "update_publication",
    "Partial update of an existing blog publication (metadata, domain/routing, layout, public URL patterns, CTA config, default author). Only passed fields change. To create one use create_publication.",
    {
      publicationId: z.string().describe("From list_publications or list_blogs."),
      title: z.string().optional(),
      description: z.string().optional().describe("Publication tagline."),
      domainId: z.string().optional().describe("Custom domain ID to route under."),
      routingType: z.string().optional(),
      pathPrefix: z.string().optional(),
      layout: z.string().optional(),
      hostingMode: z
        .enum(["postking", "self_hosted", "external"])
        .optional()
        .describe("postking (default, PostKing serves), self_hosted (your app renders via public /api/blog-posts?blogId=<publicationId>), external (your site serves; PostKing only emits URLs, no domain allowed). Must match the connected domain's mode, else 409. See set_publication_hosting_mode."),
      siteBaseUrl: z.string().nullable().optional().describe("https origin (optional path) for public URLs, e.g. https://linkmatch.com. Overrides the domain base; works without a domain when external. null clears."),
      articlePattern: z.string().nullable().optional().describe("Tokens {slug} (required), {category}, {lang}. E.g. /blog/{category}/{slug}/. Trailing slash follows pattern. Default {pathPrefix}/{slug}. null clears."),
      categoryPattern: z.string().nullable().optional().describe("Category hub path with {category}, e.g. /blog/{category}/. Must not match the same URL as articlePattern. Default derived from it. null clears."),
      uncategorizedSegment: z.string().nullable().optional().describe("{category} value for uncategorized articles. Default uncategorized. null clears."),
      trailingSlash: z.boolean().optional().describe(`true ends article and category URLs with "/" (default false). Rewrites the stored patterns.`),
      redirectLegacyBlogPath: z
        .boolean()
        .optional()
        .describe("Subdomain routing only: redirect old <apex>/blog/* to blog.<apex>/* instead of 404."),
      ctaSettings: ctaSettingsShape.describe("Merge: omitted sub-fields keep their value.")
        .nullable()
        .optional()
        .describe("Auto-CTA defaults. null resets to server defaults (defaultCtaCount 1, autoGenerate true, sectionCtaStyle light)."),
      ctaDestinations: z
        .array(ctaDestinationShape)
        .max(24)
        .nullable()
        .optional()
        .describe("Full-replace ordered list of curated CTA links the generator rotates through (for conversion pages that aren't PostKing side pages). null or [] clears, back to automatic side-page matching."),
      defaultAuthorId: z.string().nullable().optional().describe("Active author from list_blog_authors. null = brand default."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ publicationId, title, description, domainId, routingType, pathPrefix, layout, hostingMode, siteBaseUrl, articlePattern, categoryPattern, uncategorizedSegment, trailingSlash, redirectLegacyBlogPath, ctaSettings, ctaDestinations, defaultAuthorId, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (title !== undefined) body.title = title;
      if (description !== undefined) body.description = description;
      if (domainId !== undefined) body.domainId = domainId;
      if (routingType !== undefined) body.routingType = routingType;
      if (pathPrefix !== undefined) body.pathPrefix = pathPrefix;
      if (layout !== undefined) body.layout = layout;
      if (hostingMode !== undefined) body.hostingMode = hostingMode;
      if (siteBaseUrl !== undefined) body.siteBaseUrl = siteBaseUrl;
      if (articlePattern !== undefined) body.articlePattern = articlePattern;
      if (categoryPattern !== undefined) body.categoryPattern = categoryPattern;
      if (uncategorizedSegment !== undefined) body.uncategorizedSegment = uncategorizedSegment;
      if (trailingSlash !== undefined) body.trailingSlash = trailingSlash;
      if (redirectLegacyBlogPath !== undefined) body.redirectLegacyBlogPath = redirectLegacyBlogPath;
      if (ctaSettings !== undefined) body.ctaSettings = ctaSettings;
      if (ctaDestinations !== undefined) body.ctaDestinations = ctaDestinations;
      if (defaultAuthorId !== undefined) body.defaultAuthorId = defaultAuthorId;
      if (Object.keys(body).length === 0) {
        return {
          content: [{ type: "text" as const, text: "No fields to update. Pass at least one of: title, description, domainId, routingType, pathPrefix, layout, hostingMode, siteBaseUrl, articlePattern, categoryPattern, uncategorizedSegment, trailingSlash, redirectLegacyBlogPath, ctaSettings, ctaDestinations, defaultAuthorId." }],
        };
      }
      const data = await api.patch<any>(apiPath`/api/agent/v1/brands/${id}/publications/${publicationId}`, body);
      const pub = data?.publication ?? data;
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ id: pub?.id ?? publicationId, title: pub?.title, description: pub?.description, redirectLegacyBlogPath: pub?.redirectLegacyBlogPath ?? null, ctaSettings: pub?.ctaSettings ?? null, ctaDestinations: pub?.ctaDestinations ?? null, hostingMode: pub?.hostingMode ?? null, siteBaseUrl: pub?.siteBaseUrl ?? null, articlePattern: pub?.articlePattern ?? null, categoryPattern: pub?.categoryPattern ?? null, uncategorizedSegment: pub?.uncategorizedSegment ?? null, trailingSlash: pub?.trailingSlash ?? (pub?.articlePattern ? String(pub.articlePattern).endsWith("/") : false), updated: Object.keys(body) }, null, 2) }],
      };
    }
  );

  // ── Set publication hosting mode (postking vs. self-hosted) ──────────────
  server.tool(
    "set_publication_hosting_mode",
    "Set who serves a blog publication. self_hosted: the customer renders it against the public API GET /api/blog-posts?blogId=<publicationId> (optional example: https://github.com/bitsandtea/postking-selfhost, env POSTKING_API_URL, POSTKING_BLOG_ID, SITE_URL). For a production host: add_domain with hostingMode 'self_hosted', verify_domain (TXT ownership only), then connect_domain_to_publication. The connected domain's hostingMode must match the publication's, else 409 hosting_mode_mismatch: disconnect it or add a matching domain.",
    {
      publicationId: z.string().describe("From list_publications or list_blogs."),
      hostingMode: z.enum(["postking", "self_hosted", "external"]).describe("postking (default, PostKing serves), self_hosted (you render via public API), external (your site serves; PostKing only emits URLs, no domain may be connected)."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ publicationId, hostingMode, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.patch<any>(apiPath`/api/agent/v1/brands/${id}/publications/${publicationId}`, { hostingMode });
      const pub = data?.publication ?? data;
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ id: pub?.id ?? publicationId, title: pub?.title, hostingMode: pub?.hostingMode ?? hostingMode }, null, 2) }],
      };
    }
  );

  // ── Delete publication ────────────────────────────────────────────────────
  server.tool(
    "delete_publication",
    "Permanently delete a blog publication. Refused unless it has no articles, connected domain, external sync or publishing connections; the error says what to remove first (e.g. delete_blog_article per article).",
    {
      publicationId: z.string().describe("From list_publications or list_blogs"),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ publicationId, brandId }) => {
      const id = requireBrandId(brandId);
      await api.delete(apiPath`/api/agent/v1/brands/${id}/publications/${publicationId}`);
      return {
        content: [{ type: "text" as const, text: `Publication ${publicationId} deleted.` }],
      };
    }
  );

  // ── Generate blog post (AI) ───────────────────────────────────────────────
  server.tool(
    "generate_blog_post",
    "Generate a full AI blog article in a publication (publicationId from list_blogs or create_publication). The publication sets the article's language and public URL; with several, don't pick blindly (list_publications, get_brand_languages); update_blog_article can move it later. Async: returns articleId + operationId; poll get_blog_status, then get_blog_article. Edit with update_blog_article (status:'published' makes it live on PostKing blog); publish_blog_article pushes to external platforms. Server runs a cannibalization guard before drafting (optional preflight: seo_check_cannibalization). On 409 or decision 'refresh', call refresh_blog_article with targetArticleId as blogId instead of retrying. On 'blocked', an in-flight brief (conflictingBriefId) covers the keyword: wait.",
    {
      publicationId: z.string().describe("Blog publication ID"),
      topic: z.string().describe("Topic or working title"),
      voiceProfileId: z.string().optional().describe("Writing voice, from list_voices."),
      targetLength: z.enum(["short", "medium", "long"]).optional().default("medium"),
      primaryKeywords: z.array(z.string()).optional().describe("SEO keywords"),
      secondaryKeywords: z.array(z.string()).optional().describe("Secondary SEO keywords"),
      readabilityTarget: z.string().optional().describe("e.g. 'grade-8'"),
      generateAiImage: z.boolean().optional().default(false).describe("Generate AI header image"),
      imageVariationCount: z.number().int().min(1).max(5).optional().describe("1-5, only with generateAiImage."),
      attachVisualAsset: z.boolean().optional().describe("Use a branded brand asset as header image"),
      selectedAssetId: z.string().optional().describe("Brand asset ID for header"),
      skipBrandContext: z.boolean().optional().describe("Leave brand context out"),
      enrichWithPartnerData: z.boolean().optional().describe("Build on facts from the brand's partner data source; no effect without one."),
      language: languageParam("Output language. Omit for the brand's language."),
      authorId: z.string().optional().describe("Active author of the brand, from list_blog_authors. Default: publication default, then brand default (set_default_blog_author), then oldest active."),
      forceCannibalization: z
        .boolean()
        .optional()
        .describe(
          "Write even if it duplicates existing content. Only when the user explicitly asks for a duplicate; never decide yourself."
        ),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ publicationId, topic, voiceProfileId, targetLength, primaryKeywords, secondaryKeywords, readabilityTarget, generateAiImage, imageVariationCount, attachVisualAsset, selectedAssetId, skipBrandContext, enrichWithPartnerData, language, authorId, forceCannibalization, brandId }) => {
      const id = requireBrandId(brandId);
      try {
        const data = await api.post<any>(apiPath`/api/agent/v1/brands/${id}/blogs/generate`, {
          blogId: publicationId,
          topic,
          voiceProfileId,
          targetLength,
          primaryKeywords,
          secondaryKeywords,
          readabilityTarget,
          generateAiImage,
          imageVariationCount,
          attachVisualAsset,
          selectedAssetId,
          skipBrandContext,
          enrichWithPartnerData,
          // Dropped from the JSON body when undefined, so "no override" stays
          // distinguishable from an explicit "en" server-side.
          language,
          authorId,
          forceCannibalization,
          assignAsset: false,
        });
        const article = data?.blog ?? data?.article ?? null;
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                articleId: data?.blogId ?? article?.id ?? data?.id ?? null,
                operationId: data?.operationId ?? null,
                pollUrl: data?.pollUrl ?? null,
                status: article?.status ?? "running",
                cannibalizationGuard: data?.cannibalizationGuard ?? undefined,
                note: "Generation is async. Poll get_blog_status with the returned articleId until status is completed, then get_blog_article to read the content.",
              }, null, 2),
            },
          ],
        };
      } catch (err) {
        if (isCannibalizationGuardError(err)) return cannibalizationGuardResult(err);
        throw err;
      }
    }
  );

  // ── Refresh (rewrite) an existing blog article ────────────────────────────
  server.tool(
    "refresh_blog_article",
    "Rewrite an existing blog article in place instead of creating a duplicate. Use when seo_write_article or generate_blog_post returned a cannibalization 409, or seo_check_cannibalization returned decision='refresh', with a targetArticleId; pass it as blogId. Overwrites the body. Returns operationId: poll get_job or get_blog_status until completed (or failed/partially_failed/cancelled), then get_blog_article. About 3-8 min.",
    {
      blogId: z.string().describe("Article to refresh (e.g. targetArticleId)"),
      briefId: z.string().optional().describe("SEO brief to drive the refresh, if any"),
      topic: z.string().optional().describe("New topic/working title"),
      instructions: z.string().optional().describe("What should change"),
      voiceProfileId: z.string().optional().describe("From list_voices; rewrites in that voice"),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ blogId, briefId, topic, instructions, voiceProfileId, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (briefId !== undefined) body.briefId = briefId;
      if (topic !== undefined) body.topic = topic;
      if (instructions !== undefined) body.instructions = instructions;
      if (voiceProfileId !== undefined) body.voiceProfileId = voiceProfileId;
      const data = await api.post<Record<string, unknown>>(
        apiPath`/api/agent/v1/brands/${id}/blogs/${blogId}/refresh`,
        body
      );
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              ...data,
              note: "Async refresh started. Poll get_job(operationId) until state is 'completed' (or 'failed'/'partially_failed'/'cancelled'), then get_blog_article to read the refreshed content.",
            }, null, 2),
          },
        ],
      };
    }
  );

  // ── Enrich an existing blog article (audit stats, re-research, targeted edits) ──
  server.tool(
    "enrich_blog_article",
    "Audit an existing blog article's stats, re-research its keyword and propose targeted edits with a before/after scorecard. Not a full rewrite. Also adds newly verified stats and sources. Uses search performance and audience to return a verdict: enrich, reframe (wrong angle, bigger edits) or retire (recommend unpublishing; never applied).\nDry run by default: changes nothing. Set apply=true only after the user reviewed a dry run; it overwrites the body in place, no version history.\nAsync: returns operationId; poll get_job until completed (a few minutes). result holds icp.verdict, edits, rejectedEdits, suggestions (title/meta, never applied), scorecard, enrichedMarkdown, and applied/unappliedEdits when apply=true.",
    {
      blogId: z.string().describe("Blog article id"),
      apply: z.boolean().optional().default(false).describe("true writes the accepted edits into the article; false = proposal only."),
      keyword: z.string().optional().describe("Defaults to the article's primary keyword, else its title."),
      instructions: z.string().optional().describe("Editorial direction (tone, product pages, must-cover points). Highest priority; also an allowed source of product numbers and links."),
      verdict: z.enum(["enrich", "reframe"]).optional().describe("Override the computed verdict. Omit to let search queries decide."),
      angle: z.string().optional().describe("Short target direction for research and rewrite, e.g. 'free SEO tools for SaaS founders'. With no verdict, defaults to reframe."),
      voiceId: z.string().optional().describe("Voice profile id (list_voices). Edited paragraphs are rewritten in this voice."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ blogId, apply, keyword, instructions, verdict, voiceId, angle, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = { apply: apply ?? false };
      if (keyword !== undefined) body.keyword = keyword;
      if (instructions !== undefined) body.instructions = instructions;
      if (verdict !== undefined) body.verdict = verdict;
      if (voiceId !== undefined) body.voiceId = voiceId;
      if (angle !== undefined) body.angle = angle;
      const data = await api.post<Record<string, unknown>>(apiPath`/api/agent/v1/brands/${id}/blogs/${blogId}/enrich`, body);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              ...data,
              note: "Async enrich started. Poll get_job(operationId) until state is 'completed' (or 'failed'/'cancelled'); the proposal (edits, scorecard, enrichedMarkdown) is in the job result. " + (apply ? "apply=true: accepted edits are written to the article when the job completes." : "Dry run: the article is unchanged."),
            }, null, 2),
          },
        ],
      };
    }
  );

  // ── Get blog article ──────────────────────────────────────────────────────
  server.tool(
    "get_blog_article",
    "Fetch a blog article. detail: short = id/title/slug/status/languageCode/publicationId; medium adds excerpt, wordCount, CTA state, previewUrl, editUrl (dashboard editor); full (default) adds complete content. CTA state is ctas[] (ordered list the editor and public page read) plus sidePageInfo (single-CTA mirror); use it to verify an update_blog_article cta write. slug and publicationId confirm a rename or move. languageCode comes from the publication and may be null.",
    {
      articleId: z.string(),
      detail: detailParam("full"),
      maxContentChars: z
        .number()
        .int()
        .min(100)
        .optional()
        .describe("Cap on body length (full only). Omit for the whole article."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ articleId, detail, maxContentChars, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<Record<string, unknown>>(apiPath`/api/agent/v1/brands/${id}/blogs/${articleId}`);
      // The agent endpoint nests the article under `blog`; the GUI preview URL is
      // at blog.previewUrl and the dashboard edit URL is the envelope's webUrl.
      const a = ((data as any)?.blog ?? (data as any)?.article ?? data) as Record<string, unknown>;
      const editUrl = typeof (data as any)?.webUrl === "string" ? (data as any).webUrl : null;
      const previewUrl = typeof a.previewUrl === "string" ? a.previewUrl : null;

      const buildFullArticle = (a: Record<string, unknown>) => {
        const fullText = typeof a.postText === "string" ? a.postText : null;
        const contentTruncated =
          fullText !== null && typeof maxContentChars === "number" && fullText.length > maxContentChars;
        const content = contentTruncated ? fullText!.slice(0, maxContentChars) + "…" : fullText;
        return {
          id: a.id,
          title: a.postTitle,
          status: a.status,
          slug: a.postUrl ?? a.postSlug ?? a.slug,
          languageCode: a.languageCode ?? null,
          excerpt: a.postExcerpt,
          content,
          contentLength: fullText !== null ? fullText.length : null,
          ...(contentTruncated
            ? { contentTruncated: true, note: `Content truncated to ${maxContentChars} of ${fullText!.length} chars. Re-call without maxContentChars (or with a higher value) to get the full body.` }
            : {}),
          metaTitle: a.postMetaTitle,
          metaDescription: a.postMetaDescription,
          featuredImageUrl: a.postImage ?? null,
          featuredImageAlt: a.postImageAlt ?? null,
          featuredImageDescription: a.postImageDesc ?? null,
          category: (a.category as Record<string, unknown>)?.name ?? null,
          categorySlug: (a.category as Record<string, unknown>)?.slug ?? null,
          author: a.author
            ? `${(a.author as Record<string, unknown>).authorFirstName} ${(a.author as Record<string, unknown>).authorLastName}`.trim()
            : null,
          authorDetail: a.author
            ? {
                name: `${(a.author as Record<string, unknown>).authorFirstName} ${(a.author as Record<string, unknown>).authorLastName}`.trim(),
                bio: (a.author as Record<string, unknown>).authorAbout ?? null,
                avatar: (a.author as Record<string, unknown>).authorAvatar ?? null,
                url: (a.author as Record<string, unknown>).authorUrl ?? null,
              }
            : null,
          publicationId: a.blogId,
          // Fields the backend returns that were previously dropped here.
          description: a.postDescription ?? null,
          postDate: a.postDate ?? null,
          scheduledAt: a.scheduledAt ?? null,
          updatedAt: a.updatedAt ?? null,
          tags: a.postTags ?? null,
          canonicalUrl: a.postCanonicalUrl ?? null,
          noindex: a.postNoindex ?? null,
          readingTime: a.postReadingTime ?? null,
          internalLinks: a.internalLinks ?? null,
          publicUrl: a.publicUrl ?? null,
          breadcrumb: a.breadcrumb ?? null,
          breadcrumbSchema: a.breadcrumbSchema ?? null,
          relatedPosts: a.relatedPosts ?? null,
          promotedSidePages: a.promotedSidePages ?? null,
          // In-article side-page cards: { mode: "auto" | "manual", pills: [{ sidePageId, name, url }] }.
          conversionLinks: a.conversionLinks ?? null,
          ...projectCtas(a),
          previewUrl,
          editUrl,
        };
      };

      const proj: Projector<Record<string, unknown>> = {
        short: (a) => ({ id: a.id, title: a.postTitle, slug: a.postUrl ?? a.postSlug ?? a.slug, status: a.status, languageCode: a.languageCode ?? null, publicationId: a.blogId }),
        medium: (a) => ({
          id: a.id,
          title: a.postTitle,
          slug: a.postUrl ?? a.postSlug ?? a.slug,
          status: a.status,
          languageCode: a.languageCode ?? null,
          publicationId: a.blogId,
          excerpt: truncate(a.postText, 300),
          wordCount: typeof a.postText === "string" ? a.postText.split(/\s+/).length : null,
          ...projectCtas(a),
          previewUrl,
          editUrl,
        }),
      };
      const result = detail === "full" ? buildFullArticle(a) : project(detail, a, proj);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
      };
    }
  );

  // ── Create a hand-written article ─────────────────────────────────────────
  server.tool(
    "create_blog_article",
    "Start a blog article you write yourself: a draft with a title and an empty body, no credits used. Then write the body with update_blog_article (content); status:'published' makes it live on the PostKing blog, and publish_blog_article pushes it to external platforms. Articles you write yourself can be published on any plan. For a generated article use generate_blog_post.",
    {
      title: z.string().min(1).describe("The URL slug is derived from it."),
      publicationId: z.string().optional().describe("From list_publications. Required when the brand has more than one."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ title, publicationId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<any>(apiPath`/api/agent/v1/brands/${id}/articles`, { title, publicationId });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(slimArticle(data?.article ?? data), null, 2) }],
      };
    }
  );

  // ── Update blog article ───────────────────────────────────────────────────
  server.tool(
    "update_blog_article",
    "Edit a blog article. status='published' makes it live. Only fields you pass change. CTAs are structured data: never write CTA markup into content. Send only one of cta, sidePageInfo, ctas. cta (partial patch) and sidePageInfo edit only the end CTA (or the last one); for any other CTA use blog_cta_list/add/update/delete; ctas replaces the whole list. Malformed CTA shapes are rejected. Check the returned ctas[], slug, publicationId and redirect to confirm the save.",
    {
      articleId: z.string().describe("Blog article ID"),
      title: z.string().optional(),
      content: z.string().optional().describe("Full post body (HTML or markdown). No CTA content; use cta."),
      description: z.string().optional().describe("Article summary, distinct from excerpt and metaDescription (fallback for both)."),
      excerpt: z.string().optional(),
      status: z.enum(["draft", "published"]).optional().describe("'published' makes it live. Unpublishing a live article: see redirectTo."),
      metaTitle: z.string().optional(),
      metaDescription: z.string().optional(),
      humanize: z.boolean().optional().describe("Run the de-slop humanization pass on the supplied content before saving."),
      authorId: z.string().optional().describe("From list_blog_authors."),
      categoryId: z.string().optional().describe("From list_blog_categories."),
      featured: z.boolean().optional(),
      authorityLinkPlacement: z
        .enum(["inline", "footer"])
        .nullable()
        .optional()
        .describe("Where authority links render: inline (in prose) or footer. null = brand default."),
      conversionLinks: z
        .array(z.string().min(1))
        .max(3)
        .nullable()
        .optional()
        .describe("In-article side-page cards: published side page ids/slugs, order kept (unknown = 404). [] = none, null = automatic, omit = unchanged. get_blog_article shows current cards."),
      featuredImageUrl: z.string().optional().describe(`Image URL, asset fileUrl from list_assets, or data: URI. External URLs are downloaded at publish. "" removes the image.`),
      featuredImageAlt: z.string().optional(),
      featuredImageDescription: z.string().optional().describe("Caption for the featured image."),
      cta: z
        .object({
          enabled: z.boolean().optional().describe("false removes the CTA."),
          url: z.string().optional().describe("Link target. Required unless enabled is false."),
          label: z.string().optional().describe("Button text."),
          headline: z.string().optional(),
          body: z.string().optional(),
        })
        .strict()
        .optional()
        .describe("Partial patch of the end CTA; omitted fields keep their values."),
      sidePageInfo: z
        .object({
          id: z.string().nullable().optional().describe("A side page of this brand, from list_side_pages."),
          name: z.string().optional(),
          slug: z.string().optional(),
          header: z.string().optional(),
          ctaText: z.string().optional(),
          ctaButtonText: z.string().optional(),
          ctaHref: z.string().optional(),
          ctaSource: z.string().optional(),
        })
        .strict()
        .nullable()
        .optional()
        .describe("Full CTA object (advanced), e.g. to link an existing side page by id/slug. Needs at least one of id/slug/ctaHref. null clears."),
      ctas: z
        .array(blogCtaEntryShape)
        .optional()
        .describe(
          "Full replace of ALL CTAs. At most one end anchor; after_h2 indices unique. [] clears all. For one CTA prefer blog_cta_update/add/delete. sidePageId must be a side page of this brand."
        ),
      slug: z
        .string()
        .optional()
        .describe(
          "New URL slug (server normalizes). 409 if a published article in the target publication uses it."
        ),
      publicationId: z
        .string()
        .optional()
        .describe(
          "Move to another publication of this brand (from list_publications); changes language and public URL. Unknown id = 404; same published slug there = 409."
        ),
      updateReferences: z
        .boolean()
        .optional()
        .describe(
          "Set true when changing slug or publication of a published article: a background job rewrites internal links to the old URL."
        ),
      redirectTo: redirectToParam(`Old URL handling on unpublish or slug change. Omit = auto 301 (slug change: old to new; unpublish of a live page: to closest page). "none" = 404, "gone" = 410, or URL//path to 301 to.`),
      robots: robotsParam.optional().describe("noindex also drops the page from sitemap and llms.txt."),
      linkRel: linkRelParam.optional().describe("rel rules for body links; each rule needs exactly one of href or domain. Replaces the whole list ([] clears)."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ articleId, title, content, description, excerpt, status, metaTitle, metaDescription, humanize, authorId, categoryId, featured, authorityLinkPlacement, conversionLinks, featuredImageUrl, featuredImageAlt, featuredImageDescription, cta, sidePageInfo, ctas, slug, publicationId, updateReferences, redirectTo, robots, linkRel, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.patch<any>(apiPath`/api/agent/v1/brands/${id}/blogs/${articleId}`, {
        postTitle: title,
        postText: content,
        postDescription: description,
        postExcerpt: excerpt,
        status,
        postMetaTitle: metaTitle,
        postMetaDescription: metaDescription,
        humanize,
        authorId,
        categoryId,
        postFeatured: featured,
        authorityLinkPlacement,
        conversionLinks,
        postImage: featuredImageUrl,
        postImageAlt: featuredImageAlt,
        postImageDesc: featuredImageDescription,
        cta,
        sidePageInfo,
        ctas,
        postUrl: slug,
        publicationId,
        updateReferences,
        redirectTo,
        robots,
        linkRel,
      });
      const out: Record<string, unknown> = { ...slimArticleWithCtas(data?.blog ?? data?.article ?? data) };
      const redirect = extractRedirect(data);
      if (redirect) out.redirect = redirect;
      return {
        content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
      };
    }
  );

  // ── Schedule blog article ─────────────────────────────────────────────────
  server.tool(
    "schedule_blog_article",
    "Schedule an existing blog article to auto-publish later. At that time it publishes to the PostKing blog and auto-pushes to connected external platforms flagged autoPublish. To publish now, use update_blog_article with status='published'.",
    {
      articleId: z.string(),
      scheduledAt: isoDateTime().describe("Future time, e.g. 2026-07-10T14:30:00Z"),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ articleId, scheduledAt, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.patch<any>(apiPath`/api/agent/v1/brands/${id}/blogs/${articleId}`, {
        status: "scheduled",
        scheduledAt,
      });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(slimArticle(data?.blog ?? data?.article ?? data), null, 2) }],
      };
    }
  );

  // ── Delete blog article ───────────────────────────────────────────────────
  server.tool(
    "delete_blog_article",
    "Permanently delete a blog article. A live article's URL auto-301s to a suggested closest article unless redirectTo says otherwise. The output reports the redirect.",
    {
      articleId: z.string(),
      redirectTo: redirectToParam(`Old URL handling. Omit: 301 to the closest page (only if it was live). "none": plain 404. "gone": 410. Or a URL or /path to 301 to.`),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ articleId, redirectTo, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.delete(withRedirectTo(apiPath`/api/agent/v1/brands/${id}/blogs/${articleId}`, redirectTo));
      return {
        content: [{ type: "text" as const, text: `Article ${articleId} deleted. ${redirectNote(data)}` }],
      };
    }
  );

  // ── List authors ──────────────────────────────────────────────────────────
  server.tool(
    "list_blog_authors",
    "List the brand's blog authors. detail=medium adds email, social links and defaultForPublicationIds. Author ids feed generate_blog_post, seo_write_article and update_blog_article. Change defaults with set_default_blog_author.",
    {
      detail: detailParam("short"),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<Record<string, unknown>>(apiPath`/api/agent/v1/brands/${id}/authors`);
      const rawAuthors = (Array.isArray((data as any)?.authors) ? (data as any).authors : []) as Record<string, unknown>[];
      const proj: Projector<Record<string, unknown>> = {
        short: (a) => ({ id: a.id, name: `${a.authorFirstName} ${a.authorLastName}`.trim(), isBrandDefault: a.isBrandDefault === true }),
        medium: (a) => ({
          id: a.id,
          name: `${a.authorFirstName} ${a.authorLastName}`.trim(),
          email: a.authorEmail,
          linkedin: a.authorLinkedin,
          twitter: a.authorTwitter,
          isBrandDefault: a.isBrandDefault === true,
          defaultForPublicationIds: a.defaultForPublicationIds ?? [],
        }),
      };
      const result = { count: rawAuthors.length, detail, authors: projectList(detail, rawAuthors, proj) };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
      };
    }
  );

  // ── List categories ───────────────────────────────────────────────────────
  server.tool(
    "list_blog_categories",
    "List all categories for a blog publication. Returns id+name+slug by default (short); use detail='medium' for description+articleCount+seoTitle+metaDescription+intro+noindex (the fields update_blog_category writes).",
    {
      publicationId: z.string().describe("Blog publication ID (from list_blogs)"),
      detail: detailParam("short"),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ publicationId, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<Record<string, unknown>>(apiPath`/api/agent/v1/brands/${id}/blogs/${publicationId}/categories`);
      const rawCategories = ((data as any)?.categories ?? (Array.isArray(data) ? data : [])) as Record<string, unknown>[];
      const proj: Projector<Record<string, unknown>> = {
        short: (c) => ({ id: c.id, name: c.name, slug: c.slug }),
        medium: (c) => ({
          id: c.id,
          name: c.name,
          slug: c.slug,
          description: c.description,
          articleCount: (c._count as Record<string, unknown>)?.articles ?? c.articleCount ?? null,
          seoTitle: c.seoTitle,
          metaDescription: c.metaDescription,
          intro: c.intro,
          noindex: c.noindex,
        }),
      };
      const result = { count: rawCategories.length, detail, categories: projectList(detail, rawCategories, proj) };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
      };
    }
  );

  // ── Create category ───────────────────────────────────────────────────────
  server.tool(
    "create_blog_category",
    "Create a category in a blog publication. seoTitle, metaDescription, intro and noindex can also be set later via update_blog_category.",
    {
      publicationId: z.string().describe("From list_publications"),
      name: z.string(),
      slug: z.string().describe("URL slug, e.g. 'marketing-tips'"),
      description: z.string().optional(),
      seoTitle: z.string().optional().describe("Overrides the hub page's <title> if non-empty."),
      metaDescription: z.string().optional().describe("Overrides the hub page's meta description if non-empty."),
      intro: z.string().optional().describe("Long hub body copy under the H1; takes precedence over `description`."),
      noindex: z.boolean().optional().describe("true serves the hub page with robots noindex."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ publicationId, name, slug, description, seoTitle, metaDescription, intro, noindex, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<any>(apiPath`/api/agent/v1/brands/${id}/blogs/${publicationId}/categories`, { name, slug, description, seoTitle, metaDescription, intro, noindex });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
      };
    }
  );

  // ── Update category ───────────────────────────────────────────────────────
  server.tool(
    "update_blog_category",
    "Edit a category's name, slug or hub-page SEO/body copy. Changing slug moves the public hub URL (<blogPath>/category/<slug>); the old URL 301s to the new one. Changing name never touches slug.",
    {
      categoryId: z.string().describe("From list_blog_categories."),
      publicationId: z.string().describe("Blog publication ID"),
      name: z.string().optional(),
      slug: z.string().optional().describe("Re-normalized by server. Errors if another category in the publication uses it. Moves the public hub URL."),
      seoTitle: z.string().optional().describe("Hub page <title>. Overrides the generated one when non-empty."),
      metaDescription: z.string().optional().describe("Overrides the generated meta description when non-empty."),
      intro: z.string().optional().describe("Long-form hub body under the H1. Takes precedence over the category's description."),
      noindex: z.boolean().optional().describe("true = robots noindex on hub page."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ categoryId, publicationId, name, slug, seoTitle, metaDescription, intro, noindex, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (name !== undefined) body.name = name;
      if (slug !== undefined) body.slug = slug;
      if (seoTitle !== undefined) body.seoTitle = seoTitle;
      if (metaDescription !== undefined) body.metaDescription = metaDescription;
      if (intro !== undefined) body.intro = intro;
      if (noindex !== undefined) body.noindex = noindex;
      if (Object.keys(body).length === 0) {
        return {
          content: [{ type: "text" as const, text: "No fields to update. Pass at least one of: name, slug, seoTitle, metaDescription, intro, noindex." }],
        };
      }
      const data = await api.patch<any>(apiPath`/api/agent/v1/brands/${id}/blogs/${publicationId}/categories/${categoryId}`, body);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
      };
    }
  );

  // ── Delete category ───────────────────────────────────────────────────────
  server.tool(
    "delete_blog_category",
    "Permanently delete a blog category. Its articles are kept but uncategorized. The hub URL <blogPath>/category/<slug> 404s with no auto redirect (add with redirect_create). To keep articles grouped, first move them with update_blog_article categoryId.",
    {
      categoryId: z.string().describe("From list_blog_categories"),
      publicationId: z.string(),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ categoryId, publicationId, brandId }) => {
      const id = requireBrandId(brandId);
      await api.delete(apiPath`/api/agent/v1/brands/${id}/blogs/${publicationId}/categories/${categoryId}`);
      return {
        content: [{ type: "text" as const, text: `Category ${categoryId} deleted.` }],
      };
    }
  );

  // ── List publishing connections ───────────────────────────────────────────
  server.tool(
    "list_publishing_connections",
    "List external publishing connections for a blog publication (WordPress, Medium, Substack, etc.).",
    {
      publicationId: z.string().describe("Blog publication ID"),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ publicationId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<any>(apiPath`/api/agent/v1/brands/${id}/publications/${publicationId}/connections`);
      const connections = Array.isArray(data) ? data : (data?.connections ?? []);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              connections.map((c: any) => ({ id: c.id, platform: c.platform, label: c.label, autoPublish: c.autoPublish })),
              null, 2
            ),
          },
        ],
      };
    }
  );

  // ── Publish to external platforms ─────────────────────────────────────────
  server.tool(
    "publish_blog_article",
    "Publish a blog article to connected external platforms (WordPress, Medium, Substack, etc.).",
    {
      articleId: z.string(),
      connectionIds: z.array(z.string()).describe("From list_publishing_connections"),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ articleId, connectionIds, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<any>(apiPath`/api/agent/v1/brands/${id}/blogs/${articleId}/publish`, { connectionIds });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
      };
    }
  );

  // ── Import articles from external blog ────────────────────────────────────
  server.tool(
    "import_blog_articles",
    "Import articles from an external blog, RSS feed or Blogger URL into a publication as drafts. Returns id, title, slug; detail='medium' adds wordCount. Read an article with get_blog_article.",
    {
      publicationId: z.string().describe("Blog publication to import into."),
      sourceUrl: z.string().url().describe("Blog or RSS feed URL."),
      limit: z.number().min(1).max(200).optional().default(20),
      detail: detailParam("short"),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ publicationId, sourceUrl, limit, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<Record<string, unknown>>(apiPath`/api/agent/v1/brands/${id}/publications/${publicationId}/import`, { sourceUrl, limit });
      const arr = (Array.isArray((data as any)?.articles) ? (data as any).articles : []) as Record<string, unknown>[];
      const artProj: Projector<Record<string, unknown>> = {
        short: (a) => ({ id: a.id, title: a.postTitle ?? a.title, slug: a.postSlug ?? a.slug }),
        medium: (a) => ({ id: a.id, title: a.postTitle ?? a.title, slug: a.postSlug ?? a.slug, wordCount: (a.wordCount as number | null) ?? null }),
      };
      const result = { imported: (data as any)?.imported, failed: (data as any)?.failed, detail, articles: projectList(detail, arr, artProj) };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
      };
    }
  );

  // ── Get blog generation status ────────────────────────────────────────────
  server.tool(
    "get_blog_status",
    "Poll a blog article's generation status: pending | running | completed | failed.",
    {
      articleId: z.string().describe("From generate_blog_post."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ articleId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<any>(apiPath`/api/agent/v1/brands/${id}/blogs/${articleId}/status`);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
      };
    }
  );

  // ── Create blog author ────────────────────────────────────────────────────
  server.tool(
    "create_blog_author",
    "Create a blog article author. Default avatar if none passed. For an AI-written persona use generate_blog_author. Returns authorId for generate_blog_post and update_blog_article. Pass bio and social fields too so bylines aren't name-only.",
    {
      firstName: z.string(),
      lastName: z.string(),
      email: z.string().optional(),
      url: z.string().optional().describe("Personal/portfolio URL (byline link)."),
      about: z.string().optional().describe("Short byline bio."),
      linkedin: z.string().optional().describe("Profile URL."),
      twitter: z.string().optional().describe("Profile URL."),
      youtube: z.string().optional().describe("Channel URL."),
      website: z.string().optional().describe("Website URL, distinct from url."),
      avatar: z.string().optional().describe("Image URL."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ firstName, lastName, email, url, about, linkedin, twitter, youtube, website, avatar, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<any>(apiPath`/api/agent/v1/brands/${id}/authors`, {
        authorFirstName: firstName,
        authorLastName: lastName,
        authorEmail: email,
        authorUrl: url,
        authorAbout: about,
        authorLinkedin: linkedin,
        authorTwitter: twitter,
        authorYoutube: youtube,
        authorWebsite: website,
        authorAvatar: avatar,
      });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
      };
    }
  );

  // ── Update blog author ────────────────────────────────────────────────────
  server.tool(
    "update_blog_author",
    "Update a blog author. Only fields you pass change. Empty string clears an optional field; names cannot be cleared.",
    {
      authorId: z.string().describe("From list_blog_authors or create_blog_author"),
      firstName: z.string().optional(),
      lastName: z.string().optional(),
      email: z.string().optional(),
      url: z.string().optional().describe("Personal/portfolio URL (byline link)."),
      about: z.string().optional().describe("Short byline bio."),
      linkedin: z.string().optional().describe("Profile URL."),
      twitter: z.string().optional().describe("Profile URL."),
      youtube: z.string().optional().describe("Channel URL."),
      website: z.string().optional().describe("Website URL, separate from url."),
      avatar: z.string().optional().describe("Avatar image URL."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ authorId, firstName, lastName, email, url, about, linkedin, twitter, youtube, website, avatar, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.patch<any>(apiPath`/api/agent/v1/brands/${id}/authors/${authorId}`, {
        authorFirstName: firstName,
        authorLastName: lastName,
        authorEmail: email,
        authorUrl: url,
        authorAbout: about,
        authorLinkedin: linkedin,
        authorTwitter: twitter,
        authorYoutube: youtube,
        authorWebsite: website,
        authorAvatar: avatar,
      });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
      };
    }
  );

  // ── Generate blog author ──────────────────────────────────────────────────
  server.tool(
    "generate_blog_author",
    "Generate a domain-expert author (name, bio, bundled avatar) from brand info and save it; returns authorId. Adds no website or social links: use update_blog_author. Free.",
    {
      language: z.string().optional().describe("Bio language code, e.g. 'en', 'cs'. Omit for the brand's content language."),
      save: z.boolean().optional().describe("Default true. false returns an unsaved preview."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ language, save, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<any>(apiPath`/api/agent/v1/brands/${id}/authors/generate`, { language, save });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
      };
    }
  );

  // ── Set default blog author ───────────────────────────────────────────────
  server.tool(
    "set_default_blog_author",
    "Set or clear the default author for new blog articles: brand-wide, or per publication with publicationId. Precedence: explicit authorId > publication default > brand default > oldest active author. Existing articles unchanged (use update_blog_article with authorId).",
    {
      authorId: z.string().nullable().describe("Active author from list_blog_authors; null clears the default"),
      publicationId: z.string().optional().describe("From list_publications. Omit for brand-wide."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ authorId, publicationId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.put<any>(apiPath`/api/agent/v1/brands/${id}/authors/default`, {
        authorId,
        ...(publicationId !== undefined ? { publicationId } : {}),
      });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
      };
    }
  );

  // ── Side-page author defaults ─────────────────────────────────────────────
  server.tool(
    "get_side_page_author_defaults",
    "Read who is credited as author on the brand's side pages, per kind: `comparison` (comparison pages) and `feature` (feature/spotlight and other long-form side pages). Each value is a BlogAuthor id, \"none\" (no author; the brand is credited), or null (follow the blog default author, see set_default_blog_author). A page can override its kind's default via edit_side_page authorId/hideAuthor.",
    {
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<any>(apiPath`/api/agent/v1/brands/${id}/authors/side-page-defaults`);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  server.tool(
    "set_side_page_author_defaults",
    `Set the default author credited on the brand's side pages, per kind. Each value: an active BlogAuthor id of this brand (from list_blog_authors), "none" (no author; brand is credited), or null (follow blog default author). Omitted kinds stay unchanged. Applies only to pages without their own author.`,
    {
      comparison: z.string().nullable().optional().describe("Comparison pages."),
      feature: z.string().nullable().optional().describe("Feature/spotlight and other long-form side pages."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ comparison, feature, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (comparison !== undefined) body.comparison = comparison;
      if (feature !== undefined) body.feature = feature;
      if (Object.keys(body).length === 0) {
        return { content: [{ type: "text" as const, text: "No fields to update. Pass at least one of: comparison, feature." }] };
      }
      const data = await api.put<any>(apiPath`/api/agent/v1/brands/${id}/authors/side-page-defaults`, body);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── List publications ─────────────────────────────────────────────────────
  server.tool(
    "list_publications",
    "List blog publications (containers for blog articles). short: id, name, languageCode, publicUrl. medium adds pathPrefix, hostingMode, public URL settings (siteBaseUrl, articlePattern, categoryPattern, uncategorizedSegment, trailingSlash), index publicUrl and exampleArticleUrl. full: raw rows. languageCode tells apart publications of a multilingual brand. For external platforms like WordPress use list_publishing_connections.",
    {
      detail: detailParam("short"),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<Record<string, unknown>>(apiPath`/api/agent/v1/brands/${id}/blogs`);
      const rawPubs = (Array.isArray((data as any)?.publications) ? (data as any).publications : []) as Record<string, unknown>[];
      const proj: Projector<Record<string, unknown>> = {
        short: (p) => ({ id: p.id, name: p.title, languageCode: p.languageCode ?? null, publicUrl: p.publicUrl ?? null }),
        medium: (p) => ({
          id: p.id,
          title: p.title,
          description: p.description,
          languageCode: p.languageCode ?? null,
          pathPrefix: p.pathPrefix ?? null,
          domain: (p.domain as string | null) ?? null,
          layout: p.layout,
          hostingMode: p.hostingMode ?? null,
          siteBaseUrl: p.siteBaseUrl ?? null,
          articlePattern: p.articlePattern ?? null,
          categoryPattern: p.categoryPattern ?? null,
          uncategorizedSegment: p.uncategorizedSegment ?? null,
          trailingSlash: p.trailingSlash ?? (typeof p.articlePattern === "string" ? p.articlePattern.endsWith("/") : false),
          publicUrl: p.publicUrl ?? null,
          exampleArticleUrl: p.exampleArticleUrl ?? null,
          defaultAuthorId: p.defaultAuthorId ?? null,
          articleCount: (p._count as Record<string, unknown>)?.blogArticles ?? null,
        }),
      };
      const result = { count: rawPubs.length, detail, publications: projectList(detail, rawPubs, proj) };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
      };
    }
  );

  // ── SEO roadmap ───────────────────────────────────────────────────────────
  server.tool(
    "get_seo_roadmap",
    "View the SEO/GEO content roadmap: suggested blog topics, keywords, completion status. detail: short = stats only; medium = id, title, status, keyword per item; full (default) = raw.",
    {
      status: z.enum(["suggested", "in_progress", "completed", "ignored"]).optional().describe("Omit for all except ignored."),
      type: z.enum(["blog_article", "side_page", "tool", "refresh"]).optional().describe("refresh = rewrite of an existing page"),
      priority: z.enum(["high", "medium", "low"]).optional(),
      clusterId: z.string().optional().describe("Cluster ID filter"),
      detail: detailParam("full"),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ status, type, priority, clusterId, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const params = new URLSearchParams();
      if (status) params.set("status", status);
      if (type) params.set("type", type);
      if (priority) params.set("priority", priority);
      if (clusterId) params.set("clusterId", clusterId);
      const qs = apiQuery(params);
      const data = await api.get<Record<string, unknown>>(apiPath`/api/agent/v1/brands/${id}/seo/roadmap${qs}`);
      let result: unknown;
      if (detail === "short") {
        result = { stats: data?.stats };
      } else if (detail === "medium") {
        const items = (Array.isArray((data as any)?.items) ? (data as any).items : []) as Record<string, unknown>[];
        result = {
          stats: data?.stats,
          count: items.length,
          items: items.map((item) => ({
            id: item.id,
            title: item.title,
            type: item.itemType,
            priority: item.priority,
            status: item.status,
            keyword: item.primaryKeyword,
          })),
        };
      } else {
        result = data;
      }
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
      };
    }
  );
}
