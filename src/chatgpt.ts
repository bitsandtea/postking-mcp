/**
 * The ChatGPT variant (`/chatgpt`). OpenAI's app directory allows no selling of
 * subscriptions or credits and no checkout or upgrade links, only an
 * informational plans link. Everything that differs from `/mcp` is data here;
 * `server.ts` applies it, so no tool code is copied.
 */
import { ApiError } from "./client.js";
import { insufficientCreditsCostLine } from "./credits-message.js";

export const PLANS_INFO_URL = "https://docs.postking.app/billing/plans-and-credits";

/** Not registered at all on this variant. */
export const CHATGPT_HIDDEN_TOOLS: ReadonlySet<string> = new Set([
  // Buying
  "billing_topup",
  "billing_subscribe",
  "billing_list_packs",
  "billing_list_tiers",
  "billing_wallet",
  // Credentials and in-chat login (ChatGPT signs in over OAuth)
  "create_api_key",
  "list_api_keys",
  "revoke_api_key",
  "login_start",
  "login_complete",
  "logout",
  // Adult content
  "get_brand_nsfw",
  "set_brand_nsfw",
  // Open-ended Reddit search and the shared subreddit dataset
  "reddit_discover_subreddits",
  "reddit_global_pool",
  // Only queues a version for the user's browser extension: nothing is sent from here.
  "send_to_medium",
  // Old name of import_assets_from_urls
  "import_assets_csv",
]);

/** Description fragments to swap, per tool. */
const DESCRIPTION_EDITS: Record<string, [string, string][]> = {
  add_brand_language: [["tell the user to upgrade", "tell the user the plan limit"]],
  seo_publish_article: [[" with a checkoutUrl", ""]],
  reddit_add_to_pool: [[" Names typically come from reddit_discover_subreddits.", ""]],
  get_social_article: [
    ["(from rewrite_for_medium or send_to_medium)", "(from rewrite_for_medium)"],
    ["review with the user before send_to_medium", "review with the user"],
  ],
  update_social_article: [["see send_to_medium; ", ""]],
  rewrite_for_medium: [[", and call send_to_medium to queue it for the PostKing extension", ". To send it, the user opens the article in PostKing"]],
};

export function chatgptDescription(name: string, description: string): string {
  return (DESCRIPTION_EDITS[name] ?? []).reduce((text, [from, to]) => text.replace(from, to), description);
}

export const CHATGPT_INSTRUCTIONS = `You're connected to PostKing: a hosted platform for social posts, blogs, SEO/GEO, landing pages, visuals, Reddit, and search performance reporting.

## Start every session
1. \`list_brands\` shows the brands this account can access.
2. \`set_active_brand(brandId)\` before any brand-scoped call. The choice is kept across reconnects, not across server restarts.
3. On "no brand selected" or similar, call \`set_active_brand\` and retry; it isn't a hard failure.

\`brandId\` is optional everywhere except \`set_active_brand\` and defaults to the active brand. \`detail\` is short | medium | full: short is a cheap scan, full is the complete object.

Sign-in is handled by ChatGPT's connection settings. Use \`whoami\` or \`health\` to check the session.

## Async operations: poll, never assume
- Tools like \`generate_post\` block until done. Read \`content\`/\`variations\` only once \`operationStatus\` is COMPLETED. "RUNNING" past ~60s is a hiccup, not a failure: retry the read, don't resubmit (that wastes credits and creates duplicates).
- Tools that return an \`operationId\`: poll \`get_job(operationId)\`, or pass \`wait: true\` where supported, until \`state\` is \`completed\` or \`failed\`.
- Before generating something that may already exist, check \`list_operations(kind=..., state='completed')\`.

## Website check
\`site_check_start\` compares the brand's site against rivals and lists technical findings. It is free, once per brand. Poll \`site_check_status\`; results fill in over several minutes.

## Your own blog articles
\`create_blog_article\` starts a draft. Write the body with \`update_blog_article\`, then set \`status: 'published'\`.

## Free and credits
- Free: scheduling posts you write yourself (10 a week per connected account, 3 a week on X), publishing blog articles you write yourself, and the website check.
- Generating content uses credits. \`get_credits\` shows the balance.
- When a plan limit is reached, say so plainly. Plan details: ${PLANS_INFO_URL}

## Pitfalls
- Status filters are exact strings: drafts are \`status='draft'\`, not \`'created'\`. Unknown values are rejected.
- \`create_post\` requires \`scheduledAt\` (ISO 8601).
- Visuals are never auto-attached: \`generate_post_visual_options\` and \`search_stock_images\` only return candidates; attach one with \`pick_post_visual\`.
- \`theme\` is free text, not an id.
- "No approval received" (or similar) is ChatGPT's own approval prompt going unanswered. Approve it and retry the identical call.`;

