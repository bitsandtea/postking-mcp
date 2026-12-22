/**
 * Central classifier that assigns MCP `ToolAnnotations` (title, readOnlyHint,
 * destructiveHint, idempotentHint, openWorldHint) to every tool by name.
 *
 * This exists so 269 `server.tool(...)` call sites don't each need to declare
 * annotations by hand — `src/server.ts`'s `server.tool` wrapper calls
 * `annotationsFor(name)` for every registration and splices the result in.
 * Without any annotations, MCP clients can't tell a read from a destructive
 * write, so every tool call gets gated behind the same approval prompt —
 * see the "No approval received" note in this server's `instructions`.
 *
 * Classification order: explicit per-name override table first, then
 * name-prefix/token rules, then a safe default (a plain write: not read-only,
 * not destructive, not idempotent).
 */
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

type Hints = Pick<ToolAnnotations, "readOnlyHint" | "destructiveHint" | "idempotentHint">;

const READ_ONLY: Hints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
const DESTRUCTIVE: Hints = { readOnlyHint: false, destructiveHint: true, idempotentHint: false };
const WRITE: Hints = { readOnlyHint: false, destructiveHint: false, idempotentHint: false };

// Exact-name overrides checked before any prefix/token rule. Only needed for
// names the general rules below can't reach (no read/list/get token, no
// delete/restore token, etc). Some entries here are also independently
// covered by the general rules — kept explicit anyway per spec, harmless.
const EXPLICIT_HINTS: Record<string, Hints> = {
  health: READ_ONLY,
  whoami: READ_ONLY,
  dashboard_link: READ_ONLY,
  trends_list: READ_ONLY,
  web_search: READ_ONLY,
  reddit_global_pool: READ_ONLY,
  reddit_performance: READ_ONLY,
  seo_estimate_research_cost: READ_ONLY,
  storyline_estimate: READ_ONLY,
  competitor_comparison_sources: READ_ONLY,
  billing_wallet: READ_ONLY,
  billing_list_packs: READ_ONLY,
  billing_list_tiers: READ_ONLY,

  // Undoes a soft delete (clears deletedAt + rejection memory) rather than
  // overwriting current data the way restore_lp_version/restore_side_page_version
  // do — a benign write, not destructive. Needs an explicit override since the
  // name ends in "_restore" and would otherwise hit the generic
  // restore-is-destructive rule below. Mirrors seo_restore_cluster/
  // seo_restore_keyword, which are plain writes for the same reason.
  brand_truth_restore: WRITE,
  // Brings an archived storyline back: nothing is lost.
  storyline_restore: WRITE,

  // Overwrite or remove existing content despite names with no delete token.
  update_post: DESTRUCTIVE,
  set_post_cards: DESTRUCTIVE,
  edit_post_card: DESTRUCTIVE,
  update_blog_article: DESTRUCTIVE,
  refresh_blog_article: DESTRUCTIVE,
  enrich_blog_article: DESTRUCTIVE,
  update_social_article: DESTRUCTIVE,
  reddit_edit_draft: DESTRUCTIVE,
  seo_merge_clusters: DESTRUCTIVE,
  seo_edit_cluster: DESTRUCTIVE,
  seo_bulk_edit_keywords: DESTRUCTIVE,
  seo_edit_brief: DESTRUCTIVE,
  seo_regenerate_brief: DESTRUCTIVE,
  storyline_set_brief: DESTRUCTIVE,
  storyline_edit_brief: DESTRUCTIVE,
  storyline_edit_strategy: DESTRUCTIVE,
  storyline_regenerate_line_item: DESTRUCTIVE,
  knowledge_update: DESTRUCTIVE,
  brand_truth_update: DESTRUCTIVE,
  edit_audience: DESTRUCTIVE,
  set_social_media_rules: DESTRUCTIVE,
  update_brand_website_links: DESTRUCTIVE,

  // Runs a live Google URL Inspection and spends one of the property's daily
  // checks — a write, despite the read-only "search_" prefix.
  search_index_check: WRITE,

  // Reports and renders that change nothing, despite names with no read token.
  social_performance: READ_ONLY,
  social_account_history: READ_ONLY,
  social_post_performance: READ_ONLY,
  seo_check_cannibalization: READ_ONLY,
  seo_cannibalization_report: READ_ONLY,
  seo_roadmap_stats: READ_ONLY,
  tool_runs: READ_ONLY,
  tool_leads: READ_ONLY,

  // Replaces a draft's body and re-queues it: same input, same result.
  reply_draft_update: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },

  // Sets a status on an update: repeating the same call gives the same result.

  revoke_api_key: DESTRUCTIVE,
  disconnect_social_account: DESTRUCTIVE,
  remove_brand_language: DESTRUCTIVE,
  ai_visibility_topic_remove: DESTRUCTIVE,
  reddit_remove_from_pool: DESTRUCTIVE,
  cancel_post: DESTRUCTIVE,
  cancel_job: DESTRUCTIVE,
  reply_draft_cancel: DESTRUCTIVE,
  clear_post_visual: DESTRUCTIVE,
  seo_bulk_delete_keywords: DESTRUCTIVE,
  logout: DESTRUCTIVE,
};

// Prefixes (name must START with these) that make a tool read-only.
const READ_ONLY_PREFIXES = ["list_", "get_", "view_", "search_", "check_", "preview_", "export_"];

// Underscore-delimited tokens that make a tool read-only wherever they occur
// (prefix, infix, or suffix) — e.g. `seo_get_brief`, `brand_truth_list`,
// `storyline_get_strategy`. `list_`/`get_` above are the prefix-only forms;
// these tokens generalize that to the infix/suffix cases the prefix rules miss.
const READ_ONLY_TOKENS = new Set(["get", "list"]);

