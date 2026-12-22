import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api, ApiError } from "../client.js";
import { summarizeCheck } from "./reddit-shape.js";
import { requireBrandId } from "../state.js";
import { config } from "../config.js";
import { detailParam, project, projectList, type Projector } from "../detail.js";
import { generateSessionUrl, postDetailUrl, visualEditorUrl } from "../links.js";
import { languageParam } from "../languages.js";
import { apiPath, apiQuery } from "../apiPath.js";

const PLATFORMS = ["x", "linkedin", "instagram", "threads", "facebook"] as const;

function slimPost(p: Record<string, unknown>) {
  return {
    id: p.id,
    platform: p.platform,
    content: typeof p.content === "string" ? p.content.slice(0, 300) : p.content,
    status: p.status,
    scheduledAt: p.scheduledAt ?? p.postAt,
  };
}

function unwrapPosts(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) return data as Record<string, unknown>[];
  if (data && typeof data === "object") {
    const d = data as Record<string, unknown>;
    if (Array.isArray(d.posts)) return d.posts as Record<string, unknown>[];
  }
  return [];
}

function parseVariations(outputData: unknown): { content: string }[] {
  if (!outputData) return [];
  try {
    const parsed = typeof outputData === "string" ? JSON.parse(outputData) : outputData;
    const vars = (parsed as { variations?: unknown }).variations;
    if (Array.isArray(vars)) {
      return vars
        .map((v) => (v && typeof v === "object" ? (v as { content?: unknown }).content : undefined))
        .filter((c): c is string => typeof c === "string")
        .map((content) => ({ content }));
    }
  } catch { /* not parseable — fall through */ }
  return [];
}

function parseLengthCheck(inner: Record<string, unknown>): Record<string, unknown> | undefined {
  if (inner.lengthCheck && typeof inner.lengthCheck === "object") {
    return inner.lengthCheck as Record<string, unknown>;
  }
  const outputData = inner.outputData;
  if (!outputData) return undefined;
  try {
    const parsed = typeof outputData === "string" ? JSON.parse(outputData) : outputData;
    if (parsed && typeof parsed === "object") {
      const lc = (parsed as { lengthCheck?: unknown }).lengthCheck;
      if (lc && typeof lc === "object") return lc as Record<string, unknown>;
    }
  } catch { /* not parseable — fall through */ }
  return undefined;
}

function summarizeVisuals(catalog: Record<string, unknown>): {
  bestPick?: Record<string, unknown>;
  options?: Record<string, unknown>[];
  note: string;
} {
  // Slim bestPick: keep slot/kind/displayLabel/pickArgs
  let bestPick: Record<string, unknown> | undefined;
  const bp = catalog.bestPick;
  if (bp && typeof bp === "object" && !Array.isArray(bp)) {
    const b = bp as Record<string, unknown>;
    const slim: Record<string, unknown> = {};
    for (const k of ["slot", "kind", "displayLabel", "pickArgs"] as const) {
      if (b[k] !== undefined) slim[k] = b[k];
    }
    if (Object.keys(slim).length) bestPick = slim;
  }

  // Flatten option items from the catalog (skip bestPick key, recurse into options)
  const KEEP_KEYS = ["slot", "kind", "style", "variant", "displayLabel", "recommended", "pickArgs", "previewUrl"] as const;
  function slimItem(item: Record<string, unknown>): Record<string, unknown> {
    const s: Record<string, unknown> = {};
    for (const k of KEEP_KEYS) {
      if (item[k] !== undefined) s[k] = item[k];
    }
    return s;
  }
  function collectItems(val: unknown, visited = new WeakSet<object>()): Record<string, unknown>[] {
    if (!val || typeof val !== "object") return [];
    if (visited.has(val as object)) return [];
    visited.add(val as object);
    if (Array.isArray(val)) {
      const out: Record<string, unknown>[] = [];
      for (const item of val) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const it = item as Record<string, unknown>;
          if ("slot" in it || "kind" in it || "pickArgs" in it) {
            out.push(slimItem(it));
          } else {
            out.push(...collectItems(item, visited));
          }
        }
      }
      return out;
    }
    const d = val as Record<string, unknown>;
    const out: Record<string, unknown>[] = [];
    for (const [key, v] of Object.entries(d)) {
      if (key === "bestPick") continue;
      out.push(...collectItems(v, visited));
    }
    return out;
  }

  const allItems = collectItems(catalog);
  const options = allItems.slice(0, 8);

  return {
    ...(bestPick ? { bestPick } : {}),
    ...(options.length ? { options } : {}),
    note: "Visual options (quote templates, card templates, stock photos) were prepared but NOT attached to the post — brand-library assets are not prepared as options here. Nothing is added until the user picks one. To attach a chosen option, call pick_post_visual with its pickArgs verbatim (kind + style + variant for templates, or assetId/slot for smart/photo assets). To attach your own uploaded photos instead, call list_assets then pick_post_visual with assetId or assetIds. The user can preview all options visually at viewInBrowser.",
  };
}

