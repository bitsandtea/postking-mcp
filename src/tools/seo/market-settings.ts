import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../../client.js";
import { requireBrandId } from "../../state.js";
import { apiPath } from "../../apiPath.js";
import { unionError } from "../../inputSchemas.js";

/**
 * SEO Market/Language Targeting (feature 96, widened to v2 multi-language by
 * feature 104/110). Configures which (location, language) SEO markets a
 * brand's keyword research pulls from — the missing prerequisite step ahead
 * of seo_estimate_research_cost / seo_generate_keywords.
 *
 * A "market" is a `(location, language)` pair, e.g. Germany + German. This is
 * NOT the same thing as PostKing's content-language field (`en`, `pt-BR`,
 * etc. — see src/languages.ts): the `languageCode` on a market is in
 * DataForSEO's vocabulary, which has no `pt-BR` — Brazil is location 2076 +
 * language "pt". If you're holding a content-language code and need the
 * matching market language, map it: en->en, es->es, pt-BR->pt, de->de,
 * fr->fr (the main app keeps this mapping as
 * CONTENT_LANGUAGE_TO_DATAFORSEO_LANGUAGE in src/const/languages.ts).
 *
 * Only a curated set of (location, language) pairs is accepted by the
 * server today — anything else is rejected:
 *   Germany   2276 / "de"
 *   France    2250 / "fr"
 *   Spain     2724 / "es"
 *   Brazil    2076 / "pt"
 *   US        2840 / "en"
 *
 * Flow: seo_set_market_settings (configure markets) -> seo_estimate_research_cost
 * (language) -> seo_generate_keywords (language). seo_estimate_research_cost
 * already tells the agent when a language has zero configured markets; this
 * is how the agent fixes that.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

const seoMarketObject = z.object({
  locationCode: z
    .number()
    .describe("e.g. 2276 Germany, 2840 US."),
  countryCode: z.string().min(1).describe("ISO alpha-2 uppercase, e.g. 'DE'."),
  label: z.string().min(1).describe("Market name, e.g. 'Germany'."),
  languageCode: z
    .string()
    .min(1)
    .describe(
      "SEO-market language code, e.g. 'de', 'pt'."
    ),
});

export function registerSeoMarketSettingsTools(server: McpServer) {
  // ── Read current market settings ──────────────────────────────────────────
  server.tool(
    "seo_get_market_settings",
    "Read the brand's SEO keyword-research markets ((location, language) pairs). Returns { settings, resolved }: settings is null if never configured (Global = single US/en pull); resolved is { isGlobal, markets }. Call before seo_estimate_research_cost / seo_generate_keywords with a `language` that may have no market, or before seo_set_market_settings. Requires a paid plan; on a payment-required error, tell the user rather than retrying.",
    {
      brandId: brandOpt,
    },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/seo/market-settings`);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Set market settings ───────────────────────────────────────────────────
  server.tool(
    "seo_set_market_settings",
    "Set the brand's SEO markets, the (location, language) pairs seo_generate_keywords pulls from (needed when seo_estimate_research_cost shows pairCount 0). markets = 'global' (single US/en, the default) or 1-3 pairs, only from: Germany 2276/de, France 2250/fr, Spain 2724/es, Brazil 2076/pt, US 2840/en. languageCode is the SEO-market code: no 'pt-BR', use 'pt'. Plan caps both pair count (1-3) and distinct languages (Trial/Legacy Growth 1, Starter (PRO) 2, Growth (ENTERPRISE) all supported languages). Paid plan required; on payment error tell the user, don't retry. Then seo_estimate_research_cost(language), seo_generate_keywords(language).\nDropping a language that has researched keywords returns 400 with droppedLanguages: show the list to the user and stop. Resend with confirmDropLanguages only after they explicitly confirm.",
    {
      markets: z
        .union([z.literal("global"), z.array(seoMarketObject).min(1).max(3)], { error: unionError })
        .describe(
          "'global', or 1-3 allowed pairs."
        ),
      confirmDropLanguages: z
        .array(z.string())
        .optional()
        .describe(
          "Language codes to drop (SEO-market codes, e.g. 'en', not 'pt-BR'). Omit normally. Only after a 400 AND the user's explicit confirmation; never auto-retry with it."
        ),
      brandId: brandOpt,
    },
    async ({ markets, confirmDropLanguages, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = { markets };
      if (confirmDropLanguages !== undefined) body.confirmDropLanguages = confirmDropLanguages;
      const data = await api.put<unknown>(apiPath`/api/agent/v1/brands/${id}/seo/market-settings`, body);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );
}
