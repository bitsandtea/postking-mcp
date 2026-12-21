import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { detailParam, projectList, truncate, type Detail, type Projector } from "../detail.js";
import { getActiveBrandId } from "../state.js";
import { visualEditorUrl } from "../links.js";
import { apiPath, apiQuery } from "../apiPath.js";

// Slim a visual option item: keep pickArgs, drop templateParams and _internal
function slimVisualOption(item: Record<string, unknown>): Record<string, unknown> {
  const slim: Record<string, unknown> = {};
  const keep = ["slot", "kind", "style", "variant", "displayLabel", "recommended", "pickArgs"] as const;
  for (const k of keep) {
    if (item[k] !== undefined) slim[k] = item[k];
  }
  return slim;
}

// Recursively collect visual option items from a catalog object.
// An item is recognized by having slot/kind/pickArgs/templateParams/_internal.
function collectSlimOptions(val: unknown, visited = new WeakSet<object>()): Record<string, unknown>[] {
  if (!val || typeof val !== "object") return [];
  if (visited.has(val as object)) return [];
  visited.add(val as object);
  if (Array.isArray(val)) {
    const results: Record<string, unknown>[] = [];
    for (const item of val) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const it = item as Record<string, unknown>;
        if ("slot" in it || "kind" in it || "pickArgs" in it || "templateParams" in it || "_internal" in it) {
          results.push(slimVisualOption(it));
        } else {
          results.push(...collectSlimOptions(item, visited));
        }
      }
    }
    return results;
  }
  // Object: skip bestPick key, recurse into other values
  const d = val as Record<string, unknown>;
  const results: Record<string, unknown>[] = [];
  for (const [key, v] of Object.entries(d)) {
    if (key === "bestPick") continue;
    results.push(...collectSlimOptions(v, visited));
  }
  return results;
}

// Project a visual catalog response
function projectVisualCatalog(detail: Detail, data: unknown): unknown {
  if (detail === "full") return data;
  const d = data && typeof data === "object" ? data as Record<string, unknown> : {};
  if (detail === "short") {
    const bp = d.bestPick;
    const bestPick = bp && typeof bp === "object" ? (bp as Record<string, unknown>).id ?? null : bp ?? null;
    // Count items per known bucket (may be nested under byPlatform or options or directly)
    const BUCKETS = ["smart", "card", "quote", "photo", "video"] as const;
    const counts: Record<string, number> = {};
    function addCounts(obj: unknown): void {
      if (!obj || typeof obj !== "object") return;
      if (Array.isArray(obj)) return;
      const o = obj as Record<string, unknown>;
      for (const bucket of BUCKETS) {
        if (Array.isArray(o[bucket])) {
          counts[bucket] = (counts[bucket] ?? 0) + (o[bucket] as unknown[]).length;
        }
      }
      for (const [k, v] of Object.entries(o)) {
        if (!BUCKETS.includes(k as typeof BUCKETS[number]) && v && typeof v === "object" && !Array.isArray(v)) {
          addCounts(v);
        }
      }
    }
    addCounts(d);
    return { bestPick, counts };
  }
  // medium: flat slim option list
  return collectSlimOptions(data);
}

// Medium card shape
function mediumCard(card: Record<string, unknown>, i: number): Record<string, unknown> {
  return {
    id: card.id,
    index: (card.index as number | undefined) ?? i + 1,
    title: card.title,
    body: truncate(card.body, 200),
  };
}

function extractCards(data: unknown): Record<string, unknown>[] {
  if (!data || typeof data !== "object") return [];
  const d = data as Record<string, unknown>;
  const arr = Array.isArray(d.cards) ? d.cards : Array.isArray(data) ? data : [];
  return (arr as unknown[]).filter((x): x is Record<string, unknown> => x !== null && typeof x === "object");
}

