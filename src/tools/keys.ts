import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { detailParam, projectList, type Projector } from "../detail.js";
import { apiPath } from "../apiPath.js";

export function registerKeyTools(server: McpServer) {
  // ── List API keys ─────────────────────────────────────────────────────────
  server.tool(
    "list_api_keys",
    "List all API keys on the account. Shows prefix, scope, and revocation status. Does NOT show raw tokens. Lists default short; pass detail=medium/full for more fields.",
    { detail: detailParam("short") },
    async ({ detail }) => {
      const data = await api.get<any>(apiPath`/api/agent/v1/keys`);
      const raw = data?.keys ?? [];
      const proj: Projector<unknown> = {
        short: (k) => ({
          id: (k as any).id,
          name: (k as any).clientName ?? (k as any).name ?? "(unnamed)",
        }),
        medium: (k) => ({
          id: (k as any).id,
          name: (k as any).clientName ?? (k as any).name ?? "(unnamed)",
          prefix: (k as any).prefix ? `${(k as any).prefix}...` : null,
          scope: (k as any).scope ?? "write",
          status: (k as any).revokedAt ? "revoked" : "active",
          createdAt: (k as any).createdAt,
          lastUsedAt: (k as any).lastUsedAt ?? null,
        }),
      };
      const text = JSON.stringify({ count: raw.length, detail, keys: projectList(detail, raw, proj) });
      return { content: [{ type: "text" as const, text }] };
    }
  );

  // ── Create API key ────────────────────────────────────────────────────────
  server.tool(
    "create_api_key",
    [
      "Create a new PostKing API key. The raw token (pk_live_*) is returned ONCE in this response and never shown again.",
      "Store it immediately — treat it like a password. Scope: 'write' (default) or 'read'.",
      "Not available over an OAuth connection or with a brand-limited key (the request is refused); create keys from the PostKing dashboard instead.",
    ].join(" "),
    {
      name: z.string().optional().default("postking-mcp").describe("Descriptive name for the key"),
      scope: z.enum(["write", "read"]).optional().default("write").describe("Permission scope"),
    },
    async ({ name, scope }) => {
      const data = await api.post<any>(apiPath`/api/agent/v1/keys`, {
        name,
        clientName: name,
        scope,
      });
      const key = data?.key ?? data;
      const token = data?.token;
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                id: key?.id,
                name: key?.name ?? name,
                scope: key?.scope ?? scope,
                token,
                WARNING: "This is the ONLY time the raw token is shown. Store it now.",
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // ── Revoke API key ────────────────────────────────────────────────────────
  server.tool(
    "revoke_api_key",
    "Permanently revoke an API key. Pass confirm: true to proceed — this is irreversible and any clients using this key will stop working immediately. Not available over an OAuth connection or with a brand-limited key; revoke from the PostKing dashboard instead.",
    {
      keyId: z.string().describe("API key ID from list_api_keys"),
      confirm: z.literal(true).describe("Must be true to confirm revocation"),
    },
    async ({ keyId }) => {
      await api.delete(apiPath`/api/agent/v1/keys/${keyId}`);
      return {
        content: [{ type: "text" as const, text: `API key ${keyId} revoked.` }],
      };
    }
  );
}
