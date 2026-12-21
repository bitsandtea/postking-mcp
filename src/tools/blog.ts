import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api, ApiError } from "../client.js";
import { requireBrandId } from "../state.js";
import { linkRelParam, redirectNote, redirectToParam, robotsParam, extractRedirect, withRedirectTo } from "../redirect-shared.js";
import { detailParam, project, projectList, truncate, type Projector } from "../detail.js";
import { languageParam, SUPPORTED_LANGUAGE_CODES, LANGUAGE_CODE_LIST_TEXT } from "../languages.js";
import { isCannibalizationGuardError, cannibalizationGuardResult } from "../cannibalizationGuard.js";
import { etaFor } from "../etas.js";
import { blogCtaEntryShape } from "./blog-ctas.js";
import { apiPath, apiQuery } from "../apiPath.js";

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
    "LIST tool. Even detail='full' OMITS article bodies (kept bounded) — to read an article's content, call get_blog_article. The number of rows is controlled by `limit` (default 50, max 200), NOT by `detail`; for a 'full list' of titles, raise `limit` and keep detail='short', and page past 200 with `offset`. On a brand publishing in more than one language (see get_brand_languages), publications and articles both carry `languageCode` — check it before generating into a publication, since two publications with the same brand can differ only by language.",
    {
      status: z.enum(["draft", "published"]).optional().describe("Filter articles by status"),
      updatedSince: z.string().optional().describe("ISO-8601 timestamp; only articles updated at or after this. For incremental sync prefer list_content_changes."),
      detail: detailParam("short"),
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().min(0).default(0).describe("Articles to skip, for paging (pair with limit)"),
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
    [
      "Create a new blog publication (the container that articles live under). Returns a publicationId needed for generate_blog_post.",
      `Optional languageCode sets this publication's language, as a BCP-47 code — one of: ${LANGUAGE_CODE_LIST_TEXT}. Omit to default to the brand's configured content language. If supplied, it must already be enabled on the brand's language roster (check with get_brand_languages, enable with add_brand_language first) — an un-enabled code is rejected with a 403.`,
    ].join(" "),
    {
      title: z.string().describe("Publication name, e.g. 'My Blog'"),
      description: z.string().optional(),
      layout: z.string().optional(),
      languageCode: z
        .enum(SUPPORTED_LANGUAGE_CODES)
        .optional()
        .describe(
          `Language for this new publication, as a BCP-47 code. One of: ${LANGUAGE_CODE_LIST_TEXT}. Omit to default to the brand's configured content language. Must already be enabled on the brand's language roster (get_brand_languages / add_brand_language) — an un-enabled code returns 403.`
        ),
      hostingMode: z
        .enum(["postking", "self_hosted", "external"])
        .optional()
        .describe("'postking' (default), 'self_hosted' (you render the blog with your own app against /api/blog-posts?blogId=<publicationId>) or 'external' (your own site serves it; PostKing only emits URLs from siteBaseUrl + patterns, no domain may be connected). Can be changed later with set_publication_hosting_mode."),
      siteBaseUrl: z.string().nullable().optional().describe("https origin (optional path) the publication's public URLs are built on, e.g. https://linkmatch.com. Overrides the connected-domain base and is honoured with no domain for hostingMode 'external'. null clears."),
      articlePattern: z.string().nullable().optional().describe("Article path pattern; tokens {slug} (required), {category}, {lang}. E.g. '/blog/{category}/{slug}/'. Trailing slash follows the pattern. Default '{pathPrefix}/{slug}'. null clears."),
      categoryPattern: z.string().nullable().optional().describe("Category hub path pattern with {category}, e.g. '/blog/{category}/'. Must not be able to match the same URL as articlePattern. Default derived from articlePattern. null clears."),
      uncategorizedSegment: z.string().nullable().optional().describe("Path segment substituted for {category} on articles with no category. Default 'uncategorized'. null clears."),
      trailingSlash: z.boolean().optional().describe("Convenience toggle: true makes article and category URLs end with \"/\", false removes it (default off, slashless). Rewrites the stored articlePattern (and categoryPattern when set); with no articlePattern, true materializes '{pathPrefix}/{slug}/'. Combine with articlePattern to set both at once."),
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
    id: z.string().min(1).describe("Client-generatable stable id (cuid2-ish) — keep the same id across edits/reorders of an existing destination; make up a new one for a new destination."),
    label: z.string().min(1).max(80).describe("Short human name, e.g. \"Book a demo\" — also the target name the CTA generator's copy is written around."),
    url: z.string().min(1).describe("Absolute http(s) URL, or a site-relative path starting with \"/\". Protocol-relative (\"//host\") and non-http schemes are rejected."),
    description: z.string().min(1).max(400).describe("What this destination is/does and who it's for — this is the text the CTA generator's relevance pick matches against."),
    tier: z.enum(["primary", "secondary", "tertiary"]).describe("How hard to push this destination. \"primary\" is the money link and owns the end-anchored CTA; \"secondary\" is preferred for in-article section CTAs; \"tertiary\" is used sparingly, as the last resort on both selection ladders."),
    enabled: z.boolean().describe("Disabled entries are kept for later but never picked by the generator."),
  }).strict();
  const ctaSettingsShape = z.object({
    defaultCtaCount: z.number().int().min(0).max(6).optional().describe("0-6. How many CTAs to auto-generate per article at persist time."),
    autoGenerate: z.boolean().optional().describe("Whether persist-time auto-CTA-generation runs at all."),
    sectionCtaStyle: z.enum(["strong", "light"]).optional().describe("Visual style stamped onto generated after_h2 section CTAs. The end-anchored CTA (when one is generated) is always \"strong\" regardless of this setting. Server default \"light\"."),
  }).strict().describe("Any omitted sub-field keeps its current/default value — this is a merge, not a full replace, of the settings object itself.");

  server.tool(
    "update_publication",
    "Update an existing blog publication's metadata — title, description, domain/routing config, layout, public URL settings (siteBaseUrl, articlePattern like '/blog/{category}/{slug}/', categoryPattern, uncategorizedSegment, trailingSlash toggle; hostingMode 'external' for headless sites that serve content themselves), CTA configuration, or the publication's default author (defaultAuthorId). Only the fields you pass are changed (partial update). Distinct from create_publication (which creates a new one). publicationId comes from list_publications or list_blogs.",
    {
      publicationId: z.string().describe("Blog publication ID (from list_publications or list_blogs)"),
      title: z.string().optional(),
      description: z.string().optional().describe("Publication description / tagline"),
      domainId: z.string().optional().describe("Custom domain ID to route this publication under"),
      routingType: z.string().optional(),
      pathPrefix: z.string().optional(),
      layout: z.string().optional(),
      hostingMode: z
        .enum(["postking", "self_hosted", "external"])
        .optional()
        .describe("'postking' (default, PostKing serves the blog), 'self_hosted' (you render it with your own app against the public /api/blog-posts?blogId=<publicationId> API) or 'external' (your own site serves it; PostKing only emits URLs, no domain may be connected). Must match the connected domain's hostingMode, else 409 hosting_mode_mismatch. See set_publication_hosting_mode."),
      siteBaseUrl: z.string().nullable().optional().describe("https origin (optional path) the publication's public URLs are built on, e.g. https://linkmatch.com. Overrides the connected-domain base and is honoured with no domain for hostingMode 'external'. null clears."),
      articlePattern: z.string().nullable().optional().describe("Article path pattern; tokens {slug} (required), {category}, {lang}. E.g. '/blog/{category}/{slug}/'. Trailing slash follows the pattern. Default '{pathPrefix}/{slug}'. null clears."),
      categoryPattern: z.string().nullable().optional().describe("Category hub path pattern with {category}, e.g. '/blog/{category}/'. Must not be able to match the same URL as articlePattern. Default derived from articlePattern. null clears."),
      uncategorizedSegment: z.string().nullable().optional().describe("Path segment substituted for {category} on articles with no category. Default 'uncategorized'. null clears."),
      trailingSlash: z.boolean().optional().describe("Convenience toggle: true makes article and category URLs end with \"/\", false removes it (default off, slashless). Rewrites the stored articlePattern (and categoryPattern when set); with no articlePattern, true materializes '{pathPrefix}/{slug}/'. Combine with articlePattern to set both at once."),
      redirectLegacyBlogPath: z
        .boolean()
        .optional()
        .describe("Only meaningful when this publication is on \"subdomain\" routing: when true, requests to the old <apex-domain>/blog/* path redirect to the new blog.<apex-domain>/* location instead of 404ing. Ignored for path/root routing."),
      ctaSettings: ctaSettingsShape
        .nullable()
        .optional()
        .describe("Publication-level defaults for auto-generated CTAs (how many per article, whether auto-generation runs at all, and the visual style of in-article section CTAs). Pass null to reset to the server defaults (defaultCtaCount: 1, autoGenerate: true, sectionCtaStyle: \"light\")."),
      ctaDestinations: z
        .array(ctaDestinationShape)
        .max(24)
        .nullable()
        .optional()
        .describe("Full-replace ordered list (max 24) of hand-curated CTA link destinations the generator rotates through — for publications whose real conversion pages aren't PostKing side pages (e.g. externally-hosted/synced blogs). Pass null or [] to clear the pool, which puts the publication back on automatic side-page matching."),
      defaultAuthorId: z.string().nullable().optional().describe("Default author for new articles in this publication (from list_blog_authors; active author of the brand). null clears it back to the brand default. Same as set_default_blog_author with publicationId."),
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
    [
      "Set whether a blog publication is served by PostKing ('postking', the default) or by the customer's OWN app ('self_hosted').",
      "Self-hosted means the customer renders the blog themselves against the public blog API (GET /api/blog-posts?blogId=<publicationId>). A minimal, MIT-licensed example is https://github.com/bitsandtea/postking-selfhost (env POSTKING_API_URL, POSTKING_BLOG_ID, SITE_URL) — optional, not required; any custom build against that endpoint works the same.",
      "For a production host, add a Domain with hostingMode: 'self_hosted' (add_domain), verify it (verify_domain — TXT ownership only), then connect_domain_to_publication.",
      "Mode-match rule: the publication's connected domain must have the same hostingMode as the publication. A mismatch returns 409 hosting_mode_mismatch — disconnect the domain or add one with the matching hostingMode.",
    ].join(" "),
    {
      publicationId: z.string().describe("Blog publication ID (from list_publications or list_blogs)"),
      hostingMode: z.enum(["postking", "self_hosted", "external"]).describe("'postking' (default, PostKing serves it), 'self_hosted' (you render it against the public API) or 'external' (your own site serves it; PostKing only emits URLs, no domain may be connected)."),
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
    "Permanently delete a blog publication. Only allowed when it has zero articles and no connected domain/external sync/publishing connections — otherwise the API refuses with an explanation of what's still attached (remove/disconnect those first, e.g. delete_blog_article for every article under it).",
    {
      publicationId: z.string().describe("Blog publication ID (from list_publications or list_blogs)"),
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
    [
      "Generate a full AI blog article. Requires a publicationId (from list_blogs or create_publication).",
      "The publication you choose determines the article's LANGUAGE and its public URL (path/domain) — on a brand with more than one publication (check list_publications / get_brand_languages), don't pick one blindly. If the article ends up filed under the wrong publication, update_blog_article can move it after the fact via its publicationId param.",
      "Pass a voiceProfileId to write in a specific person's style (IDs from list_voices). Pass authorId to set the byline; otherwise the publication default author, then the brand default author (see set_default_blog_author), then the oldest active author is used.",
      "Returns an articleId + operationId; generation is async — poll get_blog_status until completed, then get_blog_article. Use update_blog_article to edit, or publish_blog_article to push to external platforms.",
      "To make it live on your PostKing blog, call update_blog_article with status: 'published'.",
      "Cannibalization guard: this write is checked server-side before drafting. Optionally preflight with seo_check_cannibalization first. On a 409 response here (or a preflight decision of 'refresh'), call refresh_blog_article with the guard's `targetArticleId` as `blogId` INSTEAD of retrying this tool. On decision 'blocked', an in-flight brief already covers this keyword (`conflictingBriefId`) — wait for it, don't force. Only pass forceCannibalization: true when the USER has explicitly said they want a duplicate/second article anyway — never decide this yourself. A success response may carry an optional `cannibalizationGuard` field when a guard outcome was already stamped on the brief.",
    ].join(" "),
    {
      publicationId: z.string().describe("Blog publication ID"),
      topic: z.string().describe("Topic or working title for the post"),
      voiceProfileId: z.string().optional().describe("Voice profile ID for writing style (from list_voices)"),
      targetLength: z.enum(["short", "medium", "long"]).optional().default("medium"),
      primaryKeywords: z.array(z.string()).optional().describe("SEO keywords to target"),
      secondaryKeywords: z.array(z.string()).optional().describe("Secondary SEO keywords to target"),
      readabilityTarget: z.string().optional().describe("Readability level for the writing, e.g. 'grade-8'"),
      generateAiImage: z.boolean().optional().default(false).describe("Generate an AI header image"),
      imageVariationCount: z.number().int().min(1).max(5).optional().describe("Number of AI image variations to generate (1-5). Only used when generateAiImage is true."),
      attachVisualAsset: z.boolean().optional().describe("Use a brand visual asset (with branding) for the header image"),
      selectedAssetId: z.string().optional().describe("ID of the brand asset to use for the header image"),
      skipBrandContext: z.boolean().optional().describe("Omit brand context from the generation prompt when true"),
      enrichWithPartnerData: z.boolean().optional().describe("Set true to look up facts for the topic in the brand's partner data source (for example a sports-data feed) and build the article around them. Has no effect when the brand has no partner data source."),
      language: languageParam("Applies to this article only; the brand's standing language is set with set_brand_content_language."),
      authorId: z.string().optional().describe("Author for this article (from list_blog_authors; must be an active author of the brand). Omit to use the publication's default author, then the brand default (set_default_blog_author), then the oldest active author."),
      forceCannibalization: z
        .boolean()
        .optional()
        .describe(
          "Bypass the cannibalization guard and write a new article even if it duplicates an existing one. " +
            "Only set this when the USER has explicitly said they want a duplicate/second article anyway — never decide this on your own initiative."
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
    (() => {
      const eta = etaFor("seo_article_generate");
      return [
        "Re-runs the article-writer pipeline against an EXISTING BlogArticle and overwrites its body in place, instead of creating a duplicate.",
        "Use this when seo_write_article or generate_blog_post returned a cannibalization-guard 409 (or a seo_check_cannibalization preflight returned decision='refresh') naming a `targetArticleId` — pass that id as `blogId` here.",
        "Async — returns `{ operationId, status }`. Poll get_job (or get_blog_status) with the returned id until state is 'completed' (or 'failed'/'partially_failed'/'cancelled' on error), then get_blog_article to read the refreshed content.",
        "Optionally pass voiceProfileId (from list_voices) to rewrite the refreshed article in a saved voice.",
        ...(eta ? [`Typically takes ${eta}.`] : []),
      ].join(" ");
    })(),
    {
      blogId: z.string().describe("Existing BlogArticle ID to refresh (e.g. the cannibalization guard's targetArticleId)"),
      briefId: z.string().optional().describe("SeoBrief ID to drive the refresh from, if one applies"),
      topic: z.string().optional().describe("Updated topic/working title to refresh toward"),
      instructions: z.string().optional().describe("Free-text instructions for what should change in the refresh"),
      voiceProfileId: z.string().optional().describe("Voice profile ID (from list_voices) to rewrite the article in"),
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
    [
      "Audits an EXISTING blog article's statistics, re-researches its keyword with the current research steps, and proposes targeted edits with a before/after scorecard. It does not rewrite the article.",
      "What it checks per stat: is the number on the cited page, does the source label match the URL, is there a year, is it a real finding (not a study size or a date), and does the cited page itself credit another source. Edits only replace/remove failed stats, fix labels and years, cite primaries, reword unreplicated claims honestly, and may add one short analysis callout from measured SERP data. Every number in an edit must already be in the original paragraph or in the verified research; others are rejected.",
      "It also reads the page's synced search performance and the brand audience, classifies the queries bringing people to the page as ICP buyer / ICP research / off-ICP, and returns a verdict: enrich (mostly ICP intent), reframe (adjacent topic, wrong angle: bigger edits aimed at the ICP) or retire (mostly off-ICP, no realistic angle: a recommendation to unpublish with a 301 or 410, never applied). Search numbers are used only for analysis and never written into the article. Optional `angle` (short target direction) steers the research and the rewrite; optional `instructions` steer the edit (tone, product pages, must-cover points); `verdict` overrides the computed one. The run also researches each H2 section, upgrades secondary stats to their primary page, and mines the searched sources, so the rewrite adds new verified stats and sources (see `enrichment` in the result). DRY RUN by default (apply=false): changes nothing and returns the proposal. Set apply=true only after the user has reviewed a dry run; it then overwrites the article body in place (no version history).",
      "Async — returns `{ operationId, status }`. Poll get_job(operationId) until state is 'completed'; the job `result` holds `icp` (verdict, rationale, impression shares by class), `performance` (baseline + diagnoses), `suggestions` (title / meta description, never applied), `edits` (blockId, before, after, reason), `rejectedEdits`, `scorecard.before/after`, `enrichedMarkdown`, `research`, `skipped`, `costUsd`, and (when apply=true) `applied`/`appliedEdits`/`unappliedEdits`. Typically a few minutes.",
    ].join(" "),
    {
      blogId: z.string().describe("Existing BlogArticle ID to enrich"),
      apply: z.boolean().optional().default(false).describe("false (default) = dry run, returns the proposal only. true = also write the accepted edits into the article body."),
      keyword: z.string().optional().describe("Keyword to re-research. Defaults to the article's primary keyword, else its title."),
      instructions: z.string().optional().describe("Free-text editorial direction for the rewrite (angle, tone, which product pages to point to). Highest priority; also an allowed source of product numbers and links."),
      verdict: z.enum(["enrich", "reframe"]).optional().describe("Override the computed ICP verdict. Omit to let the article's search-query mix decide (enrich / reframe / retire)."),
      angle: z.string().optional().describe("Short target direction (e.g. 'free SEO tools for SaaS founders instead of cracked software'). Steers the research (per-section queries) and the rewrite; with no verdict given it defaults to reframe."),
      voiceId: z.string().optional().describe("Saved voice profile id (list_voices). After the edits are final, the edited paragraphs are rewritten in this voice; numbers, links and unsupported claims the voice changes are reverted per block, and invented first-person anecdotes are stripped."),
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
    "Fetch a blog article by ID. detail='short' returns id/title/slug/status/languageCode/publicationId; detail='medium' adds excerpt+wordCount+CTA state+previewUrl+editUrl; detail='full' (default) returns the COMPLETE content plus CTA state, previewUrl (GUI preview link) and editUrl (dashboard editor link). CTA state is `ctas[]` (the ordered list the dashboard editor and the public renderer read) plus `sidePageInfo` (the legacy single-CTA mirror) — use it to verify what an update_blog_article `cta` write persisted. `slug` and `publicationId` are surfaced at every detail level so you can confirm a prior update_blog_article move/rename actually landed. languageCode is inherited from the article's parent publication (BlogArticle has no language column of its own) and may be null on a publication created before multi-language support was added. Pass maxContentChars only if you need to bound the body size; omit it to get the whole article.",
    {
      articleId: z.string().describe("Blog article ID"),
      detail: detailParam("full"),
      maxContentChars: z
        .number()
        .int()
        .min(100)
        .optional()
        .describe("Optional cap on the returned content body length (full detail only). Omit to return the ENTIRE article body. Use only to bound payload size for small clients."),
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

  // ── Update blog article ───────────────────────────────────────────────────
  server.tool(
    "update_blog_article",
    [
      "Edit a blog article — title, content, excerpt, SEO fields, status, author, category, featured/header image, CTA, URL slug, or which publication it lives under. Set status='published' to make it live on your PostKing blog. `conversionLinks` overrides the in-article side-page cards (ids/slugs, max 3; [] none; null back to automatic).",
      "CTA (call-to-action) is structured data, NOT part of the article body — never write CTA markup into `content`.",
      "Use `cta: { url, label, headline, body }` to set it (url is required when enabling), or `cta: { enabled: false }` to remove it.",
      "`cta`, `sidePageInfo`, and `ctas` are mutually exclusive — send only one. Pass `sidePageInfo` only if you need to link to an existing side page by id/slug (from list_side_pages) instead of a raw url; either way, malformed CTA shapes are now rejected by the server rather than silently persisted, so pass exactly the documented fields.",
      "`cta` is a PARTIAL patch: fields you omit keep their current values. The response echoes back the article's resulting `ctas[]` (the list the dashboard editor renders) plus the legacy `sidePageInfo` mirror — read those to confirm what was saved instead of relying on the 200 alone.",
      "IMPORTANT: an article may hold SEVERAL CTAs (one per `after_h2` section plus an optional `end` CTA). `cta`/`sidePageInfo` here only ever edit the end-anchored CTA (or the last one) — to read, add, edit, or remove any OTHER CTA by its own id, use blog_cta_list / blog_cta_add / blog_cta_update / blog_cta_delete instead. `ctas` (below) is the full-replace escape hatch for touching the whole list at once.",
      "Use `publicationId` to MOVE this article to a different blog publication of the same brand — get candidate ids from list_publications. A publication determines the article's language and its public URL (path/domain), so moving one changes both; an id that isn't one of this brand's publications is rejected with a 404 (call list_publications and retry), and moving into a publication that already has a published article on the same slug is rejected with a 409.",
      "Use `slug` to change the article's URL path segment; the server re-normalizes whatever you pass and rejects a collision with another published article in the target publication with a 409.",
      "Pass `updateReferences: true` alongside a `slug` and/or `publicationId` change on an ALREADY-PUBLISHED article so the server enqueues a background job to rewrite internal links elsewhere in the brand's content that pointed at the old URL — otherwise those links go stale. Only has an effect when the article is published and its public URL actually changes.",
      "The response echoes back the article's resulting `slug` and `publicationId` — read those to confirm a move or rename actually landed rather than trusting a bare 200.",
      "A slug change on a published article already 301s the old URL to the new one. Unpublishing (status='draft') a live article auto-creates a 301 from its URL to a suggested closest article unless you pass `redirectTo`: \"none\" (plain 404), \"gone\" (410) or a URL/path. The response includes the resulting `redirect`.",
      "`robots` sets index/follow for this article; `linkRel` sets nofollow/sponsored/ugc on body links by exact href or by domain (replaces the whole list).",
    ].join(" "),
    {
      articleId: z.string().describe("Blog article ID"),
      title: z.string().optional(),
      content: z.string().optional().describe("Full post body (HTML or markdown). Do not put CTA content here — use the `cta` field."),
      description: z.string().optional().describe("Article summary/description — distinct from `excerpt` and `metaDescription` (used as a fallback for both elsewhere, and as the summary field on external syncs like Webflow)."),
      excerpt: z.string().optional(),
      status: z.enum(["draft", "published"]).optional().describe("'published' makes it live on your blog"),
      metaTitle: z.string().optional(),
      metaDescription: z.string().optional(),
      humanize: z.boolean().optional().describe("Run the anti-slop humanization pass (dash normalization, banned-phrase replacement, and the de-slop critic) over the supplied content before saving."),
      authorId: z.string().optional().describe("Author ID (from list_blog_authors)"),
      categoryId: z.string().optional().describe("Category ID (from list_blog_categories)"),
      featured: z.boolean().optional().describe("Toggle the article's \"featured\" flag."),
      authorityLinkPlacement: z
        .enum(["inline", "footer"])
        .nullable()
        .optional()
        .describe("Per-article override of where this article's authority links render: \"inline\" (woven into the prose) or \"footer\" (end-of-article list). null clears the override back to inheriting the brand-level default (itself defaulting to \"footer\")."),
      conversionLinks: z
        .array(z.string().min(1))
        .max(3)
        .nullable()
        .optional()
        .describe("Override the in-article side-page cards: list of side page ids/slugs (max 3), [] for none, null to go back to automatic. Order is kept. Each must be a published side page of this brand (unknown returns 404). Omit to leave unchanged. get_blog_article shows the current cards and whether they are auto or manual."),
      featuredImageUrl: z.string().optional().describe("The header/featured image — pass an image URL, a brand-asset URL (the `fileUrl` from list_assets — an absolute CDN URL, e.g. https://cdn.postking.app/assets/<brandId>/...), or a data: URI; bare legacy /assets/... paths are still accepted as input; external URLs are auto-downloaded when the article is published; pass an empty string to remove the current image."),
      featuredImageAlt: z.string().optional().describe("Alt text for the featured/header image"),
      featuredImageDescription: z.string().optional().describe("Description/caption for the featured/header image"),
      cta: z
        .object({
          enabled: z.boolean().optional().describe("Set to false to remove the CTA."),
          url: z.string().optional().describe("CTA link target. Required unless enabled is false."),
          label: z.string().optional().describe("CTA button text."),
          headline: z.string().optional().describe("CTA block headline."),
          body: z.string().optional().describe("CTA block body copy."),
        })
        .strict()
        .optional()
        .describe("Set or clear the article's CTA block. Mutually exclusive with sidePageInfo."),
      sidePageInfo: z
        .object({
          id: z.string().nullable().optional().describe("Link the CTA to an existing side page by id (from list_side_pages)."),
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
        .describe("Full CTA object (advanced). Must include at least one of id/slug/ctaHref. Pass null to clear the CTA. Mutually exclusive with cta."),
      ctas: z
        .array(blogCtaEntryShape)
        .optional()
        .describe(
          "Full-replace ordered list of ALL of this article's CTAs (advanced escape hatch). Mutually exclusive with `cta`/`sidePageInfo`. Rejected server-side unless anchors are valid (at most one `end`, unique `after_h2` indices). Pass `[]` to clear every CTA. For a targeted edit/add/remove of a SINGLE CTA by id without having to hand-assemble this whole array, prefer blog_cta_update / blog_cta_add / blog_cta_delete."
        ),
      slug: z
        .string()
        .optional()
        .describe(
          "New URL slug for the article. The server re-normalizes it (never trusted verbatim) and rejects with 409 if another published article in the target publication already uses it. Pair with updateReferences: true if the article is already published."
        ),
      publicationId: z
        .string()
        .optional()
        .describe(
          "Move the article to a different blog publication of the same brand (ids from list_publications). A publication determines the article's language and public URL, so moving changes both. A publicationId that isn't one of this brand's publications returns 404 — call list_publications and retry. Moving into a publication that already has a published article on the same slug returns 409."
        ),
      updateReferences: z
        .boolean()
        .optional()
        .describe(
          "When true AND the article is published AND its public URL actually changes (via slug and/or publicationId), enqueues a background job that rewrites internal links elsewhere in the brand's content that pointed at the old URL. Set this whenever you change the slug or publication of an already-published article."
        ),
      redirectTo: redirectToParam("status goes published -> draft or the slug changes (slug changes already 301 old -> new; this overrides)"),
      robots: robotsParam.optional(),
      linkRel: linkRelParam.optional(),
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
    "Schedule an existing blog article to auto-publish at a future date/time. scheduledAt must be a future ISO 8601 datetime. When the time arrives, the article publishes to the PostKing blog and auto-pushes to any connected external platforms flagged autoPublish. To publish immediately instead, use update_blog_article with status='published'.",
    {
      articleId: z.string().describe("Blog article ID"),
      scheduledAt: z.string().datetime().describe("ISO 8601 datetime in the future, e.g. 2026-07-10T14:30:00Z, when the article should auto-publish"),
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
    "Permanently delete a blog article. If it was live, its URL auto-301s to a suggested closest article unless you pass redirectTo (\"none\" keeps a 404, \"gone\" returns 410, or a URL/path). The output reports the resulting redirect.",
    {
      articleId: z.string().describe("Blog article ID"),
      redirectTo: redirectToParam("the article is deleted"),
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
    "List all blog authors for the active brand. Returns id+name+isBrandDefault by default (short); use detail='medium' for email/social links and the publications that default to the author (defaultForPublicationIds). Author IDs can be passed to generate_blog_post, seo_write_article or update_blog_article; change defaults with set_default_blog_author.",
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
    "Create a new category in a blog publication. seoTitle/metaDescription/intro/noindex can also be set later via update_blog_category.",
    {
      publicationId: z.string().describe("Blog publication ID"),
      name: z.string().describe("Category name"),
      slug: z.string().describe("URL slug, e.g. 'marketing-tips'"),
      description: z.string().optional(),
      seoTitle: z.string().optional().describe("Overrides the hub page's generated <title> when set and non-empty."),
      metaDescription: z.string().optional().describe("Overrides the hub page's generated meta description when set and non-empty."),
      intro: z.string().optional().describe("Long-form hub body copy rendered under the H1, taking precedence over `description`."),
      noindex: z.boolean().optional().describe("Set true to serve the hub page with robots noindex."),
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
    "Edit a category's name, slug, or hub-page SEO/body copy (seoTitle, metaDescription, intro, noindex). WARNING: changing `slug` changes the category hub's public URL (<blogPath>/category/<slug>) — there is NO automatic redirect, so the old URL 404s the moment this call lands (add one with redirect_create). Changing `name` alone never touches `slug`.",
    {
      categoryId: z.string().describe("Category ID (from list_blog_categories)"),
      publicationId: z.string().describe("Blog publication ID"),
      name: z.string().optional().describe("New category name."),
      slug: z.string().optional().describe("New URL slug. Re-normalized server-side; rejected with an error if another category in the same publication already uses it. Changing this moves the public hub URL; the old URL 301s to the new one automatically."),
      seoTitle: z.string().optional().describe("Overrides the hub page's generated <title> when set and non-empty."),
      metaDescription: z.string().optional().describe("Overrides the hub page's generated meta description when set and non-empty."),
      intro: z.string().optional().describe("Long-form hub body copy rendered under the H1, taking precedence over the category's `description`."),
      noindex: z.boolean().optional().describe("Set true to serve the hub page with robots noindex."),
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
    "Permanently delete a blog category. Its articles are kept but become uncategorized, and the category hub URL (<blogPath>/category/<slug>) 404s with no automatic redirect (add one with redirect_create). To keep the articles grouped, move them first via update_blog_article's categoryId.",
    {
      categoryId: z.string().describe("Category ID (from list_blog_categories)"),
      publicationId: z.string().describe("Blog publication ID"),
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
    "Push a blog article to connected external platforms (WordPress, Medium, Substack, etc.). Get connection IDs from list_publishing_connections.",
    {
      articleId: z.string().describe("Blog article ID"),
      connectionIds: z.array(z.string()).describe("Connection IDs to publish to"),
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
    "Import articles from an external blog, RSS feed, or Blogger URL into a PostKing publication as drafts. Returns id+title+slug by default (short); use detail='medium' for wordCount. Inspect individual articles with get_blog_article.",
    {
      publicationId: z.string().describe("Blog publication ID to import into"),
      sourceUrl: z.string().url().describe("URL of the blog or RSS feed"),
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
    "Poll the async generation status of a blog article. Use the articleId returned by generate_blog_post. Status: pending | running | completed | failed.",
    {
      articleId: z.string().describe("Blog article ID returned by generate_blog_post"),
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
    "Create a new author for blog articles (a default avatar is assigned if none is passed; use generate_blog_author for an AI-written persona). Returns an authorId that can be used in generate_blog_post and update_blog_article. Only firstName/lastName are required — pass the bio/social fields too so bylines aren't name-only. Calls the PostKing Agent API (`POST /api/agent/v1/brands/{brandId}/authors`); API reference: https://try.postking.app/api/agent/v1/openapi.json, docs: https://docs.postking.app/blogs-seo/publications-and-articles.",
    {
      firstName: z.string().describe("Author first name"),
      lastName: z.string().describe("Author last name"),
      email: z.string().optional().describe("Author email address"),
      url: z.string().optional().describe("Author's personal/portfolio URL (byline link)."),
      about: z.string().optional().describe("Short author bio shown on their byline/archive page."),
      linkedin: z.string().optional().describe("LinkedIn profile URL."),
      twitter: z.string().optional().describe("Twitter/X profile URL."),
      youtube: z.string().optional().describe("YouTube channel URL."),
      website: z.string().optional().describe("Author's website URL (distinct from the personal/portfolio `url` field)."),
      avatar: z.string().optional().describe("Avatar image URL for the author's byline."),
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
    "Update an existing blog author (partial: only the fields you pass change, everything else is left intact). Pass an empty string to clear an optional field; names cannot be cleared. Use list_blog_authors to find the authorId. Calls the PostKing Agent API (`PATCH /api/agent/v1/brands/{brandId}/authors/{authorId}`); API reference: https://try.postking.app/api/agent/v1/openapi.json, docs: https://docs.postking.app/blogs-seo/publications-and-articles.",
    {
      authorId: z.string().describe("Author ID (from list_blog_authors or create_blog_author)"),
      firstName: z.string().optional().describe("Author first name"),
      lastName: z.string().optional().describe("Author last name"),
      email: z.string().optional().describe("Author email address"),
      url: z.string().optional().describe("Author's personal/portfolio URL (byline link)."),
      about: z.string().optional().describe("Short author bio shown on their byline/archive page."),
      linkedin: z.string().optional().describe("LinkedIn profile URL."),
      twitter: z.string().optional().describe("Twitter/X profile URL."),
      youtube: z.string().optional().describe("YouTube channel URL."),
      website: z.string().optional().describe("Author's website URL (distinct from the personal/portfolio `url` field)."),
      avatar: z.string().optional().describe("Avatar image URL for the author's byline."),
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
    "Generate a plausible domain-expert author (first name, last name, bio, and a bundled avatar) grounded in the brand's info, and save it as a new author. Returns the created author with its authorId. Never invents website/social links — add those afterwards with update_blog_author. Free. Pass save=false to preview without saving.",
    {
      language: z.string().optional().describe("Language code for the bio (e.g. 'en', 'cs'). Defaults to the brand's content language."),
      save: z.boolean().optional().describe("Default true: save the generated author. false returns the unsaved preview only."),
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
    "Set (or clear) the default author for NEW blog articles. Without publicationId it sets the brand-wide default; with publicationId it sets that publication's default, which wins over the brand default. Resolution for a new article: explicit authorId > publication default > brand default > oldest active author. The author must be an active author of the brand (list_blog_authors). Pass authorId: null to clear. Existing articles are not changed (use update_blog_article with authorId).",
    {
      authorId: z.string().nullable().describe("Author ID (from list_blog_authors), or null to clear the default"),
      publicationId: z.string().optional().describe("Publication ID (from list_publications). Omit to set the brand-wide default."),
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
    "Set who is credited as author on the brand's side pages, per kind. Values: a BlogAuthor id (from list_blog_authors; must be an active author of the brand), \"none\" (show no author; the brand is credited instead), or null (follow the blog default author). Omit a kind to leave it unchanged. Applies to pages that have no author set of their own.",
    {
      comparison: z.string().nullable().optional().describe("Comparison pages: author id, \"none\", or null to follow the blog default author."),
      feature: z.string().nullable().optional().describe("Feature/spotlight and other long-form side pages: author id, \"none\", or null to follow the blog default author."),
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
    "List all blog publications (the containers that blog articles live under). detail='short' returns id+name+languageCode+publicUrl; detail='medium' adds pathPrefix, hostingMode and the public URL settings (siteBaseUrl, articlePattern, categoryPattern, uncategorizedSegment, trailingSlash) plus the computed publicUrl (index) and exampleArticleUrl; detail='full' returns raw rows. On a brand publishing in more than one language (see get_brand_languages), languageCode is how you tell same-brand publications apart. Distinct from list_publishing_connections which lists external platforms like WordPress.",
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
    "View the SEO / GEO content roadmap — suggested blog topics, keywords, and completion status. detail='short' returns stats only; detail='medium' adds slim item list (id+title+status+keyword); detail='full' (default) returns raw response.",
    {
      status: z.enum(["suggested", "in_progress", "completed", "ignored"]).optional().describe("Filter by status. Omit for everything except ignored (hidden) items."),
      type: z.enum(["blog_article", "side_page", "tool", "refresh"]).optional().describe("Filter by item type; \"refresh\" = rewrite of an existing page"),
      priority: z.enum(["high", "medium", "low"]).optional().describe("Filter by priority"),
      clusterId: z.string().optional().describe("Filter to one cluster ID"),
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
