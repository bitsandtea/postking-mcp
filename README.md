# PostKing MCP Server

[![npm version](https://img.shields.io/npm/v/postking-mcp)](https://www.npmjs.com/package/postking-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![MCP](https://img.shields.io/badge/MCP-compatible-blue)](https://modelcontextprotocol.io)
[![PostKing MCP server](https://glama.ai/mcp/servers/bitsandtea/postking-mcp/badges/score.svg)](https://glama.ai/mcp/servers/bitsandtea/postking-mcp)

The official [Model Context Protocol](https://modelcontextprotocol.io) server for [PostKing](https://postking.app) — an AI-powered content platform for social media scheduling, blog publishing, and brand management.

Connect Claude (Desktop, Cursor, or any MCP client) to your PostKing account and manage your entire content operation through conversation — generate posts, schedule them, repurpose URLs into social content, write and publish blog articles, generate landing pages and side pages, run SEO / GEO research and drafting, manage your asset library and weekly posting schedule, handle domains and API keys, and more.

The server exposes **364 tools across 44 modules** — full parity with the `postking-cli`.

> **Transport note:** All 364 tools are registered on both transports, including on the remote HTTP transport (`mcp.postking.app`). The 4 authentication tools (`login_start`, `login_complete`, `logout`, `whoami`) stay registered there too — they just explain the bearer-token model (OAuth or a `pk_live_…` API key) instead of running a device-code flow, since that transport is already authenticated before any tool call happens.

## Get connected

- **Hosted connection URL:** `https://mcp.postking.app/mcp` — add it as a custom connector / remote MCP server; your client handles sign-in.
  - **Shorter tool list:** `https://mcp.postking.app/mcp/lite` lists 30 tools instead of all of them; the agent finds and runs the rest through `find_tools`. Use it when your client loads every tool upfront and the full list costs too much context; otherwise use `/mcp`.
- **No account yet?** [Create one](https://try.postking.app/auth/register?utm_source=github-postking-mcp&utm_medium=readme) — or just connect: the approval screen lets you sign up on the spot and brings you straight back.
- **Setup guide for Claude, ChatGPT and Cursor:** [postking.app/mcp](https://postking.app/mcp?utm_source=github-postking-mcp&utm_medium=readme)
- **What PostKing does:** [postking.app](https://postking.app/?utm_source=github-postking-mcp&utm_medium=readme)
- **Try it on Glama:** the [PostKing MCP listing on Glama](https://glama.ai/mcp/servers/bitsandtea/postking-mcp) lets you browse every tool, check the server's quality score, and test it online with the [MCP Inspector](https://glama.ai/mcp/inspector) before installing.

---

## Quick start

### Claude Desktop

**Option A — Via the GUI:**

1. Open Claude Desktop → **Settings** (gear icon) → **Developer** → **Edit Config**
2. This opens `claude_desktop_config.json` in your default editor
3. Paste the following and save:

```json
{
  "mcpServers": {
    "postking": {
      "command": "npx",
      "args": ["-y", "postking-mcp"]
    }
  }
}
```

4. Restart Claude Desktop

**Option B — Edit the config file directly:**

Open `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows) in any text editor, paste the same JSON above, and save.

Once restarted, tell Claude: **"Login to PostKing"**

### Claude Code (CLI)

```bash
claude mcp add postking -- npx -y postking-mcp
```

### Hermes

```bash
npm i -g postking-mcp
hermes mcp add postking --command postking-mcp
```

Then in Hermes: **"Login to PostKing"**.

### Cursor / other MCP clients

Use the same `npx -y postking-mcp` command in your client's MCP server config.

---

## Login flow

No API keys to copy. PostKing uses a device login flow:

1. Tell Claude: **"Login to PostKing"**
2. Claude calls `login_start` → shows a URL and short code
3. Visit the URL in your browser, log in, approve
4. Tell Claude: **"Done"**
5. Claude calls `login_complete` → saves your token to `~/.postking/credentials.json`

You never need to log in again. The token is permanent. It is saved together with the API URL that issued it and is only sent to that origin; if you point `POSTKING_API_URL` somewhere else, you are asked to log in there (logging in replaces the saved credential).

---

## What you can do

### Authentication
_Available on stdio/local transport only. Remote HTTP transport authenticates via an OAuth bearer token or a PostKing API key (`Authorization: Bearer pk_live_…`, e.g. for n8n/Zapier) before the session is created._

| Tool | Description |
|------|-------------|
| `login_start` | Begin device login — get a URL and code to approve in browser |
| `login_complete` | Finish login and save token after browser approval |
| `logout` | Clear locally stored credentials |
| `whoami` | Return the profile of the currently authenticated user (email, plan, credit balance) |

### Brands
| Tool | Description |
|------|-------------|
| `list_brands` | List all brands on your account |
| `list_brand_access` | List every brand you own or admin and whether this connection can reach it (`accessible`); `unrestricted: true` = all brands reachable |
| `request_brand_access` | Ask for more brands on this connection — returns a `confirmUrl` the user must open and confirm; nothing changes until they do |
| `set_active_brand` | Set the default brand for this session |
| `get_brand_info` | View brand profile — tone, audience, themes |
| `create_brand` | Create a brand manually (step 1 of manual onboarding) |
| `onboard_brand` | Crawl a website and auto-generate a brand profile + 10 themes (step 1 of website onboarding) |
| `set_brand_mediums` | Save the list of platforms the brand publishes on (step 2 of onboarding) |
| `get_brand_mediums` | Read which publishing platforms a brand posts to |
| `get_business_type` | Read what the brand sells (software, product, local business, service) for structured data |
| `set_business_type` | Set the business type (or `reset: true` to re-detect) |
| `get_brand_nsfw` | Read whether the brand is flagged adult (NSFW) and how it was set |
| `set_brand_nsfw` | Set the adult (NSFW) flag (or `reset: true` to re-detect) |
| `get_brand_content_language` | Read the language a brand's AI-generated content is written in, plus the supported set |
| `set_brand_content_language` | Set the generation language for all future content — `en`, `es`, `pt-BR`, `de`, `fr`, `cs` |
| `get_onboarding_status` | Poll background audience analysis + theme generation (step 3 of onboarding) |

### Content themes
| Tool | Description |
|------|-------------|
| `list_themes` | List all content themes with IDs |
| `generate_themes` | AI-generate new themes (uses credits) |
| `edit_theme` | Update a theme's title or instructions |
| `delete_theme` | Remove a theme |

### Social posts
| Tool | Description |
|------|-------------|
| `generate_post` | AI-generate a post for a platform |
| `create_post` | Save a manual post draft to one or more platforms |
| `list_posts` | List posts filtered by status or platform |
| `get_post` | View a single post |
| `approve_post` | Approve and schedule a draft post |
| `schedule_post` | Set a scheduled time on an existing post |
| `reschedule_post` | Move a scheduled post to a new time |
| `update_post` | Replace a draft or scheduled post's text |
| `reply_to_x_post` | Reply to an X (Twitter) post from the brand's account (Starter/PRO plan and above) |
| `cancel_post` | Cancel a scheduled post without deleting it |
| `delete_post` | Cancel and delete a post |
| `get_calendar` | View upcoming scheduled content |
| `generate_bulk_posts` | Fill a date range with AI-generated posts |

### Social articles (LinkedIn, X, Medium)
| Tool | Description |
|------|-------------|
| `generate_social_article` | Async: write a long-form LinkedIn or X article (text only; 25 credits) |
| `get_social_article` | One article plus a paste kit (title, body markdown, images, editor URL); Medium versions also show the rewrite report |
| `list_social_articles` | List LinkedIn / X / Medium articles by platform and status |
| `update_social_article` | Edit an article, set its status, or record the published URL |
| `rewrite_for_medium` | Async: make a Medium version of a blog article. `light` (default) keeps the author's wording and edits only title, subtitle, opening, typos, what Medium can't show and the ending; `full` rewrites everything. Runs the anti-slop pass, costs credits like `generate_social_article`, never changes the blog article |
| `send_to_medium` | Queue a Medium version (or an unchanged `as_is` one, free) as ready and return the dashboard link. The draft does not exist in Medium until the user presses Send in the PostKing browser extension or on that page; nothing is ever published automatically |

### Repurpose
| Tool | Description |
|------|-------------|
| `repurpose_content` | Turn a URL, text, or existing post into new social or blog content |

### Voice profiles
| Tool | Description |
|------|-------------|
| `list_voices` | List available voice profiles |
| `rewrite_with_voice` | Rewrite text in a specific voice |

### Social accounts
| Tool | Description |
|------|-------------|
| `check_social_accounts` | List the brand's social accounts with status (connected / token_expired / sync_failing / ...), handle and accountId — check before posting |
| `social_performance` | Social performance readout across accounts — followers, posts, impressions, engagement rate vs previous period, Pulse, per-account status, top posts, cadence. Opt-in `sections` for what works: `bottomPosts`, `bestTimes` (UTC day × hour cells with post counts), `byTheme`, `byFormat`. Free |
| `social_account_history` | Follower / impressions / engagements / posts history for one account, day/week/month buckets |
| `social_post_performance` | Per-post metrics, sortable and paged (impressions, reactions, comments, engagementRate) with theme/format/visualType/hook per row; pass `postId` for one post's metrics + what it was made with (theme, hook, voice, visual) + engagement marks over time. `get_post`/`list_posts` also carry a `metrics` block; `list_posts` takes `sort` = engagementRate \| impressions \| reactions. `reddit_list_posts` carries Reddit views/upvotes/comments; `list_social_articles` has `metrics: null` (not collected) |
| `generate_connect_link` | Get a sign-in link that opens the connect-accounts page for a platform (no automatic login) |
| `disconnect_social_account` | Disconnect a social account |

### Reddit
_Reddit is a repurpose-to-Reddit workflow, not a scheduled publishing medium. Flow: `reddit_generate_pool` → `reddit_get_pool` → `reddit_suggest` → `reddit_rewrite` → `reddit_list_posts`._

| Tool | Description |
|------|-------------|
| `reddit_get_pool` | View the brand's saved pool of relevant subreddits, sorted by relevance score |
| `reddit_generate_pool` | Async: discover and score relevant subreddits for the brand by crawling Reddit |
| `reddit_global_pool` | Return stats on the global subreddit dataset (informational only) |
| `reddit_discover_subreddits` | Sync: search Reddit for subreddits by user-directed queries (with free-text disambiguation context), ranked by subscribers and flagged against the brand pool — 15 credits per call |
| `reddit_add_to_pool` | Add subreddits to the brand's pool by name (resolves live from Reddit; partial success reported per name) — free |
| `reddit_remove_from_pool` | Remove subreddits from the brand's pool by name (brand-scoped only; never touches the global cache) — free |
| `reddit_suggest` | Sync: suggest up to 8 best-fit subreddits for a specific piece of content, each with 2-3 posting angles, promotion mode, and buyer intent |
| `reddit_rewrite` | Async: rewrite a blog article or raw content as a native Reddit post for a target subreddit |
| `reddit_list_posts` | List saved Reddit posts (outputs of `reddit_rewrite`), cursor-paginated |
| `reddit_edit_draft` | Change the title, body or first comment of a saved Reddit draft; it is re-checked against the subreddit's rules |
| `reddit_set_post_media` | Attach library images (gallery up to 20) or one video to a saved Reddit draft, or clear it; the post kind follows the files and a warning flags subs that don't allow it |

### Blog
| Tool | Description |
|------|-------------|
| `list_blogs` | List publications and articles (filterable by status) |
| `list_publications` | List publications only |
| `create_publication` | Create a new blog publication |
| `update_publication` | Update an existing publication's title, description, domain/routing, or layout (partial update) |
| `generate_blog_post` | AI-generate a full blog article with optional voice |
| `get_blog_article` | Fetch full article content, including the featured/header image (`featuredImageUrl`, `featuredImageAlt`, `featuredImageDescription`) |
| `get_blog_status` | Poll generation/publish status for an article |
| `update_blog_article` | Edit title, content, SEO fields, author, category, status, or the featured/header image (`featuredImageUrl`, `featuredImageAlt`, `featuredImageDescription`) |
| `delete_blog_article` | Permanently delete an article |
| `blog_cta_list` | List every CTA on an article individually, with raw anchor data — find a ctaId or an open anchor slot |
| `blog_cta_add` | Append a new CTA to an article without touching the existing ones |
| `blog_cta_update` | Edit one CTA by id (url/label/headline/body/style/anchor/sidePageId/slug) without touching the others |
| `blog_cta_delete` | Remove one CTA by id without touching the others |
| `publish_blog_article` | Push to WordPress, Medium, Substack, etc. |
| `list_publishing_connections` | List external platform connections |
| `import_blog_articles` | Import from RSS feed or Blogger URL |
| `list_blog_authors` | List blog authors |
| `create_blog_author` | Create a new blog author |
| `get_side_page_author_defaults` | Read who is credited as author on comparison / feature side pages |
| `set_side_page_author_defaults` | Set the per-kind side-page author (author id, `"none"`, or null = blog default) |
| `list_blog_categories` | List categories for a publication |
| `create_blog_category` | Create a new category |
| `get_seo_roadmap` | View SEO / GEO topic suggestions and completion stats |

### SEO / GEO
_Canonical flow: `seo_add_seeds` → `seo_generate_keywords` → `seo_categorize` → `seo_generate_clusters` → approve clusters → `seo_generate_roadmap` → review briefs → `seo_approve_briefs` (auto-fires article generation) → poll `get_job` → audit & publish._

| Tool | Description |
|------|-------------|
| `seo_add_seeds` | Seed SEO / GEO research with 3–10 topic keywords |
| `seo_generate_keywords` | Async: expand seeds into a full keyword universe (poll via `get_job`) |
| `seo_list_keywords` | List researched keywords with intent, priority, and volume |
| `seo_edit_keyword` | Edit a keyword — override intent, adjust priority, set user tags, or exclude from clustering |
| `seo_delete_keyword` | Soft-delete a single keyword from the research set |
| `seo_categorize` | Tag keywords by search intent and/or user tags |
| `seo_generate_clusters` | Async: group keywords into topic clusters (poll via `get_job`) |
| `seo_list_clusters` | List keyword clusters with brief-generation status |
| `seo_bulk_approve_clusters` | Bulk-approve N clusters in one call, kicking off async brief generation for each |
| `seo_approve_cluster` | Approve a single cluster, gating brief generation for it |
| `seo_reject_cluster` | Reject a single cluster — marks it rejected and detaches its keywords |
| `seo_bulk_reject_clusters` | Bulk-reject N clusters in one call |
| `seo_unapprove_cluster` | Revert an approved cluster back to pending_review |
| `seo_restore_cluster` | Restore a rejected cluster back to pending_review |
| `seo_generate_roadmap` | Turn one or more clusters into a prioritized content roadmap |
| `seo_list_roadmap` | List roadmap items (blog topics queued for writing) |
| `seo_roadmap_get` | Fetch a single roadmap item |
| `seo_roadmap_edit` | Change a roadmap item's status, or restore / pin / unpin / remove it; `start` on a refresh item rewrites its page |
| `seo_search_data_status` | Search Console / Bing connected? Last roadmap reconcile + refresh / hidden counts |
| `seo_search_data_reconcile` | Re-run the search-data roadmap reconcile now (async) |
| `seo_roadmap_delete` | Permanently delete a roadmap item |
| `seo_roadmap_stats` | Roadmap completion stats |
| `seo_list_briefs` | List content briefs across all clusters and statuses |
| `seo_get_brief` | Fetch a single brief including its full structured outline |
| `seo_edit_brief` | Edit a brief's structured outline or approve/reject it |
| `seo_approve_briefs` | Bulk-approve briefs and auto-fire article generation |
| `seo_regenerate_brief` | Re-run brief generation for a single brief |
| `seo_resolve_brief_truths` | Re-resolve the brand truths a brief's page is written from |
| `seo_list_results` | List generated results (blog articles, side pages, comparisons) from the SEO pipeline |
| `seo_write_article` | Manual path: draft a blog article from a roadmap item (use only when not going through `seo_approve_briefs`) |
| `seo_gap` | Find keyword / topic gaps vs. existing content |
| `seo_competitor` | Compare keyword coverage against a competitor domain |
| `seo_publish_article` | Publish or schedule an SEO-drafted article to a publication |
| `seo_auto_assign_cta` | Auto-suggest and assign side-page CTAs to published blog articles |
| `seo_generate_side_page` | Generate a side page optionally linked to an SEO cluster |

### Landing pages
| Tool | Description |
|------|-------------|
| `list_landing_pages` | List all landing pages for a brand |
| `generate_landing_page` | Create and AI-generate a new landing page (async; poll via `get_job`) |
| `import_landing_page_bundle` | Import a static-build bundle (entry HTML + assets) hosted at URLs — for a local folder, use the `postking-cli` `import-bundle` command instead |
| `view_landing_page` | View a landing page including full section content |
| `view_lp_draft` | View the current unpublished draft |
| `edit_landing_page` | Edit landing page title or instructions (metadata only — does not touch page content) |
| `set_landing_page_section` | Set one field (dot-path) or replace a whole section on a landing page's draft |
| `regenerate_landing_page` | Re-generate a landing page's content using AI (async; poll via `get_job`) |
| `vibe_edit_landing_page` | Apply a natural-language AI edit to a landing page (async; propose → review → apply flow) |
| `get_vibe_edit_status` | Poll vibe-edit session status and review the field-level `changes` diff |
| `apply_vibe_edit` | Apply a completed vibe edit (all or a subset) to the draft as one new version |
| `set_lp_section_layout` | Reorder and/or toggle visibility of landing page sections |
| `get_related_pages_settings` | Read which pages may appear in the related-page cards on side pages |
| `set_related_pages_settings` | Exclude or include sources, folders (e.g. `subreddits`) or pages from those cards |
| `publish_landing_page` | Publish the current draft |
| `delete_landing_page` | Permanently delete a landing page |
| `list_lp_versions` | List historical versions of a landing page |
| `view_lp_version` | View a specific historical version |
| `restore_lp_version` | Roll the draft back to a prior version |
| `delete_lp_version` | Permanently delete a historical version |
| `list_side_pages` | List side pages attached to a landing page |
| `generate_side_page` | AI-generate a side page under a parent landing page (async; poll via `get_job`) |
| `view_side_page` | View a side page including sections and rendered HTML |
| `edit_side_page` | Update the instructions, metadata or author (`authorId`/`hideAuthor`) of a side page |
| `set_side_page_section` | Update the content of a specific section within a side page |
| `set_side_page_state` | Publish or unpublish a side page |
| `delete_side_page` | Delete a side page |

### Weekly schedule
| Tool | Description |
|------|-------------|
| `get_weekly_schedule` | Fetch the active weekly posting schedule |
| `set_weekly_schedule` | Configure platforms, times, and themes per day |
| `enable_weekly_schedule` | Turn the weekly auto-generator on |
| `disable_weekly_schedule` | Turn the weekly auto-generator off |
| `delete_weekly_schedule` | Remove the schedule entirely |
| `run_weekly_schedule_day` | Generate a single day's posts on demand |

### Visuals (asset library)
| Tool | Description |
|------|-------------|
| `list_assets` | List brand assets (images/videos) with filters |
| `view_asset` | Fetch a single asset's metadata and URL |
| `upload_asset` | Upload an image/video (base64) |
| `import_asset_from_url` | Pull an asset from a remote URL |
| `import_assets_csv` | Batch-import up to 50 assets from a list of public URLs |
| `tag_asset` | Add or remove tags on an asset |
| `delete_asset` | Remove an asset (requires confirm) |
| `list_asset_tags` | List all tags used across assets |
| `suggest_assets_for_post` | Get AI-suggested assets for a specific post |
| `search_stock_images` | Search stock-photo libraries |

**Uploading local files (stdio).** `upload_asset` with `filePath` only reads files inside the MCP server's working directory and your `~/Desktop`, `~/Downloads`, `~/Pictures`, `~/Movies` and `~/Documents` folders, and only image and video types PostKing accepts. Documents, text, JSON and zip files (pdf, doc, docx, txt, json, zip) are read only from folders listed in `POSTKING_UPLOAD_DIRS`. Every uploaded file is public to anyone who has its address. Hidden files and folders (`.ssh`, `.env`, ...) and credential-looking file names are refused. To allow another folder, set `POSTKING_UPLOAD_DIRS` in the MCP server's environment to a list of folders (`:`-separated on macOS/Linux, `;` on Windows) and restart the server.

**Hosted server limits.** Request bodies are capped at 16 MiB each (override with `POSTKING_MCP_MAX_BODY_BYTES`). Bodies in flight are capped at 96 MiB across the server and 40 MiB per user, and bodies over 1 MiB at 6 at once across the server and 2 per user; over a limit the request gets 429 (your own limit) or 503 (server busy) with `Retry-After`. Sessions are capped at 20 per connected client (OAuth client or API key), 25 per user and 250 across the server (override with `POSTKING_MCP_MAX_SESSIONS`; allow about 6.5 MB of heap per session). Each user can hold 5 chunked uploads at once. Idle sessions and uploads expire. A single answer from PostKing is capped at 32 MiB, answers held for one user at 64 MiB, and requests running at once for one user at 32.

**Tool arguments** are limited to 20,000 elements (array items plus object fields) per call, on both transports. Split larger bulk keyword operations into several calls.

The active brand is remembered per user and connected client, and `set_active_brand` refuses a brand the connection has no access to.

### Post visuals (cards & carousels)
| Tool | Description |
|------|-------------|
| `generate_post_visual_options` | Fetch available visual options for a post (card templates, library matches, stock photos) |
| `regenerate_post_visual` | Refresh stock photos and quote/card templates for a post (does not re-match library assets) |
| `pick_post_visual` | Select a template/stock visual, or attach one or more of your own library assets, for a post on a given platform |
| `clear_post_visual` | Remove the selected visual from a post |
| `list_post_cards` | List the carousel cards attached to a post |
| `edit_post_card` | Edit a single carousel card by 1-based index |
| `set_post_cards` | Bulk-replace all carousel cards for a post |
| `generate_post_carousel` | Render a carousel PDF from the current cards |

### Jobs (async poller)
| Tool | Description |
|------|-------------|
| `list_jobs` | List recent async jobs for the active brand |
| `list_operations` | List recent Operations (the newer async-op system) with kind and state filters |
| `get_job` | Poll a specific operation by ID or pollUrl; supports `wait=true` to block until done |
| `cancel_job` | Cancel a pending or running job/operation by operationId |

### API keys (self-service)
| Tool | Description |
|------|-------------|
| `list_api_keys` | List your PostKing API keys |
| `create_api_key` | Mint a new API key |
| `revoke_api_key` | Revoke an API key (requires confirm) |

### Domains
| Tool | Description |
|------|-------------|
| `list_domains` | List domains with verification and SSL status |
| `add_domain` | Add a new custom domain |
| `verify_domain` | Check DNS and activate a domain |
| `delete_domain` | Remove a domain (content is preserved) |
| `connect_domain_to_publication` | Wire a verified domain to a blog publication |

### Writing tools
| Tool | Description |
|------|-------------|
| `rewrite_text` | Rewrite text using a voice profile or brand rules |
| `humanize_text` | Reduce AI detection signals in text |
| `check_ai_content` | Score text for AI detection likelihood |
| `get_credits` | Check your current credit balance and free-tier status |
| `health` | Check PostKing API health and version (no authentication required) |

### Storylines (marketing plans)
_Canonical flow: `storyline_create` → `storyline_clarify` (loop) → `storyline_generate_brief` (poll) → `storyline_get` → `storyline_edit_brief` → `storyline_confirm_brief` → `storyline_generate_strategy` (poll) → curate line items → `storyline_estimate` → `storyline_execute` (poll)._

| Tool | Description |
|------|-------------|
| `storyline_list` | List the brand's storylines (marketing plans) |
| `storyline_create` | Create a new storyline with a campaign goal or intent prompt |
| `storyline_get` | Fetch a single storyline with full state (brief, strategy, line items, status) |
| `storyline_update` | Update storyline metadata: title, live status, or start/end/launch dates |
| `storyline_delete` | Archive (soft-delete) a storyline — reversible via `storyline_restore` |
| `storyline_restore` | Restore an archived storyline back to active state |
| `storyline_clarify` | Run the intake/clarification step (iterative Q&A until system has enough context) |
| `storyline_generate_brief` | Async: generate the marketing brief — positioning, key messages, audience, timing (poll via `get_job`) |
| `storyline_set_brief` | Manually set (replace) the full brief for a storyline |
| `storyline_edit_brief` | AI-edit the brief using natural-language instructions |
| `storyline_confirm_brief` | Confirm the brief and gate strategy generation |
| `storyline_get_strategy` | Fetch the generated strategy and its line items |
| `storyline_generate_strategy` | Async: generate the execution strategy and line item set (poll via `get_job`) |
| `storyline_edit_strategy` | AI-edit the strategy using natural-language instructions |
| `storyline_estimate` | Dry-run credit estimate for executing the storyline |
| `storyline_add_line_item` | Add a new content line item to the strategy |
| `storyline_update_line_item` | Edit an existing line item (channel, type, title, selected flag, etc.) |
| `storyline_delete_line_item` | Permanently remove a line item from the strategy (confirm: true required) |
| `storyline_regenerate_line_item` | Async: regenerate a single strategy line item (poll via `get_job`) |
| `storyline_execute` | Async: generate all selected drafts from the strategy (poll via `get_job`) |

### Competitors (intelligence)
_Canonical flow: `competitor_probe` → `competitor_probe_status` → `competitor_probe_classify` → `competitor_add` (poll) → `competitor_analyze` (poll) → `competitor_list` → `competitor_get_comparison`/`recompute` → `competitor_get_overview`/`generate_overview` (poll). Namespace: `competitor_*` (distinct from `seo_competitor`/`seo_gap`)._

| Tool | Description |
|------|-------------|
| `competitor_list` | List tracked competitors with status, analysis state, and a dashboard deep-link |
| `competitor_add` | Async: batch-add 1–20 competitor domains and trigger crawl + profile analysis (poll via `get_job`) |
| `competitor_update` | Update competitor settings — e.g. toggle `excludeFromSeoPull` |
| `competitor_delete` | Soft-delete a tracked competitor (restorable via `competitor_update` with empty body) |
| `competitor_analyze` | Async: re-analyze pending or failed competitor rows (poll via `get_job`) |
| `competitor_refresh` | Async: refresh all active competitors — re-crawl + re-profile (poll via `get_job`) |
| `competitor_get_comparison` | Get the brand's head-to-head competitive comparison |
| `competitor_recompute_comparison` | Trigger a fresh comparison recompute (call after adding/analyzing competitors) |
| `competitor_get_overview` | Get the saved competitive landscape overview |
| `competitor_generate_overview` | Async: generate a fresh AI-synthesized landscape overview (poll via `get_job`) |
| `competitor_comparison_sources` | List SEO keyword sources that feed the competitive comparison |
| `competitor_probe` | Async: discover and surface rival domain candidates based on the brand (poll via `get_job`) |
| `competitor_probe_status` | Check the status of a probe run and list discovered candidates |
| `competitor_probe_classify` | Classify a probe candidate as add, skip, or blacklist |

### Knowledge base
_Canonical flow: `knowledge_list` → `knowledge_get` → `knowledge_create` (poll `get_job`) → `knowledge_update` → `knowledge_delete`._

| Tool | Description |
|------|-------------|
| `knowledge_list` | List knowledge base items — filter by tag, active status, or global flag |
| `knowledge_create` | Async: create a knowledge base item with optional AI enrichment (poll via `get_job`) |
| `knowledge_get` | Fetch a single knowledge base item with full content and metadata |
| `knowledge_update` | Update a knowledge base item's name, description, content, or tags |
| `knowledge_delete` | Soft-delete a knowledge base item |

### Brand truth
_Atomic facts/observations about a brand (hard facts, audience truths, strategy notes, negative space, content insights, topics) used to ground generation. Brand truths are maintained by PostKing's own model — callers never write name/description/content/type/tags/personaScope directly. Canonical flow: `brand_truth_list` → `brand_truth_get` → `brand_truth_create` (LLM extraction decides what to store) → `brand_truth_update` (LLM-mediated correction, or pin toggle) → `brand_truth_delete` (soft) → `brand_truth_restore` if needed._

| Tool | Description |
|------|-------------|
| `brand_truth_list` | List stored brand truths — filter by type, personaScope, tags, or free-text query; `includeDeleted` to also see soft-deleted rows |
| `brand_truth_get` | Fetch a single brand truth with full content and metadata |
| `brand_truth_create` | Describe facts in plain language; an LLM extraction pipeline decides which atomic truths to store vs skip (returns `added` + `skipped`) |
| `brand_truth_update` | Describe a correction in plain language and/or toggle `pinned`; PostKing's model decides whether/how to rewrite the entry (may refuse with `applied:false` + `reason`) — never a direct field edit |
| `brand_truth_delete` | Soft-delete a truth (undoable) and record rejection memory so it stops being re-suggested |
| `brand_truth_restore` | Undo a `brand_truth_delete` — clears deletedAt and the rejection memory |

### Audience / ICP
_The brand's audience intelligence (ideal customer profile) mined from its website + onboarding. Canonical flow: `get_audience` → `preview_audience_edit` (discover valid sections) → `edit_audience` (async LLM ai-edit; poll `get_job`)._

| Tool | Description |
|------|-------------|
| `get_audience` | Fetch the brand's ICP — structured `audienceData`, positioning, ghostwriter `persona`, and contentModulation (short/medium/full) |
| `preview_audience_edit` | Read-only: discover which `sections`/`subsections` are valid to edit for this brand before calling `edit_audience` |
| `edit_audience` | Async LLM ai-edit of the audience/ICP (`sections` required; poll via `get_job`) — returns `already_running` if an edit is in flight |

### Trends and content templates
_Canonical flow: `trends_list` → `template_extract` OR (`template_list` + `template_pick`) → `template_create` → existing post-generation tools. Note: `trends_list` is account-scoped (no brand required)._

| Tool | Description |
|------|-------------|
| `trends_list` | List trending posts by niche and platform — account-scoped, no brand required |
| `template_list` | List saved content templates for the brand |
| `template_create` | Save or build a new content template |
| `template_update` | Update a template's title, content, or favorite flag |
| `template_delete` | Delete a saved content template |
| `template_extract` | AI: deconstruct a trending post into a reusable content template |
| `template_pick` | AI: score and rank existing templates for a given theme or content goal |

### Billing (agent wallet + subscription)
_Canonical flow (one-off): `billing_list_packs` → `billing_topup` → (Stripe Link or browser) → `billing_wallet` (poll until balance rises). Subscription: `billing_list_tiers` → `billing_subscribe` → (human or first-invoice Link) → subscription activates automatically._

| Tool | Description |
|------|-------------|
| `billing_list_packs` | List available agent credit packs with SKU, price, and credit amount |
| `billing_topup` | Create a Stripe Checkout session to top up the agent wallet with a one-off credit pack |
| `billing_wallet` | Fetch the agent's prepaid credit balance and recent ledger entries |
| `billing_list_tiers` | List the subscription tiers this account can buy, with pricing and monthly credits (ids GROWTH / PRO / ENTERPRISE; PRO is sold as Starter, ENTERPRISE as Growth, GROWTH is legacy) |
| `billing_subscribe` | Create a Stripe Checkout session for a subscription tier (GROWTH, PRO or ENTERPRISE id; check `billing_list_tiers` for what this account can buy) |

### Search performance & AI visibility
_Canonical flow: `search_sources` (is a connector even live?) → `search_performance` (SEO clicks/impressions/CTR/position) → `search_ai_visibility` / `search_ai_citations` (AI-answer-engine visibility) → `search_worklist` ("do this next", synthesized from all of the above)._

| Tool | Description |
|------|-------------|
| `search_sources` | List the brand's connected search-performance sources (Google Search Console, Bing Webmaster, Google Analytics) with status and last sync time |
| `search_performance` | Search Console (Google/Bing) + GA4 performance readout — clicks, impressions, CTR, position; section-selectable (summary/queries/pages/timeseries) |
| `search_ai_visibility` | Deep AI Dive (GEO) visibility readout — mention/citation coverage vs. competitors across AI answer engines (Google AI Overview, ChatGPT, Perplexity, Claude), by topic. Requires Starter (PRO)+ tier |
| `search_ai_citations` | Bing "AI Performance" citation readout — daily citation counts plus the latest grounding-query and cited-page snapshots from an imported CSV export |
| `search_worklist` | Ranked "do this next" SEO + GEO worklist synthesized from the tools above |
| `search_index_status` | Which published pages Google has indexed and why not (Search Console URL Inspection): counts per bucket plus rows; filter by bucket/contentType/url |
| `search_index_check` | Re-inspect one published page now (spends 1 of the property's 1,500 daily checks) |
| `ai_visibility_run` | Start a Deep AI Dive run on the saved config. Costs real credits, Starter (PRO)+, one manual run per month; refusals (tier_upgrade_required / running / no_config / monthly_limit) return as `{ started: false, refusal }` |
| `ai_visibility_run_status` | Poll the Deep AI Dive run (pending / processing / completed / failed + progress) |
| `ai_visibility_topics_list` | List probe topics with `selected` (asked in the next run) |
| `ai_visibility_topic_add` | Add a custom topic to the menu (Starter (PRO)+, free; use `ai_visibility_topic_include` to put it into the next run) |
| `ai_visibility_topic_include` | Put menu topics into the next run: drafts questions for only those topics in the background (platform LLM spend), then they show `selected` |
| `ai_visibility_topic_remove` | Remove a topic from future runs; past results and citations are kept |

### Reply drafts
_Canonical flow: `reply_draft_create` (Reddit thread or Quora question + text) → the PostKing Chrome extension (logged in, same brand selected) fills the box in the user's browser within about a minute → the user reviews and posts it themselves → `reply_drafts_list` to track. Nothing is ever submitted automatically; max 10 drafts per brand per day. Pass `humanize: true` to run PostKing's anti-slop + humanizer pass on the body before it is stored (stored text is the cleaned version, markdown kept, free; on failure nothing is stored; result includes `humanized`). Use `reply_draft_update` to edit the text of a draft that is still queued/filled/failed/stale (it is re-queued so the extension fills the new text). Marking a draft filled/done is the extension's job, so there is no tool for it._

| Tool | Description |
|------|-------------|
| `reply_draft_create` | Queue a reply draft (`platform` reddit/quora, `threadUrl`, `body`, optional `humanize`). Queues a draft. The PostKing extension fills it in the user's browser. The user posts it |
| `reply_drafts_list` | List reply drafts, oldest first; optional `status` (single or array) and `limit` |
| `reddit_performance` | How PostKing-made Reddit posts and replies are doing (views, upvotes, removals, still to post, per-community results); `days` 7/30/90. Data synced by the extension |
| `reply_draft_update` | Edit a draft's `body` (optional `humanize`); only queued/filled/failed/stale drafts; re-queues it |
| `reply_draft_cancel` | Cancel a reply draft (status becomes cancelled) |

### Agent updates
_For websites hosted outside PostKing. The PostKing team adds a change request for the brand; the client's agent runs `agent_updates_list` (open ones) → `agent_update_get` → applies it to the site's code with the user's normal approvals → `agent_update_reply` (a plain report of what was applied, skipped or refused and why; PostKing reads it and decides the state: done, partially done, refused or still sent). Updates are added and deleted in the PostKing admin area, so there is no tool for it._

| Tool | Description |
|------|-------------|
| `agent_updates_list` | List the brand's agent updates without bodies, newest first; `status` defaults to open, optional `limit` |
| `agent_update_get` | One update with its full markdown and earlier replies |
| `agent_update_reply` | Send a `reply` (up to 20,000 chars); returns the state PostKing decided and why |

### Content handoff
_For websites hosted outside PostKing (publication hosting mode `external`, or landing page distribution `external`). `handoff_list` shows what still has to be added, updated or removed; the client's agent exports each item (`export_blog_article` / `export_side_page` / `export_landing_page`), puts it on the site, checks it is live, then reports with `handoff_mark`. Publishing in PostKing is unchanged; this only records what reached the site._

| Tool | Description |
|------|-------------|
| `handoff_list` | Queued items (add / update / remove), oldest change first, with the next step; optional `types`, `limit` (default 25, max 100) |
| `handoff_mark` | Report 1-100 items as done, failed, skipped or removed. `contentHash` is required for done, `note` for failed; results are per item |

### Dashboard
| Tool | Description |
|------|-------------|
| `dashboard_link` | Get a clickable browser URL to any section of the PostKing dashboard (overview, SEO, posts, blogs, landing pages, reddit, storylines, knowledge, trends, competitors, search performance, jobs, etc.) |

---

## Guided prompts

The server ships with built-in prompts accessible from the prompt picker in Claude Desktop:

| Prompt | Description |
|--------|-------------|
| `getting_started` | First-time setup: login → brand → connect → first post |
| `repurpose_and_schedule` | URL/text → repurpose → draft → approve → calendar |
| `connect_social_accounts` | Check and connect LinkedIn, X, Instagram, Threads, Facebook |
| `manage_posts` | View, reschedule, and delete posts |
| `manage_themes` | Generate, edit, and organize content themes |
| `blog_publishing` | Generate, edit, and publish blog posts |
| `use_voice_profiles` | Apply a voice style to generated or rewritten content |
| `plan_storyline_campaign` | Full marketing storyline: clarify → brief → strategy → curate → execute |
| `competitor_intelligence` | Build competitive intelligence: probe → add → analyze → comparison → overview |
| `manage_knowledge_base` | Browse, create, update, and soft-delete brand knowledge base items |
| `trends_to_post` | Browse trending posts, extract/pick a template, then generate a post |

---

## Example workflows

**Repurpose a blog post to LinkedIn and X:**
> "Repurpose https://myblog.com/my-article for LinkedIn and X, using my brand voice"

**Generate and schedule a week of content:**
> "Generate 7 LinkedIn posts using my growth themes, schedule them daily at 9am starting Monday"

**Write and publish a blog post:**
> "Write a 1500-word post about AI productivity tools, publish it to my blog"

**Import and repurpose existing content:**
> "Import the last 20 posts from https://myblog.com/feed and convert the top 5 into LinkedIn posts"

---

## Requirements

- Node.js 18 or later
- A PostKing account — [sign up free at postking.app](https://postking.app)

---

## Publishing to external platforms

PostKing supports publishing blog articles directly to:
- WordPress (via REST API)
- Medium
- Substack
- Webflow
- Any platform with a publishing connection

Set up connections in your PostKing dashboard under **Blog → Publishing Connections**, then use `publish_blog_article` from Claude.

---

## Development

```bash
git clone https://github.com/bitsandtea/postking-mcp
cd postking-mcp
npm install
npm run build
```

Test locally by pointing Claude Desktop at the built file:

```json
{
  "mcpServers": {
    "postking": {
      "command": "node",
      "args": ["/absolute/path/to/postking-mcp/dist/index.js"]
    }
  }
}
```

### Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `POSTKING_API_URL` | `https://try.postking.app` | Override the API base URL |
| `POSTKING_API_TOKEN` | — | Skip device login by providing a token directly |

**`.env` files.** The published stdio server does not read a `.env` file: set variables in your MCP client's server configuration. The HTTP server reads only the `.env` next to the app (the package root), and variables already in the environment win. `npm run dev` and `npm run dev:http` also load `./.env`.

A local API on `https://localhost`, `https://127.0.0.1` or `https://[::1]` may use a self-signed certificate. Certificates are verified for every other host.

---

## Contributing

Issues and pull requests are welcome. This repo is the MCP client layer only — it calls the PostKing API and exposes tools to any MCP-compatible AI client. If you find a bug, want to add a tool, or improve the prompts, open an issue or PR.

---

## License

MIT