const METRICS_MEDIUM_KEYS = ["impressions", "reactions", "likes", "comments", "engagementRate", "deletedOnPlatform", "duplicateOf"] as const;

/** Compact metrics subset for medium; null (draft/scheduled) metrics blocks are omitted. */
function mediumMetrics(p: Record<string, unknown>): Record<string, unknown> {
  const m = p.metrics;
  if (!m || typeof m !== "object") return {};
  const src = m as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of METRICS_MEDIUM_KEYS) if (src[k] !== undefined) out[k] = src[k];
  return { metrics: out };
}

const postProjector: Projector<Record<string, unknown>> = {
  short: (p) => ({ id: p.id, status: p.status, scheduledAt: p.scheduledAt ?? p.postAt }),
  medium: (p) => ({ ...slimPost(p), ...mediumMetrics(p) }),
};

/** With `sort`, short rows (id/status/date only) also carry the headline metrics the ranking used. */
function withSortMetrics(rows: unknown, posts: Record<string, unknown>[], sort: string | undefined, detail: string): unknown {
  if (!sort || detail !== "short" || !Array.isArray(rows)) return rows;
  return rows.map((r, i) => {
    const m = posts[i]?.metrics;
    if (!m || typeof m !== "object" || !r || typeof r !== "object") return r;
    const src = m as Record<string, unknown>;
    return { ...(r as Record<string, unknown>), metrics: { impressions: src.impressions, reactions: src.reactions, comments: src.comments, engagementRate: src.engagementRate } };
  });
}

