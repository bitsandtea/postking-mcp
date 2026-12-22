/**
 * The free website check: the brand's site against its rivals, plus technical
 * findings. Once per brand, no credits and no plan needed.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { apiPath } from "../apiPath.js";

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

const json = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] });

export function registerSiteCheckTools(server: McpServer) {
  server.tool(
    "site_check_start",
    "Start the free website check: compares the brand's site against rivals and lists technical findings. No credits or plan needed, once per brand: a running or finished check is returned as it is (started=false), only a failed one can be retried. Then poll site_check_status. Needs a brand with a website.",
    { brandId: brandOpt },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      return json(await api.post(apiPath`/api/agent/v1/brands/${id}/site-check`, {}));
    }
  );

  server.tool(
    "site_check_status",
    "Read the free website check (site vs rivals plus technical findings). status: not_started | running | done | failed. result fills in part by part over several minutes: poll every 30s until done or failed, and share parts as they arrive. A missing number means unknown, not zero.",
    { brandId: brandOpt },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      return json(await api.get(apiPath`/api/agent/v1/brands/${id}/site-check`));
    }
  );
}
