import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../../client.js";
import { requireBrandId } from "../../state.js";
import { apiPath } from "../../apiPath.js";

/**
 * SEO Publication Targeting. A brand can have several blog publications, even
 * several in the same content language (see list_publications /
 * get_brand_languages). This tells the agent which publication SEO article
 * generation (seo_write_article, and the auto-fired writes behind
 * seo_approve_briefs) will file each language's articles into, and lets it
 * pin that choice per language instead of relying on the implicit default.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

export function registerSeoPublicationTargetTools(server: McpServer) {
  // ── Read current publication targets ────────────────────────────────────
  server.tool(
    "seo_get_publication_targets",
    "Read-only. Shows which blog publication seo_write_article will file each enabled content language into. Returns { targets } (default language first): { languageCode, source, publication, candidates }. source: explicit = pinned via seo_set_publication_target; auto = oldest publication in that language; none = no publication yet, one is auto-created on first write. publication may be null; candidates lists all publications in that language. Call before seo_write_article when the brand has 2+ publications, and show the user the target's title + publicUrl.",
    {
      brandId: brandOpt,
    },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/seo/publication-targets`);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Set a publication target ────────────────────────────────────────────
  server.tool(
    "seo_set_publication_target",
    "Pin which blog publication gets future seo_write_article output for a content language (default: the oldest publication in that language). The publication's language must match, else 400. 404 if the publication isn't this brand's. To move an existing article use update_blog_article with publicationId; to create a publication use create_publication.",
    {
      languageCode: z
        .string()
        .min(2)
        .describe(
          "Content language, e.g. en or pt-BR (not a DataForSEO market code). Must be enabled for the brand (get_brand_languages)."
        ),
      publicationId: z
        .string()
        .min(1)
        .nullable()
        .describe(
          "From list_publications or seo_get_publication_targets candidates. null unpins (back to automatic)."
        ),
      brandId: brandOpt,
    },
    async ({ languageCode, publicationId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.put<unknown>(apiPath`/api/agent/v1/brands/${id}/seo/publication-targets`, {
        languageCode,
        publicationId,
      });
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );
}