export function registerPostTools(server: McpServer) {
  // ── Generate post (AI) ────────────────────────────────────────────────────
  server.tool(
    "generate_post",
    "Generate AI post content for a platform. 10 credits per variation. Takes 1-5 min; returns postId, inline content if fast, else status 'generating': poll get_post until operationStatus is completed. Don't call again while pending (duplicate draft, wasted credits). All variations come back under ONE postId in variations; content is variation 1 (already saved); don't call again to get others. originalContent is the pre-voice draft, not a variation. Pass theme for specific content, else the topic is random. Next: create_post to save a chosen variation, then approve_post to schedule. To repurpose: repurpose_content, create_post, approve_post. Visual options are prepared but NOT attached (no brand-library assets): share viewInBrowser, or pick_post_visual only if the user chooses; for their own photos, list_assets then pick_post_visual with assetId/assetIds. Result has editInVisualEditor URL; surface lengthCheck.warning if present.",
    {
      platform: z
        .string()
        .describe("x | linkedin | instagram | threads | facebook | custom:<charLimit>"),
      variations: z.number().min(1).max(5).optional().default(1).describe("Number of variations"),
      theme: z.string().optional().describe("Free-text brief: topic, angle, facts, tone. Always pass when the user wants something specific; omitted = random topic."),
      themeId: z.string().optional().describe("Saved theme id (list_themes). theme wins if both."),
      voice: z.string().optional().describe("Voice profile id"),
      length: z.enum(["short", "medium", "long"]).optional().describe("short 50-80 words, medium 100-150, long 200-280. Enforced; use instead of word counts in theme. Omit = platform default."),
      targetWordCount: z.number().int().min(20).max(1500).optional().describe("Exact word target (±15%). Wins over length."),
      language: languageParam("Output language. Omit for the brand's language."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ platform, variations, theme, themeId, voice, length, targetWordCount, language, brandId }) => {
      const id = requireBrandId(brandId);
      const customTheme = typeof theme === "string" && theme.trim().length > 0 ? theme.trim() : undefined;

      const resp = await api.post<{ postId: string; sessionId?: string; pollUrl?: string; warnings?: string[] }>(
        apiPath`/api/agent/v1/brands/${id}/posts/generate`,
        {
          medium: platform,
          variationCount: variations,
          themeId: !customTheme && themeId ? themeId : undefined,
          customTheme,
          randomTheme: !customTheme && !themeId,
          voiceProfileId: voice,
          length,
          targetWordCount,
          // Omitted when the caller said nothing, so the server can tell
          // "no override" from an explicit "en" (JSON.stringify drops undefined).
          language,
          assignAsset: false,
        }
      );

      const postId = resp.postId;
      const sessionId = resp.sessionId;
      const viewInBrowser = sessionId ? generateSessionUrl(id, sessionId) : undefined;
      const maxAttempts = Math.ceil(config.generateGracePollMs / config.pollIntervalMs);
      let post: Record<string, unknown> = {};
      let completed = false;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        await new Promise<void>((r) => setTimeout(r, config.pollIntervalMs));
        post = await api.get<Record<string, unknown>>(apiPath`/api/agent/v1/posts/${postId}`);
        const inner = (post.post ?? post) as Record<string, unknown>;
        const opStatus = inner.operationStatus as string | null | undefined;
        if (opStatus === "FAILED") {
          const errMsg = (inner.errorMessage as string | undefined) ?? "Generation failed";
          throw new Error(`Post generation failed: ${errMsg}`);
        }
        if (opStatus === "COMPLETED") {
          completed = true;
          break;
        }
        if (!opStatus && inner.content) {
          completed = true;
          break;
        }
      }

      if (!completed) {
        // Grace window elapsed but the job is still running server-side — do not
        // hold the MCP request open any longer. The caller must poll get_post.
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                status: "generating",
                postId,
                ...(sessionId ? { sessionId } : {}),
                ...(viewInBrowser ? { viewInBrowser } : {}),
                ...(resp.warnings?.length ? { warnings: resp.warnings } : {}),
                message:
                  "Generation is in progress and will finish server-side. Poll it with get_post using this postId. Do NOT call generate_post again for this request — retrying will create duplicate drafts.",
              }),
            },
          ],
        };
      }

      const inner = (post.post ?? post) as Record<string, unknown>;
      let visuals: { bestPick?: Record<string, unknown>; options?: Record<string, unknown>[]; note: string } | undefined;
      try {
        await api.post(apiPath`/api/agent/v1/posts/${postId}/visuals/regenerate`, { loadExternal: true });
        const catalog = await api.get<Record<string, unknown>>(apiPath`/api/agent/v1/posts/${postId}/visuals`);
        visuals = summarizeVisuals(catalog);
      } catch {
        // visual options are best-effort; never block returning the generated content
      }
      const parsedVariations = parseVariations(inner.outputData);
      const lengthCheck = parseLengthCheck(inner);
      const editInVisualEditor = visualEditorUrl(id, postId, typeof inner.platform === "string" ? inner.platform : platform);
      const result = {
        postId,
        platform: inner.platform,
        status: inner.status,
        // All variations live on this ONE postId. content is variation 1 (the primary, already saved on the post).
        variationCount: Math.max(parsedVariations.length, 1),
        content: inner.content,
        variations: parsedVariations.length
          ? parsedVariations.map((v, i) => ({ index: i + 1, content: v.content }))
          : undefined,
        note:
          parsedVariations.length > 1
            ? `${parsedVariations.length} variations were generated under this single postId. 'content' is variation 1 (already saved). The alternatives are in the 'variations' array. To use a different one, update the post content or save it with create_post. Do NOT call generate_post again — all variations are already here.`
            : undefined,
        ...(viewInBrowser ? { viewInBrowser } : {}),
        editInVisualEditor,
        ...(visuals ? { visuals } : {}),
        ...(resp.warnings?.length ? { warnings: resp.warnings } : {}),
        ...(lengthCheck ? { lengthCheck } : {}),
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
      };
    }
  );

  // ── Generate bulk posts ───────────────────────────────────────────────────
  server.tool(
    "generate_bulk_posts",
    "Generate and schedule many posts across a date range, in the background.",
    {
      platform: z.string().describe("x | linkedin | instagram | threads | facebook"),
      days: z.number().min(1).max(90).describe("Days to fill"),
      frequency: z
        .enum(["daily", "every_other", "every_third", "weekdays"])
        .optional()
        .default("daily"),
      postsPerDay: z.number().min(1).max(5).optional().default(1),
      times: z
        .string()
        .optional()
        .default("09:00")
        .describe("Comma-separated, e.g. '09:00,14:00'"),
      voice: z.string().optional().describe("Voice profile ID"),
      language: languageParam("Output language. Omit for the brand's language."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ platform, days, frequency, postsPerDay, times, voice, language, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<Record<string, unknown>>(apiPath`/api/agent/v1/brands/${id}/posts/generate-batch`, {
        platform,
        days,
        frequency,
        postsPerDay,
        times: times?.split(",").map((t) => t.trim()),
        voiceProfileId: voice,
        // Omitted when the caller said nothing, so the server can tell
        // "no override" from an explicit "en" (JSON.stringify drops undefined).
        language,
      });
      const d = data && typeof data === "object" ? data as Record<string, unknown> : {};
      const slim: Record<string, unknown> = {};
      if (d.operationId !== undefined) slim.operationId = d.operationId;
      if (d.totalQueued !== undefined) slim.totalQueued = d.totalQueued;
      if (d.pollUrl !== undefined) slim.pollUrl = d.pollUrl;
      return {
        content: [{ type: "text" as const, text: JSON.stringify(slim) }],
      };
    }
  );

  // ── Create post (manual) ──────────────────────────────────────────────────
  server.tool(
    "create_post",
    "Save a post draft with your own content to one or more platforms. Schedule it afterwards with approve_post, or pass scheduledAt. check_social_accounts shows connected platforms. Each post returns editInVisualEditor, a direct edit URL.",
    {
      platforms: z
        .array(z.enum(PLATFORMS)),
      content: z.string(),
      scheduledAt: z
        .string()
        .datetime()
        .optional()
        .describe("ISO 8601 UTC to schedule on save, e.g. 2026-03-11T09:00:00Z"),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ platforms, content, scheduledAt, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<any>(apiPath`/api/agent/v1/brands/${id}/posts/manual`, {
        content,
        platforms,
        postType: scheduledAt ? "scheduled" : "queue",
        scheduledAt,
      });
      const posts = unwrapPosts(data);
      return {
        content: [
          {
            type: "text" as const,
            text: posts.length
              ? `Created ${posts.length} post(s):\n${JSON.stringify(posts.map((p) => ({
                  ...slimPost(p),
                  ...(typeof p.id === "string" && typeof p.platform === "string"
                    ? { editInVisualEditor: visualEditorUrl(id, p.id as string, p.platform as string) }
                    : {}),
                })), null, 2)}`
              : JSON.stringify(data, null, 2),
          },
        ],
      };
    }
  );

  // ── List posts ────────────────────────────────────────────────────────────
  server.tool(
    "list_posts",
    "List posts and drafts (single post: get_post). status 'created' finds unscheduled drafts. Published posts carry metrics at detail medium/full (null = not provided, 0 = measured zero). For account-level or ranked analytics use social_performance / social_post_performance. Page with limit/offset while pagination.hasMore. from/to filter by scheduled/published time; createdFrom/createdTo by creation time; combinable.",
    {
      status: z.enum(["created", "approved", "scheduled", "posted", "failed", "cancelled", "disapproved"]).optional(),
      platform: z.enum(PLATFORMS).optional(),
      limit: z.number().min(1).max(100).optional().default(10),
      offset: z.number().int().min(0).optional(),
      from: z.string().datetime().optional().describe("Scheduled/published at or after. UTC ending in Z only (offsets rejected), e.g. 2026-03-11T00:00:00Z."),
      to: z.string().datetime().optional().describe("Scheduled/published at or before. UTC ending in Z only."),
      createdFrom: z.string().datetime({ offset: true }).optional().describe("Created at or after. ISO 8601, Z or numeric offset."),
      createdTo: z.string().datetime({ offset: true }).optional().describe("Created at or before. ISO 8601, Z or numeric offset."),
      sort: z.enum(["engagementRate", "impressions", "reactions"]).optional().describe("Rank published posts by metric, descending (default newest first). Returns published only: don't combine with a status other than posted. No blogs. Ranks newest 1000 matches."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
      detail: detailParam("short"),
    },
    async ({ status, platform, limit, offset, from, to, createdFrom, createdTo, sort, brandId, detail }) => {
      const id = requireBrandId(brandId);
      const params = new URLSearchParams();
      if (status) params.set("status", status);
      if (platform) params.set("platform", platform);
      if (limit) params.set("limit", String(limit));
      if (offset !== undefined) params.set("offset", String(offset));
      if (from) params.set("from", from);
      if (to) params.set("to", to);
      if (createdFrom) params.set("createdFrom", createdFrom);
      if (createdTo) params.set("createdTo", createdTo);
      if (sort) params.set("sort", sort);
      const qs = apiQuery(params);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/posts${qs}`);
      const posts = unwrapPosts(data);
      const raw = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const pagination = raw.pagination && typeof raw.pagination === "object" ? raw.pagination : undefined;
      const text = JSON.stringify({
        count: posts.length,
        detail,
        ...(pagination ? { pagination } : {}),
        posts: withSortMetrics(projectList(detail, posts, postProjector), posts, sort, detail),
        ...(sort && Array.isArray(raw.notes) ? { notes: raw.notes } : {}),
      });
      return {
        content: [{ type: "text" as const, text }],
      };
    }
  );

  // ── View post ─────────────────────────────────────────────────────────────
  server.tool(
    "get_post",
    "Full content and status of one post. Multi-variation posts have a variations array under one postId. Shows the final voice-rewritten text. At detail full (medium: subset), published posts include metrics (null metric = not provided, 0 = measured zero; metrics null for drafts/scheduled). Returns contentReviewUrl (read/approve) and editInVisualEditor links.",
    {
      postId: z.string(),
      detail: detailParam("full"),
      includeOriginal: z.boolean().optional().default(false).describe("Also return the pre-rewrite draft."),
    },
    async ({ postId, detail, includeOriginal }) => {
      const data = await api.get<Record<string, unknown>>(apiPath`/api/agent/v1/posts/${postId}`);
      const raw = data as Record<string, unknown>;
      const post = (raw.post && typeof raw.post === "object" ? raw.post : raw) as Record<string, unknown>;
      const projected = project(detail, post, postProjector) as Record<string, unknown>;
      if (detail !== "short") {
        const variations = parseVariations(post.outputData);
        if (variations.length > 1) {
          projected.variationCount = variations.length;
          projected.variations = variations.map((v, i) => ({ index: i + 1, content: v.content }));
        }
      }
      if (!includeOriginal) {
        delete projected.originalContent;
      }
      if (detail !== "short") {
        if (typeof raw.webUrl === "string") {
          projected.contentReviewUrl = raw.webUrl;
        } else if (typeof post.brandId === "string") {
          projected.contentReviewUrl = postDetailUrl(post.brandId, postId);
        }
      }
      if (typeof post.brandId === "string" && typeof post.platform === "string") {
        projected.editInVisualEditor = visualEditorUrl(post.brandId, postId, post.platform);
      }
      return {
        content: [{ type: "text" as const, text: JSON.stringify(projected) }],
      };
    }
  );

  // ── Approve post ──────────────────────────────────────────────────────────
  server.tool(
    "approve_post",
    "Approve a draft post and schedule it at a future time. A Reddit draft whose check is needs_review or blocked is not approved and returns CHECK_OVERRIDE_REQUIRED with reasons. Do NOT retry with override=true unless the user explicitly says to approve that draft anyway.",
    {
      postId: z.string(),
      scheduledAt: z.string().datetime().describe("Future ISO 8601 UTC, e.g. 2026-03-11T09:00:00Z"),
      timezone: z.string().optional().describe("User's IANA timezone, e.g. 'America/New_York'"),
      override: z.boolean().optional().describe("Only for a failed-check Reddit draft, on the user's explicit request."),
    },
    async ({ postId, scheduledAt, timezone, override }) => {
      let data: Record<string, unknown>;
      try {
        data = await api.post<Record<string, unknown>>(apiPath`/api/agent/v1/posts/${postId}/approve`, {
          postAt: scheduledAt,
          userTimezone: timezone,
          ...(override ? { override: true } : {}),
        });
      } catch (err) {
        if (err instanceof ApiError && /CHECK_OVERRIDE_REQUIRED/.test(err.message)) {
          const check = summarizeCheck({ check: err.details?.check });
          return {
            isError: true,
            content: [{
              type: "text" as const,
              text: JSON.stringify({
                code: "CHECK_OVERRIDE_REQUIRED",
                approved: false,
                postId,
                check,
                instruction:
                  "This Reddit draft did not pass its check and was NOT approved. Show the user the reasons. Do NOT retry with override=true unless the user explicitly says to approve the draft anyway; otherwise edit or rewrite it.",
              }),
            }],
          };
        }
        throw err;
      }
      const d = data && typeof data === "object" ? data as Record<string, unknown> : {};
      const inner = (d.post && typeof d.post === "object" ? d.post : d) as Record<string, unknown>;
      const confirmation: Record<string, unknown> = {
        postId: (inner.id as string | undefined) ?? postId,
        status: inner.status,
      };
      if (inner.scheduledAt !== undefined) confirmation.scheduledAt = inner.scheduledAt;
      else if (inner.postAt !== undefined) confirmation.scheduledAt = inner.postAt;
      if (inner.webUrl !== undefined) confirmation.webUrl = inner.webUrl;
      return {
        content: [{ type: "text" as const, text: JSON.stringify(confirmation) }],
      };
    }
  );

  // ── Reschedule post ───────────────────────────────────────────────────────
  server.tool(
    "reschedule_post",
    "Move a scheduled post to a new time.",
    {
      postId: z.string(),
      scheduledAt: z.string().datetime().describe("Future ISO 8601 UTC datetime"),
    },
    async ({ postId, scheduledAt }) => {
      const data = await api.patch<Record<string, unknown>>(apiPath`/api/agent/v1/posts/${postId}`, { scheduledAt });
      const d = data && typeof data === "object" ? data as Record<string, unknown> : {};
      const inner = (d.post && typeof d.post === "object" ? d.post : d) as Record<string, unknown>;
      const confirmation: Record<string, unknown> = {
        postId: (inner.id as string | undefined) ?? postId,
        status: inner.status,
      };
      if (inner.scheduledAt !== undefined) confirmation.scheduledAt = inner.scheduledAt;
      else if (inner.postAt !== undefined) confirmation.scheduledAt = inner.postAt;
      return {
        content: [{ type: "text" as const, text: JSON.stringify(confirmation) }],
      };
    }
  );

  // ── Update post text ──────────────────────────────────────────────────────
  server.tool(
    "update_post",
    "Overwrite a post's text with the full new text; this is what gets published. Drafts and scheduled posts only, not posted ones. Visuals, schedule and account are unchanged. On multi-variation posts, get_post's variations keep the original versions. For Reddit drafts (title or body) use reddit_edit_draft.",
    {
      postId: z.string(),
      content: z.string().min(1).describe("Full new text"),
    },
    async ({ postId, content }) => {
      const data = await api.patch<Record<string, unknown>>(apiPath`/api/agent/v1/posts/${postId}`, { content });
      const d = data && typeof data === "object" ? data as Record<string, unknown> : {};
      const inner = (d.post && typeof d.post === "object" ? d.post : d) as Record<string, unknown>;
      const confirmation: Record<string, unknown> = {
        postId: (inner.id as string | undefined) ?? postId,
        status: inner.status,
        content: inner.content,
      };
      if (inner.scheduledAt !== undefined) confirmation.scheduledAt = inner.scheduledAt;
      else if (inner.postAt !== undefined) confirmation.scheduledAt = inner.postAt;
      const webUrl = d.webUrl ?? inner.webUrl;
      if (webUrl !== undefined) confirmation.webUrl = webUrl;
      return {
        content: [{ type: "text" as const, text: JSON.stringify(confirmation) }],
      };
    }
  );

  // ── Schedule post (alias: approve with time) ──────────────────────────────
  server.tool(
    "schedule_post",
    "Schedule a draft or approved post for a future time; status becomes 'scheduled'. Equivalent to approve_post.",
    {
      postId: z.string(),
      scheduledAt: z.string().datetime().describe("Future UTC time, e.g. 2026-06-01T09:00:00Z"),
      timezone: z.string().optional().describe("User timezone, e.g. 'America/New_York'"),
    },
    async ({ postId, scheduledAt, timezone }) => {
      const data = await api.post<Record<string, unknown>>(apiPath`/api/agent/v1/posts/${postId}/approve`, {
        postAt: scheduledAt,
        userTimezone: timezone,
      });
      const d = data && typeof data === "object" ? data as Record<string, unknown> : {};
      const inner = (d.post && typeof d.post === "object" ? d.post : d) as Record<string, unknown>;
      const confirmation: Record<string, unknown> = {
        postId: (inner.id as string | undefined) ?? postId,
        status: inner.status,
      };
      if (inner.scheduledAt !== undefined) confirmation.scheduledAt = inner.scheduledAt;
      else if (inner.postAt !== undefined) confirmation.scheduledAt = inner.postAt;
      if (inner.webUrl !== undefined) confirmation.webUrl = inner.webUrl;
      return {
        content: [{ type: "text" as const, text: JSON.stringify(confirmation) }],
      };
    }
  );

  // ── Reply to X post ────────────────────────────────────────────────────────
  server.tool(
    "reply_to_x_post",
    "Reply to an X (Twitter) post from the brand's connected X account. Publishes immediately by default. Starter (PRO)+.",
    {
      replyTo: z.string().describe("Tweet URL or numeric tweet id."),
      content: z.string().describe("Reply text"),
      postType: z
        .enum(["now", "scheduled", "queue"])
        .optional()
        .describe("now (default, publishes immediately), scheduled (requires scheduledAt), queue (save as draft)."),
      scheduledAt: z.string().datetime().optional().describe("Future ISO 8601 UTC, required when postType is scheduled."),
      timezone: z.string().optional().describe("e.g. 'America/New_York'"),
      postingAccountId: z.string().optional().describe("From check_social_accounts, if the brand has several X accounts. Omit for default."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ replyTo, content, postType, scheduledAt, timezone, postingAccountId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<Record<string, unknown>>(apiPath`/api/agent/v1/brands/${id}/posts/x-reply`, {
        replyTo,
        content,
        postType,
        scheduledAt,
        userTimezone: timezone,
        postingAccountId,
      });
      const d = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const inner = (d.post && typeof d.post === "object" ? d.post : d) as Record<string, unknown>;
      const confirmation: Record<string, unknown> = {
        postId: inner.id,
        status: inner.status,
      };
      if (inner.platformPostId !== undefined) confirmation.platformPostId = inner.platformPostId;
      if (inner.postLink !== undefined) confirmation.postLink = inner.postLink;
      if (d.webUrl !== undefined) confirmation.webUrl = d.webUrl;
      return {
        content: [{ type: "text" as const, text: JSON.stringify(confirmation) }],
      };
    }
  );

  // ── Cancel post ───────────────────────────────────────────────────────────
  server.tool(
    "cancel_post",
    "Cancel a scheduled or approved post, returning it to draft. To remove it, use delete_post.",
    {
      postId: z.string(),
    },
    async ({ postId }) => {
      const data = await api.patch<Record<string, unknown>>(apiPath`/api/agent/v1/posts/${postId}`, { action: "cancel" });
      const d = data && typeof data === "object" ? data as Record<string, unknown> : {};
      const inner = (d.post && typeof d.post === "object" ? d.post : d) as Record<string, unknown>;
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ postId: (inner.id as string | undefined) ?? postId, status: inner.status }) }],
      };
    }
  );

  // ── Cancel / delete post ──────────────────────────────────────────────────
  server.tool(
    "delete_post",
    "Cancel and delete a post in any status (draft, scheduled or posted).",
    { postId: z.string() },
    async ({ postId }) => {
      await api.delete(apiPath`/api/agent/v1/posts/${postId}`);
      return {
        content: [{ type: "text" as const, text: `Post ${postId} deleted.` }],
      };
    }
  );

  // ── Calendar ──────────────────────────────────────────────────────────────
  server.tool(
    "get_calendar",
    "Upcoming scheduled posts sorted by date. For one post use get_post.",
    {
      days: z.number().min(1).max(90).optional().default(14).describe("Days ahead"),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
      detail: detailParam("short"),
    },
    async ({ days, brandId, detail }) => {
      const id = requireBrandId(brandId);
      const from = new Date().toISOString();
      const to = new Date(Date.now() + days * 86_400_000).toISOString();
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/posts?status=scheduled&from=${from}&to=${to}&limit=200`
      );
      const posts = unwrapPosts(data);
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ count: posts.length, detail, posts: projectList(detail, posts, postProjector) }) }],
      };
    }
  );
}
