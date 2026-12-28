/**
 * Which category each tool belongs to, and what `/mcp/lite` lists directly.
 * Every tool is in exactly one category (test/lite.test.ts holds the line).
 */
export const CATEGORIES = {
  core: {
    covers: "Brand selection and info, credits, jobs, voices, login health, brand access",
    tools: [
      "list_brands", "set_active_brand", "get_brand_info", "health", "whoami", "get_credits",
      "billing_topup", "get_job", "list_operations", "cancel_job", "get_pending_action",
      "dashboard_link", "list_voices", "list_brand_access", "request_brand_access",
    ],
  },
  social: {
    covers: "Posts, scheduling, accounts, weekly plan, social stats, LinkedIn/X/Medium articles",
    tools: [
      "generate_post", "generate_bulk_posts", "create_post", "list_posts", "get_post",
      "approve_post", "reschedule_post", "update_post", "schedule_post", "reply_to_x_post",
      "cancel_post", "delete_post", "get_calendar", "repurpose_content", "check_social_accounts",
      "generate_connect_link", "disconnect_social_account", "get_social_media_rules",
      "set_social_media_rules", "trends_list", "get_weekly_schedule", "set_weekly_schedule",
      "enable_weekly_schedule", "disable_weekly_schedule", "delete_weekly_schedule",
      "run_weekly_schedule_day", "social_performance", "social_account_history",
      "social_post_performance", "generate_social_article", "get_social_article",
      "list_social_articles", "rewrite_for_medium", "send_to_medium", "update_social_article",
    ],
  },
  images: {
    covers: "Post visuals, carousels, image library, stock and web images",
    tools: [
      "generate_post_visual_options", "regenerate_post_visual", "pick_post_visual",
      "clear_post_visual", "list_post_cards", "edit_post_card", "set_post_cards",
      "generate_post_carousel", "suggest_assets_for_post", "list_assets", "view_asset",
      "upload_asset", "upload_asset_begin", "upload_asset_chunk", "upload_asset_finish",
      "upload_asset_abort", "import_asset_from_url", "import_assets_csv",
      "import_assets_from_urls", "tag_asset",
      "update_asset", "delete_asset", "list_asset_tags", "search_stock_images", "search_web_images",
    ],
  },
  writing: {
    covers: "Rewrite, humanize, AI check, themes, templates",
    tools: [
      "generate_text", "rewrite_with_voice", "rewrite_text", "humanize_text", "check_ai_content",
      "web_search", "list_themes", "edit_theme", "delete_theme", "generate_themes", "template_list",
      "template_create", "template_update", "template_delete", "template_extract", "template_pick",
    ],
  },
  reddit: {
    covers: "Subreddit pool, rewrites, reply drafts, Reddit stats",
    tools: [
      "reddit_get_pool", "reddit_generate_pool", "reddit_global_pool", "reddit_suggest",
      "reddit_rewrite", "reddit_list_posts", "reddit_edit_draft", "reddit_set_post_media",
      "reddit_discover_subreddits", "reddit_add_to_pool", "reddit_remove_from_pool",
      "reddit_performance", "reply_draft_create", "reply_drafts_list", "reply_draft_cancel",
      "reply_draft_update",
    ],
  },
  blog: {
    covers: "Articles, publications, authors, categories, article CTAs",
    tools: [
      "list_blogs", "create_publication", "update_publication", "set_publication_hosting_mode",
      "delete_publication", "list_publications", "generate_blog_post", "refresh_blog_article",
      "enrich_blog_article", "create_blog_article", "get_blog_article", "update_blog_article", "schedule_blog_article",
      "delete_blog_article", "list_blog_authors", "create_blog_author", "update_blog_author",
      "generate_blog_author", "set_default_blog_author", "list_blog_categories",
      "create_blog_category", "update_blog_category", "delete_blog_category",
      "list_publishing_connections", "publish_blog_article", "import_blog_articles",
      "get_blog_status", "blog_cta_list", "blog_cta_update", "blog_cta_add", "blog_cta_delete",
    ],
  },
  "seo-research": {
    covers: "Keywords, clusters, markets, competitor gaps",
    tools: [
      "seo_add_seeds", "seo_generate_keywords", "seo_estimate_research_cost", "seo_list_keywords",
      "seo_edit_keyword", "seo_delete_keyword", "seo_bulk_delete_keywords", "seo_restore_keyword",
      "seo_bulk_edit_keywords", "seo_list_keyword_ids", "seo_tag_geography", "seo_categorize",
      "seo_generate_clusters", "seo_create_cluster", "seo_edit_cluster", "seo_merge_clusters",
      "seo_delete_cluster", "seo_list_clusters", "seo_bulk_approve_clusters", "seo_approve_cluster",
      "seo_reject_cluster", "seo_bulk_reject_clusters", "seo_unapprove_cluster",
      "seo_restore_cluster", "seo_search_data_status", "seo_search_data_reconcile", "seo_gap",
      "seo_competitor", "seo_get_market_settings", "seo_set_market_settings",
    ],
  },
  "seo-content": {
    covers: "Roadmap, briefs, article writing, cannibalization, source policy",
    tools: [
      "get_seo_roadmap", "seo_generate_roadmap", "seo_list_roadmap", "seo_roadmap_get",
      "seo_roadmap_edit", "seo_roadmap_create_brief", "seo_roadmap_delete", "seo_roadmap_stats",
      "seo_list_briefs", "seo_get_brief", "seo_create_custom_brief", "seo_edit_brief",
      "seo_approve_briefs", "seo_regenerate_brief", "seo_resolve_brief_truths",
      "seo_check_cannibalization", "seo_cannibalization_report", "seo_write_article",
      "seo_list_results", "seo_publish_article", "seo_auto_assign_cta", "seo_get_source_policy",
      "seo_set_source_policy", "seo_get_publication_targets", "seo_set_publication_target",
    ],
  },
  "landing-pages": {
    covers: "Main pages: create, edit, versions, translate, publish",
    tools: [
      "list_landing_pages", "generate_landing_page", "import_landing_page_html",
      "import_landing_page_bundle", "view_landing_page", "edit_landing_page",
      "regenerate_landing_page", "convert_landing_page_to_sections", "vibe_edit_landing_page",
      "get_vibe_edit_status", "apply_vibe_edit", "set_landing_page_section",
      "set_lp_section_layout", "set_landing_page_distribution", "connect_landing_page_domain",
      "get_related_pages_settings", "set_related_pages_settings",
      "publish_landing_page", "delete_landing_page", "view_lp_draft", "list_lp_versions",
      "view_lp_version", "restore_lp_version", "delete_lp_version", "list_asset_slots",
      "assign_asset_to_slot", "get_landing_page_translations", "create_landing_page_translation",
    ],
  },
  "side-pages": {
    covers: "Comparison, feature and custom pages, blocks",
    tools: [
      "list_side_pages", "generate_side_page", "seo_generate_side_page", "create_comparison_page",
      "import_side_page_html", "view_side_page", "edit_side_page", "delete_side_page",
      "set_side_page_section", "set_side_page_state", "set_side_page_footer_label",
      "list_side_page_versions", "view_side_page_version", "restore_side_page_version",
      "delete_side_page_version", "create_side_page_translation", "get_side_page_translations",
      "list_block_types", "add_block", "edit_block", "delete_block", "reorder_blocks",
      "get_side_page_author_defaults", "set_side_page_author_defaults",
    ],
  },
  "tool-pages": {
    covers: "Interactive tool pages, their runs and leads",
    tools: [
      "tool_list", "tool_get", "tool_create", "tool_generate", "tool_update", "tool_publish",
      "tool_delete", "tool_preview", "tool_runs", "tool_leads",
    ],
  },
  domains: {
    covers: "Domains and redirects",
    tools: [
      "list_domains", "add_domain", "verify_domain", "delete_domain", "switch_domain_hosting_mode",
      "set_domain_revalidate_secret", "connect_domain_to_publication", "redirect_create",
      "redirect_list", "redirect_delete",
    ],
  },
  campaigns: {
    covers: "Storylines: brief, strategy, execution",
    tools: [
      "storyline_list", "storyline_create", "storyline_get", "storyline_update", "storyline_delete",
      "storyline_restore", "storyline_clarify", "storyline_generate_brief", "storyline_set_brief",
      "storyline_edit_brief", "storyline_confirm_brief", "storyline_get_strategy",
      "storyline_generate_strategy", "storyline_edit_strategy", "storyline_estimate",
      "storyline_add_line_item", "storyline_update_line_item", "storyline_delete_line_item",
      "storyline_regenerate_line_item", "storyline_execute",
    ],
  },
  insights: {
    covers: "Search performance, AI visibility, index status, free website check",
    tools: [
      "search_index_status", "search_index_check", "search_google_ai", "search_performance",
      "search_ai_visibility", "search_ai_citations", "search_worklist", "search_page_journey",
      "search_page_performance", "search_sources", "ai_visibility_run", "ai_visibility_run_status",
      "ai_visibility_topics_list", "ai_visibility_topic_add", "ai_visibility_topic_include",
      "ai_visibility_topic_remove", "site_check_start", "site_check_status",
    ],
  },
  competitors: {
    covers: "Find, analyze and compare competitors",
    tools: [
      "competitor_list", "competitor_add", "competitor_update", "competitor_delete",
      "competitor_analyze", "competitor_refresh", "competitor_get_comparison",
      "competitor_recompute_comparison", "competitor_get_overview", "competitor_generate_overview",
      "competitor_comparison_sources", "competitor_probe", "competitor_probe_status",
      "competitor_probe_classify",
    ],
  },
  brand: {
    covers: "Brand setup, languages, audience, knowledge, brand facts",
    tools: [
      "create_brand", "onboard_brand", "get_onboarding_status", "set_brand_mediums",
      "get_brand_mediums", "get_brand_content_language", "set_brand_content_language",
      "get_brand_languages", "add_brand_language", "remove_brand_language", "get_brand_members",
      "get_business_type", "set_business_type", "get_brand_nsfw", "set_brand_nsfw",
      "get_brand_website_links", "update_brand_website_links", "enrich_brand_website_links",
      "knowledge_list", "knowledge_create", "knowledge_get", "knowledge_update", "knowledge_delete",
      "brand_truth_list", "brand_truth_get", "brand_truth_create", "brand_truth_update",
      "brand_truth_delete", "brand_truth_restore", "get_audience", "preview_audience_edit",
      "edit_audience",
    ],
  },
  sync: {
    covers: "Export content to external sites, handoff queue, agent updates",
    tools: [
      "list_content_changes", "export_blog_article", "export_side_page", "export_landing_page",
      "export_site_index", "agent_updates_list", "agent_update_get", "agent_update_reply",
      "handoff_list", "handoff_mark",
    ],
  },
  account: {
    covers: "Plans, API keys, login",
    tools: [
      "login_start", "login_complete", "logout", "billing_wallet", "billing_list_packs",
      "billing_list_tiers", "billing_subscribe", "list_api_keys", "create_api_key",
      "revoke_api_key", "list_jobs",
    ],
  },
} as const satisfies Record<string, { covers: string; tools: readonly string[] }>;

export type Category = keyof typeof CATEGORIES;

export const CATEGORY_NAMES = Object.keys(CATEGORIES) as Category[];

/** Listed on lite on top of `core`. */
export const LITE_EVERYDAY = [
  "generate_post",
  "list_posts",
  "schedule_post",
  "get_calendar",
  "generate_blog_post",
  "list_blogs",
  "get_blog_article",
  "list_landing_pages",
  "view_landing_page",
  "seo_list_roadmap",
  "search_performance",
] as const;

const BY_TOOL = new Map<string, Category>(
  CATEGORY_NAMES.flatMap((category) => CATEGORIES[category].tools.map((tool): [string, Category] => [tool, category]))
);

export const categoryOf = (tool: string): Category | undefined => BY_TOOL.get(tool);
