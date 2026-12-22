import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { requireBrandId } from "../state.js";
import { brandDashboardUrl, type DashboardSection } from "../links.js";

const SECTIONS = [
  "overview",
  "seo",
  "seo_competitors",
  "seo_keywords",
  "seo_clusters",
  "seo_briefs",
  "seo_results",
  "posts",
  "blogs",
  "landing_pages",
  "reddit",
  "jobs",
  "weekly_schedule",
  "brandmind",
  "storylines",
  "knowledge",
  "trends",
  "competitors",
  "search_performance",
  "tools",
] as const;

export function registerLinkTools(server: McpServer) {
  server.tool(
    "dashboard_link",
    "Get a browser link to a PostKing dashboard page; don't construct URLs by hand. SEO roadmap/content plan is 'seo_briefs' ('seo' = overview); there is no /seo/roadmap page.",
    {
      section: z
        .enum(SECTIONS)
        .optional()
        .describe(
          "Default 'overview'."
        ),
      brandId: z.string().optional().describe("Brand ID (defaults to active brand)"),
    },
    async ({ section, brandId }) => {
      const id = requireBrandId(brandId);
      const sec: DashboardSection = section ?? "overview";
      const url = brandDashboardUrl(id, sec);
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ url, section: sec, brandId: id }) }],
      };
    }
  );
}
