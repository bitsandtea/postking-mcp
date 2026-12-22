import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { detailParam, projectList, type Projector } from "../detail.js";
import { apiPath } from "../apiPath.js";

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

interface ImageResult {
  id: string;
  url: string;
  alt: string;
  source: string;
  sourceUrl: string;
  width: number;
  height: number;
}

const imageProjector: Projector<ImageResult> = {
  short: (r) => ({ url: r.url, source: r.source }),
  medium: (r) => ({
    url: r.url,
    source: r.source,
    sourceUrl: r.sourceUrl,
    alt: r.alt,
    width: r.width,
    height: r.height,
  }),
};

export function registerImageSuggestionTools(server: McpServer) {
  // ── Search web images (Google Images) ─────────────────────────────────────
  server.tool(
    "search_web_images",
    "Google Images search across the whole web; search_stock_images covers only licensed stock. Returns image URLs, source site and page link. Verify usage rights before publishing. Add a chosen result with import_asset_from_url. detail: short = url+source, medium adds sourceUrl, alt, dimensions, full = raw.",
    {
      brandId: brandOpt,
      query: z.string().describe("e.g. 'startup team meeting'"),
      maxResults: z.number().int().min(1).max(100).optional(),
      gl: z.string().optional().describe("Country bias, e.g. 'us'."),
      hl: z.string().optional().describe("Language code, e.g. 'en'."),
      openLicensedOnly: z
        .boolean()
        .optional()
        .describe("Best-effort filter to openly licensed sources. Not a legal guarantee."),
      detail: detailParam("short"),
    },
    async ({ brandId, query, maxResults, gl, hl, openLicensedOnly, detail }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = { query };
      if (maxResults !== undefined) body.maxResults = maxResults;
      if (gl !== undefined) body.gl = gl;
      if (hl !== undefined) body.hl = hl;
      if (openLicensedOnly !== undefined) body.openLicensedOnly = openLicensedOnly;
      const data = await api.post<any>(apiPath`/api/agent/v1/brands/${id}/image-suggestions`, body);
      const results = (data?.results ?? []) as ImageResult[];
      const result = { count: results.length, detail, results: projectList(detail, results, imageProjector) };
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );
}
