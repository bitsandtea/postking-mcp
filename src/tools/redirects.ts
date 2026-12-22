import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { describeRedirect, type RedirectInfo } from "../redirect-shared.js";
import { apiPath, apiQuery } from "../apiPath.js";

const brandOpt = z.string().optional().describe("Brand ID (uses active brand if omitted)");

/** Row shape returned by the redirects API (feature 163 D1). */
function project(r: Record<string, unknown>): Record<string, unknown> {
  return r;
}

export function registerRedirectTools(server: McpServer) {
  server.tool(
    "redirect_create",
    "Create or replace a redirect (same source replaces), or mark a URL gone (410). Live content wins over a redirect on the same URL. Chains are flattened; self-loops rejected. Unpublishing, deleting and slug changes already create redirects (see their redirectTo); use this for manual cases like migrated URLs. Takes effect within about 60s.",
    {
      source: z.string().min(1).describe(`Path "/old" (all brand hosts) or full URL (that host only).`),
      target: z.string().optional().describe("Full http(s) URL or /path. Required unless status 410."),
      status: z.union([z.literal(301), z.literal(302), z.literal(410)]).optional().describe("301 permanent (default), 302 temporary, 410 gone."),
      brandId: brandOpt,
    },
    async ({ source, target, status, brandId }) => {
      if (status !== 410 && !target) {
        throw new Error("target is required unless status is 410 (gone).");
      }
      const id = requireBrandId(brandId);
      const data = await api.post<{ redirect?: RedirectInfo }>(apiPath`/api/agent/v1/brands/${id}/redirects`, {
        source,
        target,
        status,
      });
      const r = data?.redirect;
      return {
        content: [
          {
            type: "text" as const,
            text: r ? `Redirect saved: ${describeRedirect(r)}\n${JSON.stringify(r, null, 2)}` : JSON.stringify(data, null, 2),
          },
        ],
      };
    }
  );

  server.tool(
    "redirect_list",
    "List a brand's redirects (manual, and auto-created on unpublish, delete or slug change), newest first, with hit counts. Filter by contentType and contentId for one page.",
    {
      limit: z.number().int().min(1).max(200).optional(),
      cursor: z.string().optional().describe("nextCursor from the previous page"),
      contentType: z.enum(["article", "side_page", "landing_page"]).optional(),
      contentId: z.string().optional(),
      brandId: brandOpt,
    },
    async ({ limit, cursor, contentType, contentId, brandId }) => {
      const id = requireBrandId(brandId);
      const qs = new URLSearchParams();
      if (limit !== undefined) qs.set("limit", String(limit));
      if (cursor) qs.set("cursor", cursor);
      if (contentType) qs.set("contentType", contentType);
      if (contentId) qs.set("contentId", contentId);
      const q = qs.toString();
      const data = await api.get<{ redirects?: Record<string, unknown>[]; nextCursor?: string | null }>(
        apiPath`/api/agent/v1/brands/${id}/redirects${apiQuery(q)}`
      );
      const redirects = Array.isArray(data?.redirects) ? data.redirects.map(project) : [];
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ count: redirects.length, redirects, nextCursor: data?.nextCursor ?? null }, null, 2),
          },
        ],
      };
    }
  );

  server.tool(
    "redirect_delete",
    "Delete a redirect by id (from redirect_list or the `redirect` field of an unpublish/delete response). The old URL goes back to 404 (or to live content, if any).",
    {
      redirectId: z.string().min(1).describe("Redirect ID"),
      brandId: brandOpt,
    },
    async ({ redirectId, brandId }) => {
      const id = requireBrandId(brandId);
      await api.delete(apiPath`/api/agent/v1/brands/${id}/redirects/${redirectId}`);
      return { content: [{ type: "text" as const, text: `Redirect ${redirectId} deleted.` }] };
    }
  );
}
