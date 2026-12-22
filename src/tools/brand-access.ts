import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { apiPath } from "../apiPath.js";

const text = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });

export function registerBrandAccessTools(server: McpServer): void {
  server.tool(
    "list_brand_access",
    "List every brand the user owns or admins and whether THIS connection can reach it (accessible true/false). unrestricted:true means the connection already reaches all brands. list_brands only shows reachable ones, so use this to find brands to request.",
    {},
    async () => text(await api.get<unknown>(apiPath`/api/agent/v1/brand-access`))
  );

  server.tool(
    "request_brand_access",
    "Request access to more brands on this connection. Returns confirmUrl: tell the user to open it signed in and press Confirm; nothing changes until then. Only brands the user owns or admins are eligible; others are listed under ineligible with a reason. Afterwards call list_brands, or get_pending_action with requestId (executed = done). No link is returned if the connection is already unrestricted.",
    {
      brandIds: z
        .array(z.string())
        .min(1)
        .optional()
        .describe("Omit for all eligible brands not yet granted."),
    },
    async ({ brandIds }) => text(await api.post<unknown>(apiPath`/api/agent/v1/brand-access/request`, brandIds ? { brandIds } : {}))
  );
}
