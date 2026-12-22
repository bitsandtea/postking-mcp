import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../../client.js";
import { requireBrandId } from "../../state.js";
import { brandDashboardUrl } from "../../links.js";
import { apiPath } from "../../apiPath.js";

/**
 * SEO roadmap x real search data (feature 148). Search Console / Bing queries re-rank
 * suggested roadmap items, hide ones already covered, and add `refresh` items (rewrite an
 * existing weakly-ranking page). The reconcile runs on first sync and weekly; these two
 * tools read its state and trigger it manually.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

export function registerSeoSearchDataTools(server: McpServer) {
  server.tool(
    "seo_search_data_status",
    `Whether the brand's search data (Google Search Console / Bing) is connected, and the last roadmap reconcile result (reconcile=null: never ran). Call before seo_search_data_reconcile, then again to poll it (reconcile.status generating -> completed | failed). See items with seo_list_roadmap: type="refresh" (pages to rewrite) or status="ignored" (hidden as already covered).`,
    { brandId: brandOpt },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/seo/search-data`);
      const base = data != null && typeof data === "object" ? (data as Record<string, unknown>) : { data };
      return { content: [{ type: "text" as const, text: JSON.stringify({ ...base, dashboardUrl: brandDashboardUrl(id, "seo_plan") }, null, 2) }] };
    }
  );

  server.tool(
    "seo_search_data_reconcile",
    "Re-run the roadmap search-data reconcile now instead of waiting for the weekly run. Uses the last 90 days of real search queries to re-rank SUGGESTED roadmap items, hide items an existing page covers (or that rank top 3), import observed keywords, and add or update `refresh` items for poorly ranking pages. Approved, writing, published and completed items are not re-ranked; per-item overrides (restore/pin/remove via seo_roadmap_edit) are respected. Never rewrites articles: refresh items start only via seo_roadmap_edit action=\"start\". Async (202): poll seo_search_data_status until reconcile.status is completed (a minute or more; summary lists changes). 400 if no search data has synced (connect Search Console or Bing first); 409 if a run is already in progress.",
    { brandId: brandOpt },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/seo/search-data/reconcile`, {});
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );
}