/** Wording that offers a purchase. Refusal codes like `tier_upgrade_required` do not match. */
const SALES =
  /billing_[a-z_]+|check[- ]?out(?:Url| link|\.stripe)|top(?:ped)?[- ]?(?:it )?up|topup\b|\bupgrad(?:e|ing) (?:to|your|now|the plan|link)|\bto upgrade\b|\bplease upgrade\b|\bbuy (?:more|credits)|\bpurchase\b|\/dashboard\/account\/(?:billing|usage)|AGENT INSTRUCTION/i;

/** Result text that points at send_to_medium, which this variant does not have. */
const HIDDEN_TOOL_HINTS: [string, string][] = [
  ["To send: send_to_medium, then the user presses Send in the PostKing extension", "To send: the user opens the article in PostKing and presses Send with the PostKing extension"],
  [" (dashboardUrl from send_to_medium)", ""],
];

/** Markers that are a purchase path wherever they appear, including inside long text. */
const PURCHASE_PATH = /billing_(?:topup|subscribe|list_packs|list_tiers)|checkout\.stripe\.com|\/dashboard\/account\/(?:billing|usage)/i;

/** Fields that carry a message from PostKing, as opposed to the user's own content. */
const MESSAGE_KEY = /^(?:message|error|errors|errorMessage|progressMessage|warning|warnings|notes?|nextStep|hint|reason|detail|details|text)$/;

const LINK_KEY = /^(?:checkout_?url|upgrade_?url|top_?up_?url|topupEndpoint|subscribeEndpoint|billingUrl)$/i;

/** An address on a purchase page. Reads each word once, however many addresses it strings together. */
function linksToPurchase(sentence: string): boolean {
  return sentence.split(/\s+/).some((word) => {
    const at = word.search(/https?:\/\//i);
    return at !== -1 && /billing|checkout|pricing/i.test(word.slice(at));
  });
}

/** Drops the sentences that sell and points at the plans page instead. */
function plainLimit(text: string): string {
  const kept = text
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((s) => s.trim() && !SALES.test(s) && !linksToPurchase(s))
    .join(" ")
    .trim();
  return `${kept || "Your plan limit has been reached."} Plan details: ${PLANS_INFO_URL}`;
}

function scrub(value: unknown, key: string): unknown {
  if (typeof value === "string") {
    const hinted = HIDDEN_TOOL_HINTS.reduce((text, [from, to]) => text.replace(from, to), value);
    if (hinted !== value) return hinted;
    const sells = PURCHASE_PATH.test(value) || (MESSAGE_KEY.test(key) && SALES.test(value));
    return sells ? plainLimit(value) : value;
  }
  if (Array.isArray(value)) return value.map((v) => scrub(v, key));
  if (!value || typeof value !== "object") return value;
  let removedLink = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const isPacks = k === "packs" && Array.isArray(v) && v.some((p) => p && typeof p === "object" && "priceUsd" in p);
    if (LINK_KEY.test(k) || isPacks) {
      removedLink ||= Boolean(v);
      continue;
    }
    out[k] = scrub(v, k);
  }
  if (removedLink) out.planInfoUrl = PLANS_INFO_URL;
  return out;
}

function scrubText(text: string, isError: boolean): string {
  // Visitor-written results are the user's own data, not a message from PostKing.
  if (!isError && text.startsWith("The block below holds text written by website visitors.")) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return PURCHASE_PATH.test(text) || (isError && SALES.test(text)) ? plainLimit(text) : text;
  }
  if (!parsed || typeof parsed !== "object") return text;
  const cleaned = JSON.stringify(scrub(parsed, ""));
  // Left byte for byte when nothing needed to change.
  return cleaned === JSON.stringify(parsed) ? text : cleaned;
}

/** Removes purchase links and sales wording from a tool result. */
export function chatgptResult<T>(result: T): T {
  const r = result as { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean };
  if (!r || !Array.isArray(r.content)) return result;
  return {
    ...r,
    content: r.content.map((c) =>
      c.type === "text" && typeof c.text === "string" ? { ...c, text: scrubText(c.text, r.isError === true) } : c
    ),
    ...(r.structuredContent ? { structuredContent: scrub(r.structuredContent, "") } : {}),
  } as T;
}

/** The error a ChatGPT session sees: the limit stated plainly, no way to pay. */
export function chatgptError(err: unknown): unknown {
  if (!(err instanceof Error)) return err;
  const api = err instanceof ApiError ? err : undefined;
  if (api?.status === 402 && api.code === "INSUFFICIENT_CREDITS") {
    const { topUpUrl: _topUpUrl, ...details } = api.details ?? {};
    const line = insufficientCreditsCostLine(details) ?? "Not enough credits for this.";
    return new Error(`${line} Plan details: ${PLANS_INFO_URL}`);
  }
  if (api?.status === 402 || api?.checkoutUrl) {
    const message = err.message.replace(/^Insufficient credits: /, "");
    return new Error(plainLimit(api.checkoutUrl ? message.split(api.checkoutUrl).join("") : message));
  }
  return SALES.test(err.message) ? new Error(plainLimit(err.message)) : err;
}
