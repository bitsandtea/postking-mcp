import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { detailParam, project, type Detail, type Projector } from "../detail.js";
import { apiPath } from "../apiPath.js";

/**
 * Brand website links — the brand's OFFICIAL profiles and listings (LinkedIn,
 * X, YouTube, Facebook, Instagram, GitHub, Chrome Web Store…). Distinct from
 * the brand's main site URL, which these tools never touch. Recognised
 * profiles feed `Organization.sameAs` in exported JSON-LD.
 *
 * Read-only: get_brand_website_links.
 * Write tools: update_brand_website_links, enrich_brand_website_links.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

interface LinkEntry {
  url: string;
  kind: string;
  platform: string | null;
  inSameAs: boolean;
}
interface LinksResponse {
  links?: LinkEntry[];
  sameAs?: string[];
}

const linkProj: Projector<LinkEntry> = {
  short: (l) => l.url,
  medium: (l) => ({ url: l.url, kind: l.kind, platform: l.platform, inSameAs: l.inSameAs }),
};

function shape(data: LinksResponse | undefined, detail: Detail) {
  const links = Array.isArray(data?.links) ? data.links : [];
  return {
    count: links.length,
    links: links.map((l) => project(detail, l, linkProj)),
    sameAs: Array.isArray(data?.sameAs) ? data.sameAs : [],
  };
}

const urlList = (what: string) => z.array(z.string()).max(100).optional().describe(what);

export function registerWebsiteLinksTools(server: McpServer) {
  server.tool(
    "get_brand_website_links",
    "List the brand's official profile and listing links (social, GitHub, Chrome Web Store, other). Not the main site URL, which these tools never change. `sameAs` in the result is exactly what goes into Organization.sameAs in exported JSON-LD.",
    { detail: detailParam("medium"), brandId: brandOpt },
    async ({ detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<LinksResponse>(apiPath`/api/agent/v1/brands/${id}/website-links`);
      const out = detail === "full" ? data : shape(data, detail);
      return { content: [{ type: "text" as const, text: JSON.stringify({ brandId: id, ...out }) }] };
    }
  );

  server.tool(
    "update_brand_website_links",
    "Add, remove or replace the brand's official profile and app-store listing links (https, max 100 total). Not the main site URL, which never changes. They feed JSON-LD Organization.sameAs, so add only pages that officially represent the brand. URLs are normalized and deduped case-insensitively. Order: replace, remove, add. Pass at least one. Returns links and sameAs.",
    {
      add: urlList("https:// URLs to add. Already-present ones are ignored.").describe("Existing ones ignored."),
      remove: urlList("URLs to remove (matched after normalization, case-insensitive).").describe("Matched after normalization, case-insensitive."),
      replace: urlList("Replace the entire list with exactly these URLs. Use with care.").describe("Replaces the whole list; [] clears it."),
      detail: detailParam("medium"),
      brandId: brandOpt,
    },
    async ({ add, remove, replace, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (add !== undefined) body.add = add;
      if (remove !== undefined) body.remove = remove;
      if (replace !== undefined) body.replace = replace;
      const data = await api.patch<LinksResponse>(apiPath`/api/agent/v1/brands/${id}/website-links`, body);
      const out = detail === "full" ? data : shape(data, detail);
      return { content: [{ type: "text" as const, text: JSON.stringify({ brandId: id, ...out }) }] };
    }
  );

  server.tool(
    "enrich_brand_website_links",
    "Scan the brand's site for official profile links (LinkedIn, X, YouTube, Facebook, Instagram, GitHub) and Chrome Web Store listings, and add new ones. Only adds; never changes or removes existing links or the main site URL. Added links go into JSON-LD sameAs. Returns added links and the resulting set. Fetches live pages, so may take several seconds.",
    { detail: detailParam("medium"), brandId: brandOpt },
    async ({ detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<LinksResponse & {
        added?: string[];
        alreadyPresent?: string[];
        pagesScanned?: number;
      }>(apiPath`/api/agent/v1/brands/${id}/website-links/enrich`, {});
      const out =
        detail === "full"
          ? data
          : {
              added: data?.added ?? [],
              alreadyPresent: data?.alreadyPresent ?? [],
              pagesScanned: data?.pagesScanned ?? 0,
              ...shape(data, detail),
            };
      return { content: [{ type: "text" as const, text: JSON.stringify({ brandId: id, ...out }) }] };
    }
  );
}
