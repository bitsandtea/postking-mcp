import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { apiPath, apiQuery } from "../apiPath.js";

/**
 * Content handoff (feature 198): the queue of content still to be added,
 * updated or removed on a site PostKing does not serve.
 * Loop: handoff_list -> export_* -> publish on the site -> handoff_mark.
 * Proxies `/api/agent/v1/brands/{id}/content/handoff{,/mark}`.
 * Reopening a skipped item is dashboard-only, so there is no status for it here.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

const TYPES = ["blog_article", "side_page", "landing_page"] as const;
const MARK_STATUSES = ["done", "failed", "skipped", "removed"] as const;

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });

const markItem = z.object({
  type: z.enum(TYPES),
  id: z.string().min(1).describe("From handoff_list."),
  status: z.enum(MARK_STATUSES).describe("removed: only for action remove."),
  contentHash: z.string().min(1).optional().describe("Required for done: meta.contentHash of the export you put live."),
  liveUrl: z.string().regex(/^https?:\/\//i).optional().describe("Full http(s) URL where it is live."),
  note: z.string().max(2000).optional().describe("Required for failed: what went wrong. No secrets."),
});

export function registerContentHandoffTools(server: McpServer) {
  // ── handoff_list ─────────────────────────────────────────────────────
  server.tool(
    "handoff_list",
    "List content still to add, update or remove on a site hosted outside PostKing, oldest change first, plus nextStep. Free, read-only. Loop: handoff_list -> export_blog_article / export_side_page / export_landing_page -> publish on their site -> handoff_mark. Ask the user before deleting a page.",
    {
      types: z.array(z.enum(TYPES)).min(1).optional().describe("Default blog_article and side_page."),
      limit: z.number().int().min(1).max(100).optional().describe("Default 25."),
      brandId: brandOpt,
    },
    async ({ types, limit, brandId }) => {
      const id = requireBrandId(brandId);
      const query = new URLSearchParams();
      if (types) query.set("types", types.join(","));
      if (limit !== undefined) query.set("limit", String(limit));
      return json(await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/content/handoff${apiQuery(query)}`));
    }
  );

  // ── handoff_mark ─────────────────────────────────────────────────────
  server.tool(
    "handoff_mark",
    "Record what happened to handoff items. Mark done only what is really live on the site: check the page first. failed keeps the item queued with your note; skipped takes it off the queue. Each item is reported separately in results, so check for ok:false. A url_differs warning means liveUrl is not the URL PostKing links to (expectedUrl).",
    {
      items: z.array(markItem).min(1).max(100),
      brandId: brandOpt,
    },
    async ({ items, brandId }) => {
      const id = requireBrandId(brandId);
      return json(await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/content/handoff/mark`, { items }));
    }
  );
}
