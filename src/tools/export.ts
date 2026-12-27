import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { toUrlSegment } from "../sidePageSlug.js";
import { limitExports } from "../exportSlots.js";
import { apiPath, apiQuery, RawApi } from "../apiPath.js";

// Headless sync: a customer keeps their own site and renders static HTML from
// PostKing content. Loop: list_content_changes(since=lastServerTime) -> export
// each changed item -> store serverTime. Export payloads are returned whole;
// they are never truncated. handoff_list (content-handoff.ts) says which items
// are still waiting to reach the site, and handoff_mark records the delivery.

const versionParam = z
  .enum(["published", "draft"])
  .default("published")
  .describe('"published" (default) = what is live. "draft" = the editor\'s current version, for previews only.');

const ifContentHashParam = z
  .string()
  .optional()
  .describe("meta.contentHash from your last export of this item; if unchanged you get { unchanged: true } instead of the body.");

const brandIdParam = z.string().optional().describe("Brand ID (uses active brand if omitted)");

function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

function qs(params: Record<string, string | number | boolean | undefined>): RawApi {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") sp.set(k, String(v));
  }
  return apiQuery(sp);
}

export function registerExportTools(server: McpServer) {
  server.tool(
    "list_content_changes",
    "Sync step 1: list published blog articles, side pages, landing pages and blog category hubs (type category) changed since a timestamp, oldest first. Call with since = last sync's serverTime, export_* each item, follow nextCursor while hasMore, then store the response's serverTime. To see what still needs adding to the site and record it as delivered, use handoff_list. Remove from your site rows with status unpublished, and deletion tombstones {type, id, status: deleted, previousUrls} (on since-syncs). since is inclusive; dedupe by id + updatedAt/contentHash. Occasionally call with includeIds=true and delete anything whose id isn't in publishedIds.",
    {
      since: z.string().optional().describe("ISO-8601, previous serverTime. Omit for a full initial sync."),
      types: z
        .array(z.enum(["blog_article", "side_page", "landing_page", "category"]))
        .optional()
        .describe("Default all four."),
      status: z.enum(["published", "all"]).default("published").describe("all also lists never-published drafts."),
      cursor: z.string().optional().describe("nextCursor from the previous page."),
      limit: z.number().int().min(1).max(500).default(100),
      includeIds: z.boolean().default(false).describe("Also return all currently published ids per type."),
      brandId: brandIdParam,
    },
    limitExports(async ({ since, types, status, cursor, limit, includeIds, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/content/changes${qs({
          since,
          types: types?.join(","),
          status,
          cursor,
          limit,
          includeIds: includeIds ? "true" : undefined,
        })}`
      );
      return json(data);
    })
  );

  server.tool(
    "export_blog_article",
    "Sync step 2: full render-ready published blog article (HTML with absolute URLs, JSON-LD, metadata, meta.contentHash). Never truncated. Identify by id or slug; add publicationId if the slug exists in several publications.",
    {
      id: z.string().optional().describe("From list_content_changes."),
      slug: z.string().optional(),
      publicationId: z.string().optional(),
      version: versionParam.describe(`"published" is live. "draft" is the editor's version, for previews only.`),
      ifContentHash: ifContentHashParam.describe("meta.contentHash from your last export; if unchanged, returns { unchanged: true } instead of the body."),
      brandId: brandIdParam,
    },
    limitExports(async ({ id: articleId, slug, publicationId, version, ifContentHash, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/export/blog-article${qs({ id: articleId, slug, publicationId, version, ifContentHash })}`
      );
      return json(data);
    })
  );

  server.tool(
    "export_side_page",
    "Sync step 2. Render-ready side page (published by default): content, assets with absolute fileUrl, slotMap, navigation, siteMetadata, canonicalUrl, breadcrumb, JSON-LD schemaGraph, meta (contentHash, publishedAt, path, assetMode). meta.assetMode 'client' (distribution 'external'): asset keys are omitted on purpose; the site supplies its own. Never truncated.",
    {
      landingPageSlug: z.string().describe("Parent landing page slug (parentSlug in list_content_changes)"),
      sideKey: z.string().describe("Side page slug. Nested: features/a or features~a"),
      version: versionParam.describe("draft is for previews only."),
      ifContentHash: ifContentHashParam.describe("meta.contentHash from last export; if unchanged returns {unchanged:true}"),
      brandId: brandIdParam,
    },
    limitExports(async ({ landingPageSlug, sideKey, version, ifContentHash, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/export/side-page${qs({
          landingPageSlug,
          sideKey: toUrlSegment(sideKey),
          version,
          ifContentHash,
        })}`
      );
      return json(data);
    })
  );

  server.tool(
    "export_landing_page",
    "Sync step 2. Full render-ready landing page, never truncated: content, config, navigation, siteMetadata, assets[] with absolute fileUrl, slotMap, sectionOrder, sitemap, rawHtml (raw-HTML pages), language alternates, meta (contentHash, updatedAt, publishedAt, publishedVersionId, path).",
    {
      slug: z.string().describe("Landing page slug."),
      version: versionParam.describe("published = live. draft = editor's current version, previews only."),
      ifContentHash: ifContentHashParam.describe("meta.contentHash from your last export; if unchanged returns { unchanged: true } without the body."),
      brandId: brandIdParam,
    },
    limitExports(async ({ slug, version, ifContentHash, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/export/landing-page${qs({ slug, version, ifContentHash })}`
      );
      return json(data);
    })
  );

  server.tool(
    "export_site_index",
    "Map of published content only: landing pages (with side pages and sitemap), blog publications with article counts, and published articles. Use for first sync or to enumerate pages.",
    {
      landingPageSlug: z.string().optional().describe("Limit landing pages to this slug."),
      brandId: brandIdParam,
    },
    limitExports(async ({ landingPageSlug, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/export/site-index${qs({ landingPageSlug })}`);
      return json(data);
    })
  );
}
