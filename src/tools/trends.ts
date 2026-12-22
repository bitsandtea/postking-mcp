import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { detailParam, projectList, truncate, type Projector } from "../detail.js";
import { apiPath, apiQuery } from "../apiPath.js";

/**
 * Trends + Content Templates tools.
 *
 * Canonical agent flow (`trends_to_post` guided prompt):
 *   1. Browse trending posts  → trends_list (account/niche-scoped, no brand required)
 *   2. Extract a template     → template_extract (AI deconstructs a trending post)
 *      OR pick best-fit       → template_pick (AI scores existing saved templates)
 *   3. Save if useful         → template_create (persist extracted template)
 *   4. Generate post          → create_post / existing post-generation tools
 *
 * Account-scoped tools (NO brandId): trends_list.
 * Brand-scoped tools: template_list, template_create, template_update,
 *   template_delete, template_extract, template_pick.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

// ── Projectors ────────────────────────────────────────────────────────────────

const templateProj: Projector<Record<string, unknown>> = {
  short: (r) => ({
    id: r.id,
    title: r.title,
    category: r.category,
  }),
  medium: (r) => ({
    id: r.id,
    title: r.title,
    category: r.category,
    platforms: r.platforms,
    isFavorite: r.isFavorite,
    bodyPreview: truncate(r.body, 160),
  }),
};

// ── Tool registration ─────────────────────────────────────────────────────────

export function registerTrendsTools(server: McpServer) {
  // ── trends_list ──────────────────────────────────────────────────────────────
  // ACCOUNT-SCOPED — no requireBrandId, no brandId param
  server.tool(
    "trends_list",
    "Top trending posts for a niche and platform, each with hook, template, pattern and why it went viral. Not brand-specific. Crawled every 3 days.",
    {
      niche: z
        .string()
        .optional()
        .describe(
          "ai-saas (default) | marketing | web3"
        ),
      platform: z
        .string()
        .optional()
        .describe("Only x (default)."),
      days: z
        .number()
        .int()
        .min(1)
        .max(30)
        .optional()
        .describe(
          "Look-back days, default 3 (freshest batch)."
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Default 20."),
      sort: z
        .enum(["engagement", "recent"])
        .optional()
        .describe(
          "Default engagement; recent = newest crawled."
        ),
    },
    async ({ niche, platform, days, limit, sort }) => {
      const qs = new URLSearchParams();
      if (niche) qs.set("niche", niche);
      if (platform) qs.set("platform", platform);
      if (days !== undefined) qs.set("days", String(days));
      if (limit !== undefined) qs.set("limit", String(limit));
      if (sort) qs.set("sort", sort);
      const suffix = apiQuery(qs);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/trends${suffix}`);
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── template_list ────────────────────────────────────────────────────────────
  server.tool(
    "template_list",
    "List the brand's saved content templates, favorites first, then most used.",
    {
      detail: detailParam("short"),
      category: z
        .string()
        .optional()
        .describe("e.g. 'hook', 'cta', 'thread'. Omit for all."),
      brandId: brandOpt,
    },
    async ({ detail, category, brandId }) => {
      const id = requireBrandId(brandId);
      const qs = new URLSearchParams();
      if (category) qs.set("category", category);
      const suffix = apiQuery(qs);
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/content-templates${suffix}`
      );
      // The agent-v1 wrapper may return { templates: [...] } or a bare array.
      // Handle both defensively.
      let rows: Record<string, unknown>[];
      if (Array.isArray(data)) {
        rows = (data as unknown[]).filter(
          (r): r is Record<string, unknown> => !!r && typeof r === "object"
        );
      } else {
        const raw =
          data && typeof data === "object" ? (data as Record<string, unknown>) : {};
        rows = Array.isArray(raw.templates)
          ? (raw.templates as unknown[]).filter(
              (r): r is Record<string, unknown> => !!r && typeof r === "object"
            )
          : [];
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              count: rows.length,
              detail,
              templates: projectList(detail, rows, templateProj),
            }),
          },
        ],
      };
    }
  );

  // ── template_create ──────────────────────────────────────────────────────────
  server.tool(
    "template_create",
    "Create brand content templates. Pass single-template fields (title and body required), or templates[] for bulk, which takes precedence.",
    {
      title: z.string().min(1).optional().describe("Required for single creation."),
      body: z
        .string()
        .min(1)
        .optional()
        .describe("Text with placeholders, e.g. '[HOOK] ... [CTA]'. Required for single creation."),
      example: z
        .string()
        .nullable()
        .optional()
        .describe("Filled-in example post."),
      category: z
        .string()
        .nullable()
        .optional()
        .describe("e.g. hook, thread, cta."),
      pattern: z
        .string()
        .nullable()
        .optional()
        .describe("Rhetorical or structural pattern in plain language."),
      platforms: z
        .array(z.string())
        .optional()
        .describe("e.g. ['x','linkedin']."),
      isFavorite: z
        .boolean()
        .optional()
        .describe("Listed first."),
      templates: z
        .array(
          z.object({
            title: z.string().min(1),
            body: z.string().min(1),
            example: z.string().nullable().optional(),
            category: z.string().nullable().optional(),
            pattern: z.string().nullable().optional(),
            platforms: z.array(z.string()).optional(),
            isFavorite: z.boolean().optional(),
          })
        )
        .optional()
        .describe("Bulk create; overrides single fields."),
      brandId: brandOpt,
    },
    async ({ title, body, example, category, pattern, platforms, isFavorite, templates, brandId }) => {
      const id = requireBrandId(brandId);
      const payload = templates && templates.length > 0
        ? templates
        : { title, body, example, category, pattern, platforms, isFavorite };
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/content-templates`,
        payload
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── template_update ──────────────────────────────────────────────────────────
  server.tool(
    "template_update",
    "Update a content template. Only supplied fields change.",
    {
      templateId: z.string(),
      title: z.string().min(1).optional(),
      body: z.string().min(1).optional(),
      example: z.string().nullable().optional().describe("Example post."),
      category: z.string().nullable().optional().describe("Category label."),
      pattern: z.string().nullable().optional().describe("Pattern description."),
      platforms: z.array(z.string()).optional(),
      isFavorite: z.boolean().optional(),
      brandId: brandOpt,
    },
    async ({ templateId, title, body, example, category, pattern, platforms, isFavorite, brandId }) => {
      const id = requireBrandId(brandId);
      const payload: Record<string, unknown> = {};
      if (title !== undefined) payload.title = title;
      if (body !== undefined) payload.body = body;
      if (example !== undefined) payload.example = example;
      if (category !== undefined) payload.category = category;
      if (pattern !== undefined) payload.pattern = pattern;
      if (platforms !== undefined) payload.platforms = platforms;
      if (isFavorite !== undefined) payload.isFavorite = isFavorite;
      const data = await api.patch<unknown>(
        apiPath`/api/agent/v1/brands/${id}/content-templates/${templateId}`,
        payload
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data ?? { ok: true }) }] };
    }
  );

  // ── template_delete ──────────────────────────────────────────────────────────
  server.tool(
    "template_delete",
    [
      "Permanently delete a content template from the brand.",
      "This action is irreversible.",
    ].join(" "),
    {
      templateId: z.string().describe("ID of the content template to delete."),
      brandId: brandOpt,
    },
    async ({ templateId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.delete<unknown>(
        apiPath`/api/agent/v1/brands/${id}/content-templates/${templateId}`
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data ?? { ok: true }) }] };
    }
  );

  // ── template_extract ─────────────────────────────────────────────────────────
  server.tool(
    "template_extract",
    "Extract a reusable content template from pasted post text. Synchronous, no polling. Returns the template, plus its id if saved.",
    {
      postText: z
        .string()
        .min(10)
        .describe("Full post text."),
      save: z
        .boolean()
        .optional()
        .describe("true saves it to the brand's template library."),
      brandId: brandOpt,
    },
    async ({ postText, save, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = { postText };
      if (save !== undefined) body.save = save;
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/content-templates/extract`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );

  // ── template_pick ────────────────────────────────────────────────────────────
  server.tool(
    "template_pick",
    "AI picks the best N of the candidate templates you pass for a theme. Does not read stored templates: call template_list with detail='full' first and pass the results. Synchronous. Returns templateIds, ordered.",
    {
      count: z
        .number()
        .int()
        .min(1)
        .max(20)
        .describe("How many to pick."),
      theme: z
        .string()
        .min(1)
        .describe("Topic or theme to match, e.g. 'AI productivity tips'."),
      templates: z
        .array(
          z.object({
            id: z.string(),
            title: z.string(),
            body: z.string(),
            category: z.string().nullable().describe("null if unset."),
          })
        )
        .min(1)
        .describe(
          "Candidates from template_list."
        ),
      brandId: brandOpt,
    },
    async ({ count, theme, templates, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/content-templates/pick`,
        { count, theme, templates }
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    }
  );
}
