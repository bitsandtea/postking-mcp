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
    "List account API keys: prefix, scope, revocation status. No raw tokens. A brand-limited key sees only keys limited to its brands.",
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
    "Create a PostKing API key. The raw token (pk_live_*) is shown ONCE: store it immediately, treat as a password. Refused over OAuth or with a brand-limited key; create keys in the dashboard then.",
    {
      name: z.string().optional().default("postking-mcp"),
      scope: z.enum(["write", "read"]).optional().default("write"),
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
    "Permanently revoke an API key. Irreversible; clients using it stop working immediately. Not available over OAuth or with a brand-limited key; use the PostKing dashboard instead.",
    {
      keyId: z.string().describe("From list_api_keys"),
      confirm: z.literal(true),
    },
    async ({ keyId }) => {
      await api.delete(apiPath`/api/agent/v1/keys/${keyId}`);
      return {
        content: [{ type: "text" as const, text: `API key ${keyId} revoked.` }],
      };
    }
  );
}
