import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { apiPath } from "../apiPath.js";

/**
 * Billing tools — credit top-ups + subscription.
 *
 * Canonical agent flow (see `provision-and-pay` skill):
 *   One-off:      billing_list_packs → billing_topup → user pays via Checkout link in browser → billing_wallet (verify credits)
 *   Subscription: billing_list_tiers → billing_subscribe → (user pays via Checkout link) → billing_wallet (verify credits)
 */

export function registerBillingTools(server: McpServer) {
  // ── billing_list_packs ───────────────────────────────────────────────────────
  server.tool(
    "billing_list_packs",
    "List one-off credit top-up packs (SKU, USD price, credits). Show them to the user and call billing_topup with a packSku only after the user explicitly picks one.",
    {},
    async () => {
      const data = await api.get<unknown>(apiPath`/api/agent/v1/billing/packs`);
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── billing_topup ────────────────────────────────────────────────────────────
  server.tool(
    "billing_topup",
    "Start a one-off credit top-up. Never charges a card: returns checkoutUrl for the user to open and pay; credits are added only after payment (confirm with billing_wallet). Only call after the user has chosen a pack: show options via billing_list_packs, never pick for them. Packs: agent_4 $4/160 credits, agent_5 $5/220, agent_25 $25/1200, agent_50 $50/2600.",
    {
      packSku: z
        .enum(["agent_4", "agent_5", "agent_25", "agent_50"]),
    },
    async ({ packSku }) => {
      const data = await api.post<unknown>(apiPath`/api/agent/v1/billing/topup`, { packSku });
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── billing_wallet ───────────────────────────────────────────────────────────
  server.tool(
    "billing_wallet",
    "Credit balance and last ~10 usage rows: { credits, recent }. Use to confirm credits landed after a billing_topup or billing_subscribe checkout is paid (allow a few seconds).",
    {},
    async () => {
      const data = await api.get<unknown>(apiPath`/api/agent/v1/billing/wallet`);
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── billing_list_tiers ───────────────────────────────────────────────────────
  server.tool(
    "billing_list_tiers",
    `List buyable subscription tiers: name, USD price, monthly credits, billing intervals. Tier ids: PRO is sold as "Starter", ENTERPRISE as "Growth"; the id GROWTH is legacy (existing subscribers only). White-label accounts may use other names, so trust this list. Subscribe with billing_subscribe.`,
    {},
    async () => {
      const data = await api.get<unknown>(apiPath`/api/agent/v1/billing/tiers`);
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── billing_subscribe ────────────────────────────────────────────────────────
  server.tool(
    "billing_subscribe",
    "Create a Stripe Checkout link for a PostKing subscription. Never charges a card: the user opens checkoutUrl and pays. Credits refill each billing period; check with billing_wallet after payment.",
    {
      tier: z
        .enum(["GROWTH", "PRO", "ENTERPRISE"])
        .describe("PRO is sold as Starter, ENTERPRISE as Growth; GROWTH is legacy. Check billing_list_tiers for what this account can buy."),
      interval: z
        .enum(["month", "year"])
        .default("month"),
    },
    async ({ tier, interval }) => {
      const data = await api.post<unknown>(apiPath`/api/agent/v1/billing/subscribe`, { tier, interval });
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );
}
