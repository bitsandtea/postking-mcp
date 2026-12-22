import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../../client.js";
import { requireBrandId } from "../../state.js";
import { apiPath, apiQuery } from "../../apiPath.js";

/**
 * Source link policy — which sites SEO articles may link to / cite.
 *
 * "Primary sources" = original publishers of the facts: government and
 * regulator sites, universities and journals, original-research publishers,
 * standards bodies, a major platform's own docs/help/legal pages, and the
 * brand's own pages. Competitors, other tool vendors, marketplaces, user
 * posts (e.g. LinkedIn Pulse) and video sites are not primary sources.
 *
 * Default is ON. The brand's registered competitors are always blocked.
 * Changing the setting affects FUTURE briefs, articles and refreshes only —
 * already-written articles are not rewritten.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

export function registerSeoSourcePolicyTools(server: McpServer) {
  server.tool(
    "seo_get_source_policy",
    "Read-only. Returns { policy: { primarySourcesOnly, allowDomains, blockDomains }, competitorDomains }. With url, instead checks whether that link is allowed: { url, allowed, reason, host }. Primary sources = original publishers of a fact (government/regulators, universities, journals, original research, standards bodies, a platform's own docs/help/legal, the brand's own pages); never competitors, vendors, marketplaces, user posts or video. blockDomains beat allowDomains; competitor domains are always blocked. Paid plan.",
    {
      url: z.string().optional().describe("Full http(s) URL to check."),
      brandId: brandOpt,
    },
    async ({ url, brandId }) => {
      const id = requireBrandId(brandId);
      const qs = apiQuery(url ? new URLSearchParams({ url }) : undefined);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/seo/source-policy${qs}`);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  server.tool(
    "seo_set_source_policy",
    "Update the brand's source link policy; omitted fields are kept. Primary sources = original publishers of a fact (government, universities, journals, original research, standards bodies, platforms' own docs, the brand's pages), never competitors, vendors, marketplaces, user posts or video sites. Invalid domains are rejected with 400. Affects future briefs, articles and refreshes only. Requires a paid plan.",
    {
      primarySourcesOnly: z.boolean().optional().describe("true (default) = only primary sources; false = any source not blocked."),
      allowDomains: z.array(z.string()).max(500).optional().describe("Always allow. Domains or URLs, subdomains match. Replaces the whole list (read with seo_get_source_policy first)."),
      blockDomains: z.array(z.string()).max(500).optional().describe("Never link. Same format, replaces the whole list; wins over allowDomains."),
      brandId: brandOpt,
    },
    async ({ primarySourcesOnly, allowDomains, blockDomains, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (primarySourcesOnly !== undefined) body.primarySourcesOnly = primarySourcesOnly;
      if (allowDomains !== undefined) body.allowDomains = allowDomains;
      if (blockDomains !== undefined) body.blockDomains = blockDomains;
      const data = await api.put<unknown>(apiPath`/api/agent/v1/brands/${id}/seo/source-policy`, body);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );
}
