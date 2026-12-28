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

  // Replace stored content or settings, so a previous value can be lost.
  edit_theme: DESTRUCTIVE,
  set_domain_revalidate_secret: DESTRUCTIVE,
  update_publication: DESTRUCTIVE,
  update_blog_category: DESTRUCTIVE,
  update_blog_author: DESTRUCTIVE,
  blog_cta_update: DESTRUCTIVE,
  redirect_create: DESTRUCTIVE,
  seo_edit_keyword: DESTRUCTIVE,
  seo_approve_briefs: DESTRUCTIVE,
  seo_resolve_brief_truths: DESTRUCTIVE,
  seo_auto_assign_cta: DESTRUCTIVE,
  seo_set_source_policy: DESTRUCTIVE,
  set_weekly_schedule: DESTRUCTIVE,
  upload_asset_abort: DESTRUCTIVE,
  tag_asset: DESTRUCTIVE,
  pick_post_visual: DESTRUCTIVE,
  reddit_set_post_media: DESTRUCTIVE,
  storyline_update_line_item: DESTRUCTIVE,
  template_update: DESTRUCTIVE,
  set_brand_content_language: DESTRUCTIVE,
  set_brand_mediums: DESTRUCTIVE,
  set_brand_nsfw: DESTRUCTIVE,
  set_business_type: DESTRUCTIVE,
  set_default_blog_author: DESTRUCTIVE,
  set_side_page_author_defaults: DESTRUCTIVE,
  set_publication_hosting_mode: DESTRUCTIVE,
  set_landing_page_distribution: DESTRUCTIVE,
  set_landing_page_section: DESTRUCTIVE,
  set_lp_section_layout: DESTRUCTIVE,
  set_related_pages_settings: DESTRUCTIVE,
  set_side_page_section: DESTRUCTIVE,
  set_side_page_footer_label: DESTRUCTIVE,
  set_side_page_state: DESTRUCTIVE,
  seo_set_market_settings: DESTRUCTIVE,
  seo_set_publication_target: DESTRUCTIVE,
  edit_landing_page: DESTRUCTIVE,
  edit_side_page: DESTRUCTIVE,
  edit_block: DESTRUCTIVE,
  reorder_blocks: DESTRUCTIVE,
  update_asset: DESTRUCTIVE,
  storyline_update: DESTRUCTIVE,
  competitor_update: DESTRUCTIVE,
  tool_update: DESTRUCTIVE,
  switch_domain_hosting_mode: DESTRUCTIVE,
  connect_domain_to_publication: DESTRUCTIVE,
  connect_landing_page_domain: DESTRUCTIVE,
  assign_asset_to_slot: DESTRUCTIVE,
  reschedule_post: DESTRUCTIVE,
  publish_landing_page: DESTRUCTIVE,
  tool_publish: DESTRUCTIVE,
  apply_vibe_edit: DESTRUCTIVE,
  regenerate_landing_page: DESTRUCTIVE,
  convert_landing_page_to_sections: DESTRUCTIVE,
  regenerate_post_visual: DESTRUCTIVE,
  generate_side_page: DESTRUCTIVE,
  seo_generate_side_page: DESTRUCTIVE,
  create_comparison_page: DESTRUCTIVE,
  create_side_page_translation: DESTRUCTIVE,
  import_landing_page_html: DESTRUCTIVE,
  import_landing_page_bundle: DESTRUCTIVE,
  seo_roadmap_edit: DESTRUCTIVE,
  seo_reject_cluster: DESTRUCTIVE,
  seo_bulk_reject_clusters: DESTRUCTIVE,
  seo_unapprove_cluster: DESTRUCTIVE,
  seo_categorize: DESTRUCTIVE,
  seo_tag_geography: DESTRUCTIVE,
  seo_search_data_reconcile: DESTRUCTIVE,
  storyline_generate_brief: DESTRUCTIVE,
  storyline_generate_strategy: DESTRUCTIVE,
  competitor_probe_classify: DESTRUCTIVE,
  competitor_refresh: DESTRUCTIVE,
  competitor_recompute_comparison: DESTRUCTIVE,
  competitor_generate_overview: DESTRUCTIVE,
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
  "import_assets_from_urls",
  // Fetches, searches or researches outside PostKing while it works.
  "create_post",
  "generate_side_page",
  "seo_generate_side_page",
  "create_comparison_page",
  "reddit_rewrite",
  "generate_blog_post",
  "generate_post_visual_options",
  "regenerate_post_visual",
  "seo_generate_keywords",
  "seo_gap",
  "seo_competitor",
  "seo_write_article",
  "seo_approve_cluster",
  "seo_bulk_approve_clusters",
  "seo_roadmap_create_brief",
  "seo_roadmap_edit",
  "seo_create_custom_brief",
  "seo_regenerate_brief",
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
  "set_related_pages_settings",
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