export function registerVisualsPostTools(server: McpServer) {
  // ── Generate post visual options ──────────────────────────────────────────
  server.tool(
    "generate_post_visual_options",
    [
      "Fetch available visual options for a post — card templates, library matches, stock photos.",
      "Returns a bestPick recommendation plus categorized options per platform.",
      "Use pick_post_visual to apply one of the returned options.",
      "Returns slim option list with pickArgs by default (medium). Use detail='short' for counts only, 'full' for raw catalog.",
      "Includes editInVisualEditor: a direct URL to edit the post in the visual editor (when active brand is set).",
    ].join(" "),
    {
      postId: z.string().describe("Post ID"),
      platform: z.string().optional().describe("Filter to a specific platform, e.g. 'linkedin'"),
      category: z
        .enum(["smart", "card", "quote", "photo", "video"])
        .optional()
        .describe("Filter by visual category"),
      detail: detailParam("medium"),
    },
    async ({ postId, platform, category, detail }) => {
      const params = new URLSearchParams();
      if (platform) params.set("platform", platform);
      if (category) params.set("category", category);
      const qs = apiQuery(params);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/posts/${postId}/visuals${qs}`);
      const activeBrandId = getActiveBrandId();
      const projected = projectVisualCatalog(detail, data);
      const result = activeBrandId && platform
        ? { ...(typeof projected === "object" && projected !== null && !Array.isArray(projected) ? projected as Record<string, unknown> : { data: projected }), editInVisualEditor: visualEditorUrl(activeBrandId, postId, platform) }
        : projected;
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  // ── Regenerate visual options ─────────────────────────────────────────────
  server.tool(
    "regenerate_post_visual",
    [
      "Refresh the auto-generated visual option set for a post: reloads stock photo results and regenerates quote/card templates.",
      "It does NOT match or re-score brand library assets — AI brand-asset matching is deliberately disabled here for cost.",
      "To attach one of your own uploaded photos, call list_assets to find the asset ID, then pick_post_visual with assetId (or assetIds for several) — no need to call this tool first.",
      "Returns slim option list with pickArgs by default (medium). Use detail='short' for counts only, 'full' for raw catalog. Includes editInVisualEditor: a direct URL to edit the post in the visual editor (when active brand is set).",
    ].join(" "),
    {
      postId: z.string().describe("Post ID"),
      loadExternal: z.boolean().optional().default(false).describe("Also reload external stock sources"),
      platform: z.string().optional().describe("Limit regeneration to a specific platform"),
      detail: detailParam("medium"),
    },
    async ({ postId, loadExternal, platform, detail }) => {
      const body: Record<string, unknown> = {};
      if (loadExternal) body.loadExternal = true;
      if (platform) body.platform = platform;
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/posts/${postId}/visuals/regenerate`,
        body
      );
      const activeBrandId = getActiveBrandId();
      const projected = projectVisualCatalog(detail, data);
      const result = activeBrandId && platform
        ? { ...(typeof projected === "object" && projected !== null && !Array.isArray(projected) ? projected as Record<string, unknown> : { data: projected }), editInVisualEditor: visualEditorUrl(activeBrandId, postId, platform) }
        : projected;
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  // ── Pick post visual ──────────────────────────────────────────────────────
  server.tool(
    "pick_post_visual",
    [
      "Select or attach the visual(s) for a post on a given platform.",
      "Two ways to use this tool:",
      "(1) Template/stock pick from generate_post_visual_options: use the chosen option's `pickArgs` VERBATIM —",
      "for card/quote templates that means passing kind + style + variant together;",
      "for a stock/smart photo, pass the assetId or slot from its pickArgs. Do not invent style names.",
      "variant is a 1-based template variant index. Template picks (kind 'quote'/'card') are single-image and cannot be combined with assetIds or append.",
      "(2) Attach your own brand-library photo(s) directly: any asset ID from list_assets can be passed as `assetId` (single) or `assetIds` (ordered list, for a multi-image post) —",
      "it does NOT need to appear in generate_post_visual_options first. Pass `append: true` to add to the post's existing attached assets instead of replacing them (e.g. to build up a multi-image post over several calls).",
      "Per-platform image-count caps (e.g. Threads, LinkedIn, Instagram, X, Facebook) are enforced server-side — if a cap is exceeded the API call will reject with an error naming the limit.",
      "Includes editInVisualEditor: a direct URL to edit the post in the visual editor (when active brand is set).",
    ].join(" "),
    {
      postId: z.string().describe("Post ID"),
      platform: z.string().describe("Target platform, e.g. 'linkedin'"),
      kind: z
        .enum(["smart", "quote", "card", "photo", "video"])
        .optional()
        .describe(
          "Visual kind, taken verbatim from the chosen option's pickArgs. REQUIRED when picking a card or quote template style (e.g. kind:'quote' with style:'gradient-bold'). If omitted, the server assumes 'card' and will reject quote styles."
        ),
      style: z.string().optional().describe("Template style name from generate_post_visual_options"),
      variant: z.number().int().optional().describe("Template variant index"),
      assetId: z
        .string()
        .optional()
        .describe(
          "A single asset ID — from generate_post_visual_options' pickArgs (library/smart match or stock photo), OR any brand-library asset ID from list_assets. Library assets do not need to have appeared in generate_post_visual_options first."
        ),
      assetIds: z
        .array(z.string())
        .optional()
        .describe(
          "Ordered list of brand-library asset IDs (from list_assets) to attach as a multi-image post. Not for template picks (kind 'quote'/'card'). Combine with append:true to add to existing attachments instead of replacing them."
        ),
      append: z
        .boolean()
        .optional()
        .describe(
          "When true, add assetId/assetIds to the post's existing attached assets instead of replacing them. Only meaningful with assetId/assetIds, not with template picks."
        ),
      slot: z.string().optional().describe("Internal template slot key (advanced)"),
    },
    async ({ postId, platform, kind, style, variant, assetId, assetIds, append, slot }) => {
      if (!style && !assetId && !assetIds?.length && !slot) {
        return {
          content: [{ type: "text" as const, text: "Provide one of: style, assetId, assetIds, or slot." }],
        };
      }
      const pick: Record<string, unknown> = {};
      if (kind) pick.kind = kind;
      if (style) pick.style = style;
      if (variant !== undefined) pick.variant = variant;
      if (assetId) pick.assetId = assetId;
      if (assetIds?.length) pick.assetIds = assetIds;
      if (append !== undefined) pick.append = append;
      if (slot) pick.slot = slot;
      const data = await api.patch<any>(apiPath`/api/agent/v1/posts/${postId}/visuals`, {
        platform,
        pick,
      });
      const activeBrandId = getActiveBrandId();
      const baseResult = data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : { data };
      const result = activeBrandId
        ? { ...baseResult, editInVisualEditor: visualEditorUrl(activeBrandId, postId, platform) }
        : baseResult;
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  // ── Clear post visual ─────────────────────────────────────────────────────
  server.tool(
    "clear_post_visual",
    "Remove the selected visual from a post for a specific platform. Includes editInVisualEditor: a direct URL to edit the post in the visual editor (when active brand is set).",
    {
      postId: z.string().describe("Post ID"),
      platform: z.string().describe("Platform to clear the visual for, e.g. 'linkedin'"),
    },
    async ({ postId, platform }) => {
      const data = await api.patch<any>(apiPath`/api/agent/v1/posts/${postId}/visuals`, {
        platform,
        pick: { clear: true },
      });
      const activeBrandId = getActiveBrandId();
      const baseResult = data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : { data };
      const result = activeBrandId
        ? { ...baseResult, editInVisualEditor: visualEditorUrl(activeBrandId, postId, platform) }
        : baseResult;
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  // ── List post cards ───────────────────────────────────────────────────────
  server.tool(
    "list_post_cards",
    "List the carousel cards attached to a post. Cards are used for LinkedIn carousel / PDF generation. Returns {index,title} by default; use detail='medium' for truncated body, 'full' for all fields.",
    {
      postId: z.string().describe("Post ID"),
      detail: detailParam("short"),
    },
    async ({ postId, detail }) => {
      const data = await api.get<Record<string, unknown>>(apiPath`/api/agent/v1/posts/${postId}/cards`);
      const cards = extractCards(data);
      const cardProjector: Projector<Record<string, unknown>> = {
        short: (c) => ({ id: c.id, index: c.index, title: c.title }),
        medium: (c) => ({ id: c.id, index: c.index, title: c.title, body: truncate(c.body, 200) }),
      };
      const text = JSON.stringify({ count: cards.length, detail, cards: projectList(detail, cards, cardProjector) });
      return { content: [{ type: "text" as const, text }] };
    }
  );

  // ── Edit a single card ────────────────────────────────────────────────────
  server.tool(
    "edit_post_card",
    [
      "Edit a single carousel card on a post by its 1-based index.",
      "Provide title and/or body to update. Set rerender=true to regenerate the visual asset.",
      "Calls the PostKing Agent API (`GET and PATCH /api/agent/v1/posts/{postId}/cards`); API reference: https://try.postking.app/api/agent/v1/openapi.json, docs: https://docs.postking.app/social/visuals.",
    ].join(" "),
    {
      postId: z.string().describe("Post ID"),
      cardIndex: z.number().int().min(1).describe("1-based card index (1 = first card)"),
      title: z.string().optional().describe("Card title"),
      body: z.string().optional().describe("Card body text"),
      number: z.string().optional().describe("Card number label"),
      rerender: z.boolean().optional().default(false).describe("Regenerate visual assets after edit"),
    },
    async ({ postId, cardIndex, title, body, number, rerender }) => {
      // Fetch existing cards first so we can do a targeted patch
      const getRes = await api.get<Record<string, unknown>>(apiPath`/api/agent/v1/posts/${postId}/cards`);
      const existingCards = Array.isArray(getRes.cards) ? getRes.cards as Record<string, unknown>[] : [];
      if (cardIndex > existingCards.length) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Post ${postId} has ${existingCards.length} card(s); cardIndex ${cardIndex} is out of range.`,
            },
          ],
        };
      }
      const updated = existingCards.map((card: Record<string, unknown>, i: number) => {
        if (i === cardIndex - 1) {
          return {
            ...card,
            ...(title !== undefined ? { title } : {}),
            ...(body !== undefined ? { body } : {}),
            ...(number !== undefined ? { number } : {}),
          };
        }
        return card;
      });
      const data = await api.patch<Record<string, unknown>>(apiPath`/api/agent/v1/posts/${postId}/cards`, {
        cards: updated,
        rerender,
      });
      const resultCards = extractCards(data);
      const trimmed = resultCards.map((c, i) => mediumCard(c, i));
      return { content: [{ type: "text" as const, text: JSON.stringify(trimmed) }] };
    }
  );

  // ── Bulk-replace cards ────────────────────────────────────────────────────
  server.tool(
    "set_post_cards",
    "Bulk-replace all carousel cards for a post. Provide a full array of card objects with title, body, and optional number.",
    {
      postId: z.string().describe("Post ID"),
      cards: z
        .array(
          z.object({
            title: z.string().optional(),
            body: z.string().optional(),
            number: z.string().optional(),
          })
        )
        .describe("Full replacement array of card objects"),
      rerender: z.boolean().optional().default(false).describe("Regenerate visual assets after update"),
    },
    async ({ postId, cards, rerender }) => {
      const data = await api.patch<Record<string, unknown>>(apiPath`/api/agent/v1/posts/${postId}/cards`, {
        cards,
        rerender,
      });
      const resultCards = extractCards(data);
      const trimmed = resultCards.map((c, i) => mediumCard(c, i));
      return { content: [{ type: "text" as const, text: JSON.stringify(trimmed) }] };
    }
  );

  // ── Generate carousel PDF ─────────────────────────────────────────────────
  server.tool(
    "generate_post_carousel",
    [
      "Generate a carousel PDF for a LinkedIn (or other) post from the post's cards.",
      "Returns an asset ID and download URL for the PDF.",
      "Requires cards to be set first via set_post_cards or edit_post_card — the carousel's actual page content always comes from those rendered card assets, never from postContent.",
      "postContent does NOT change what appears in the carousel. It's only a fallback used to build a readable output filename when title is omitted: the first ~5 words become a slugified filename (e.g. \"my-launch-post-is-here.pdf\"). Pass title when you want control over the filename; postContent is a same-value convenience (e.g. the post's own content) for callers that don't have a title handy.",
    ].join(" "),
    {
      postId: z.string().describe("Post ID"),
      style: z.string().optional().describe("Card template style name"),
      variant: z.number().int().optional().describe("Template variant index"),
      title: z.string().optional().describe("Carousel title override — used to build the output filename. Takes priority over postContent."),
      postContent: z.string().optional().describe("Fallback source for the output filename when title is omitted (e.g. pass the post's content). Purely cosmetic — has no effect on the carousel's pages, which always come from the post's rendered cards."),
    },
    async ({ postId, style, variant, title, postContent }) => {
      const body: Record<string, unknown> = {};
      if (style) body.style = style;
      if (variant !== undefined) body.variant = variant;
      if (title) body.title = title;
      if (postContent) body.postContent = postContent;
      const data = await api.post<any>(apiPath`/api/agent/v1/posts/${postId}/carousel`, body);
      const asset = data?.asset ?? data;
      return { content: [{ type: "text" as const, text: JSON.stringify(asset, null, 2) }] };
    }
  );
}