// Underscore-delimited tokens that make a tool destructive wherever they
// occur — covers `delete_x`, `x_delete`, and `x_delete_y` alike.
const DESTRUCTIVE_TOKENS = new Set(["delete"]);

function tokens(name: string): string[] {
  return name.split("_");
}

function hasToken(name: string, token: string): boolean {
  return tokens(name).includes(token);
}

function classifyHints(name: string): Hints {
  const override = EXPLICIT_HINTS[name];
  if (override) return override;

  if (READ_ONLY_PREFIXES.some((prefix) => name.startsWith(prefix))) return READ_ONLY;
  if (tokens(name).some((t) => READ_ONLY_TOKENS.has(t))) return READ_ONLY;
  if (name.endsWith("_status")) return READ_ONLY;

  if (tokens(name).some((t) => DESTRUCTIVE_TOKENS.has(t))) return DESTRUCTIVE;
  // Version-restore tools overwrite the current draft — treat like a
  // destructive write even though the name carries no "delete" token.
  if (name.startsWith("restore_") || name.endsWith("_restore")) return DESTRUCTIVE;

  return WRITE;
}

// Tools that reach outside PostKing itself: the open web, third-party services,
// social platforms, DNS, or anything the public can see.
const OPEN_WORLD_EXACT = new Set([
  // Reads the open web or a third party.
  "web_search",
  "search_web_images",
  "search_stock_images",
  "search_google_ai",
  "search_index_check",
  "trends_list",
  "check_ai_content",
  "ai_visibility_run",
  "reddit_discover_subreddits",
  "reddit_generate_pool",
  "reddit_add_to_pool",
  "onboard_brand",
  "site_check_start",
  "enrich_brand_website_links",
  "competitor_add",
  "competitor_analyze",
  "competitor_refresh",
  "import_asset_from_url",
  "import_assets_csv",
  "import_blog_articles",
  "import_landing_page_bundle",
  "import_landing_page_html",
  "import_side_page_html",
  "repurpose_content",
  // Posts, schedules or replies on social and community sites.
  "approve_post",
  "schedule_post",
  "reschedule_post",
  "update_post",
  "cancel_post",
  "delete_post",
  "generate_bulk_posts",
  "reply_to_x_post",
  "disconnect_social_account",
  "set_weekly_schedule",
  "enable_weekly_schedule",
  "disable_weekly_schedule",
  "delete_weekly_schedule",
  "run_weekly_schedule_day",
  "send_to_medium",
  "reply_draft_create",
  "reply_draft_update",
  "reply_draft_cancel",
  // Changes what the public sees on a blog.
  "update_blog_article",
  "schedule_blog_article",
  "delete_blog_article",
  "refresh_blog_article",
  "enrich_blog_article",
  "seo_publish_article",
  "seo_approve_briefs",
  "seo_auto_assign_cta",
  "blog_cta_add",
  "blog_cta_update",
  "blog_cta_delete",
  "create_blog_category",
  "update_blog_category",
  "delete_blog_category",
  "update_blog_author",
  "update_publication",
  "set_publication_hosting_mode",
  // Changes a live page, tool, domain or URL.
  "edit_landing_page",
  "delete_landing_page",
  "set_landing_page_distribution",
  "edit_side_page",
  "delete_side_page",
  "set_side_page_state",
  "set_side_page_footer_label",
  "set_side_page_author_defaults",
  "create_side_page_translation",
  "assign_asset_to_slot",
  "set_business_type",
  "update_brand_website_links",
  "tool_publish",
  "tool_update",
  "tool_delete",
  "add_domain",
  "verify_domain",
  "delete_domain",
  "switch_domain_hosting_mode",
  "connect_domain_to_publication",
  "connect_landing_page_domain",
  "redirect_create",
  "redirect_delete",
]);
const OPEN_WORLD_PREFIXES = ["publish_", "competitor_probe"];

function isOpenWorld(name: string): boolean {
  if (OPEN_WORLD_EXACT.has(name)) return true;
  return OPEN_WORLD_PREFIXES.some((prefix) => name.startsWith(prefix));
}

// Small overrides for titles that read badly under the default
// snake_case -> "Sentence case" conversion. Kept intentionally tiny — the
// derived default (below) handles everything else.
const TITLE_OVERRIDES: Record<string, string> = {
  whoami: "Who am I",
  health: "Server health",
  blog_cta_list: "Blog CTA list",
  blog_cta_update: "Blog CTA update",
  blog_cta_add: "Blog CTA add",
  blog_cta_delete: "Blog CTA delete",
};

function toTitle(name: string): string {
  const override = TITLE_OVERRIDES[name];
  if (override) return override;

  let rest = name;
  let prefix = "";
  if (rest.startsWith("seo_")) {
    prefix = "SEO ";
    rest = rest.slice("seo_".length);
  }

  const words = rest.split("_").map((word) => (word === "lp" ? "landing page" : word));
  const text = words.join(" ");

  if (prefix) return prefix + text;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Pure function: derive full MCP tool annotations for a tool by its
 * registered name. No side effects — safe to unit test directly.
 */
export function annotationsFor(name: string): ToolAnnotations {
  const hints = classifyHints(name);
  return {
    title: toTitle(name),
    readOnlyHint: hints.readOnlyHint,
    destructiveHint: hints.destructiveHint,
    idempotentHint: hints.idempotentHint,
    openWorldHint: isOpenWorld(name),
  };
}
