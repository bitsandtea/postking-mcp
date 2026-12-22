import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { detailParam, projectList, type Projector } from "../detail.js";
import { apiPath } from "../apiPath.js";

type Row = Record<string, unknown>;

function pickKeys(o: Row, keys: string[]): Row {
  const out: Row = {};
  for (const k of keys) if (o[k] !== undefined) out[k] = o[k];
  return out;
}

const SHORT_KEYS = ["accountId", "platform", "type", "handle", "status"];
const MEDIUM_KEYS = [...SHORT_KEYS, "name", "followers", "lastSyncAt", "statusSince", "metricsStatus", "metricsError", "metricsStaleSince"];

/** The route returns { success, accounts: [...] }; tolerate a bare array too. */
function unwrapAccounts(data: unknown): Row[] {
  const list = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as Row).accounts)
      ? ((data as Row).accounts as unknown[])
      : [];
  return list.filter((a): a is Row => !!a && typeof a === "object");
}

export function registerSocialTools(server: McpServer) {
  server.tool(
    "check_social_accounts",
    "List the brand's social accounts and health, including ones needing reconnect. Only status 'connected' can publish; for token_expired, sync_failing, disconnected or session_invalid call generate_connect_link. Check before posting. Returns accountId (for social_account_history, social_post_performance), platform, type (personal|company|page), handle, status. detail=medium adds name, followers, lastSyncAt, statusSince, metricsStatus (ok|sync_failing|not_collected: metric syncing, separate from status), metricsError, metricsStaleSince; full adds lastError, metricsAvailable, connectedAt, isDefaultForPlatform. For metrics use social_performance.",
    {
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
      detail: detailParam("short"),
    },
    async ({ brandId, detail }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/social-accounts`);
      const raw = unwrapAccounts(data);
      const proj: Projector<Row> = {
        short: (a) => pickKeys(a, SHORT_KEYS),
        medium: (a) => pickKeys(a, MEDIUM_KEYS),
      };
      const text = JSON.stringify({ count: raw.length, detail, accounts: projectList(detail, raw, proj) });
      return { content: [{ type: "text" as const, text }] };
    }
  );

  server.tool(
    "generate_connect_link",
    "Get a browser link for connecting a social account. Give the url to the user to finish in their browser. It doesn't log anyone in: the account owner must be signed in to PostKing. Reusable.",
    {
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
      platform: z
        .enum(["linkedin", "x", "instagram", "threads", "facebook", "tiktok", "youtube"])
        .optional(),
    },
    async ({ brandId, platform }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (platform) body.platform = platform;
      const data = await api.post(
        apiPath`/api/agent/v1/brands/${id}/social-accounts/connect-link`,
        body
      );
      return {
        content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
      };
    }
  );

  server.tool(
    "disconnect_social_account",
    "Disconnect a social account by its account ID.",
    {
      accountId: z.string().describe("Social account ID to disconnect"),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ accountId, brandId }) => {
      const id = requireBrandId(brandId);
      await api.delete(apiPath`/api/agent/v1/brands/${id}/social-accounts/${accountId}`);
      return {
        content: [{ type: "text" as const, text: `Account ${accountId} disconnected.` }],
      };
    }
  );
}
