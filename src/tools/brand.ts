import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { pollUntilDone } from "../poll.js";
import {
  requireBrandId,
  setActiveBrandId,
  getActiveBrandId,
  isBrandAllowed,
  BRAND_ID_PATTERN,
  MAX_BRAND_ID_LENGTH,
} from "../state.js";
import { detailParam, projectList, truncate, type Projector } from "../detail.js";
import { SUPPORTED_LANGUAGES, SUPPORTED_LANGUAGE_CODES, languageParam } from "../languages.js";
import { apiPath, apiQuery } from "../apiPath.js";

function slimBrand(b: any) {
  return { id: b.id, name: b.name, website: b.website, description: b.description };
}
function slimTheme(t: any) {
  return { id: t.id, title: t.title, content: typeof t.content === "string" ? t.content.slice(0, 200) : t.content };
}

export function registerBrandTools(server: McpServer) {
  // ── List brands ──────────────────────────────────────────────────────────
  server.tool(
    "list_brands",
    "List brands on your account. For one brand in depth, call get_brand_info with detail='full'.",
    {
      detail: detailParam("short"),
    },
    async ({ detail }) => {
      const data = await api.get<{ brands?: unknown[] }>(apiPath`/api/agent/v1/brands`);
      const raw = (Array.isArray(data) ? data : (data.brands ?? [data])) as Record<string, unknown>[];
      const active = getActiveBrandId();
      const proj: Projector<Record<string, unknown>> = {
        short: (b) => ({ id: b.id, name: b.name, website: b.website }),
        medium: (b) => slimBrand(b),
      };
      const result = { count: raw.length, detail, activeBrandId: active, brands: projectList(detail, raw, proj) };
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(result),
          },
        ],
      };
    }
  );

  // ── Set active brand ──────────────────────────────────────────────────────
  server.tool(
    "set_active_brand",
    "Set the active brand for this session. All subsequent tools will use this brand by default.",
    { brandId: z.string().max(MAX_BRAND_ID_LENGTH).regex(BRAND_ID_PATTERN).describe("The brand ID to activate") },
    async ({ brandId }) => {
      if (!(await isBrandAllowed(brandId))) {
        throw new Error(
          "This connection does not have access to that brand. Call list_brand_access to see which it can reach, or request_brand_access to ask for it."
        );
      }
      if (!setActiveBrandId(brandId)) {
        throw new Error("This server cannot remember another brand selection right now. Pass brandId on each call instead.");
      }
      return {
        content: [
          {
            type: "text" as const,
            text: `Active brand set to: ${brandId}`,
          },
        ],
      };
    }
  );

  // ── Get brand info ────────────────────────────────────────────────────────
  server.tool(
    "get_brand_info",
    "Get a brand's profile: core identity plus slim summaries. For full detail use list_themes, list_voices, list_blog_authors, list_posts, get_brand_members.",
    {
      detail: detailParam("full"),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<Record<string, unknown>>(apiPath`/api/agent/v1/brands/${id}`);
      const { audienceData, operationStatus, blogArticles, ...slim } = data ?? {};
      const result = detail === "short"
        ? { id: data?.id, name: data?.name, ...(data?.websiteUrl ? { websiteUrl: data?.websiteUrl } : {}) }
        : detail === "medium"
        ? slim
        : data;
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
      };
    }
  );

  // ── Create brand (interactive step 1 — manual path) ──────────────────────
  server.tool(
    "create_brand",
    "Step 1 of manual brand onboarding (no website crawl). Creates the brand, sets it active and returns nextStep: ask the user which platforms they publish on, then call set_brand_mediums with their picks. If the user gave no description, ask for one: onboarding fails without it.",
    {
      name: z.string().describe("Brand name"),
      tone: z.string().optional().describe("e.g. 'Bold & Direct'"),
      audience: z.string().optional().describe("Target audience"),
      website: z.string().url().optional(),
      description: z.string().optional().describe("Brand description (required if no website)"),
      brandType: z
        .enum(["personal", "business"])
        .optional()
        .describe(
          "Person or company; affects voice. Default business."
        ),
    },
    async ({ name, tone, audience, website, description, brandType }) => {
      // The server field is `websiteUrl` (src/agent/schemas/brands.ts
      // BrandCreateBody) — `website` is kept as the tool's public param name
      // since renaming it would break existing callers.
      const data = await api.post<{ brand?: { id?: string }; id?: string }>(apiPath`/api/agent/v1/brands`, {
        name,
        tone,
        audience,
        websiteUrl: website,
        description,
        brandType,
      });
      const brandId = data.brand?.id ?? data.id;
      if (brandId && (await isBrandAllowed(brandId))) setActiveBrandId(brandId);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                brandId,
                brand: data,
                nextStep: {
                  action: "set_brand_mediums",
                  ask: "Which social platforms does this brand publish on? Pick one or more from: x, linkedin, instagram, threads, facebook, tiktok, youtube, pinterest, bluesky.",
                  then: "Call `set_brand_mediums` with the user's picks. After that, call `get_onboarding_status` and keep polling (every 15s) until `done` — that surfaces the AI-generated audience review + themes.",
                },
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // ── Onboard brand from website (interactive step 1 — URL path) ───────────
  server.tool(
    "onboard_brand",
    "STEP 1 of website-based brand onboarding. Crawls the site in the background and starts audience analysis and 10 themes. Sets the new brand active and returns nextStep. IMMEDIATELY after, ask the user which social platforms they publish on, then call set_brand_mediums. Do not call get_onboarding_status until mediums are set.",
    {
      websiteUrl: z.string().url().describe("Website to crawl."),
      name: z.string().optional().describe("Brand name; inferred from site if omitted."),
    },
    async ({ websiteUrl, name }) => {
      const data = await api.post<{ brandId?: string }>(apiPath`/api/agent/v1/brands/onboard`, {
        websiteUrl,
        name,
      });
      if (data.brandId && (await isBrandAllowed(data.brandId))) setActiveBrandId(data.brandId);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                ...data,
                nextStep: {
                  action: "set_brand_mediums",
                  ask: "While I crawl the site, which platforms do you publish on? Pick from: x, linkedin, instagram, threads, facebook, tiktok, youtube, pinterest, bluesky.",
                  then: "Call `set_brand_mediums` with the picks. Then call `get_onboarding_status` and poll (every 15s) until status=`done` — that surfaces the generated audience + themes.",
                },
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // ── Set brand mediums (interactive step 2) ───────────────────────────────
  server.tool(
    "set_brand_mediums",
    "Onboarding step 2: save the platforms the brand publishes on. Call right after create_brand or onboard_brand once the user has picked them. Then poll get_onboarding_status about every 15s until done.",
    {
      mediums: z
        .array(
          z.enum([
            "x",
            "linkedin",
            "instagram",
            "threads",
            "facebook",
            "tiktok",
            "youtube",
            "pinterest",
            "bluesky",
          ])
        )
        .min(1),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ mediums, brandId }) => {
      const id = requireBrandId(brandId);
      await api.patch(apiPath`/api/agent/v1/brands/${id}`, {
        brandSettings: { selectedMediums: mediums },
      });
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                brandId: id,
                selectedMediums: mediums,
                nextStep: {
                  action: "get_onboarding_status",
                  then: "Poll every ~15s. When status=`done`, summarize the generated audience/themes to the user. You can also offer to connect social accounts (check_social_accounts → generate_connect_link) or generate the first post.",
                },
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // ── Get brand mediums (read) ──────────────────────────────────────────────
  server.tool(
    "get_brand_mediums",
    "Read which platforms (mediums) a brand posts to. Set with set_brand_mediums. Reddit is not a medium: use reddit_* tools or dashboard_link section 'reddit'.",
    {
      brandId: z.string().optional().describe("Brand ID (defaults to active brand)"),
    },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<Record<string, unknown>>(apiPath`/api/agent/v1/brands/${id}`);
      const brandSettings = data?.brandSettings != null && typeof data.brandSettings === "object"
        ? (data.brandSettings as Record<string, unknown>)
        : null;
      const selectedMediums = Array.isArray(brandSettings?.selectedMediums)
        ? (brandSettings.selectedMediums as unknown[]).filter((m): m is string => typeof m === "string")
        : [];
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ brandId: id, selectedMediums }) }],
      };
    }
  );

  // ── Get brand content language (feature 104) ──────────────────────────────
  server.tool(
    "get_brand_content_language",
    "Get the language the brand's generated content is written in (BCP-47; 'en' if never set), plus 'supported', the codes this account can switch to. Separate from the dashboard interface language.",
    {
      brandId: z.string().optional().describe("Brand ID (defaults to active brand)"),
    },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<{
        language?: string;
        supported?: { code?: string; endonym?: string; english?: string }[];
      }>(apiPath`/api/agent/v1/brands/${id}/content-language`);
      // The server is the authority on the supported set; fall back to this
      // build's vocabulary only when an older server omits it.
      const supported = Array.isArray(data?.supported) && data.supported.length > 0
        ? data.supported
            .filter((l) => typeof l?.code === "string")
            .map((l) => ({ code: l.code, english: l.english, endonym: l.endonym }))
        : SUPPORTED_LANGUAGES.map((l) => ({
            code: l.code,
            english: l.english,
            endonym: l.endonym,
          }));
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ brandId: id, language: data?.language ?? "en", supported }),
          },
        ],
      };
    }
  );

  // ── Set brand content language (feature 104) ───────────────────────────────
  server.tool(
    "set_brand_content_language",
    "Set the language of the brand's generated content, including slugs/URLs of new pages. Applies to new generations only; existing content isn't translated. Does not change the dashboard UI language.",
    {
      brandId: z.string().optional().describe("Brand ID (defaults to active brand)"),
      language: z
        .enum(SUPPORTED_LANGUAGE_CODES)
        .describe(
          "Language for all future generation."
        ),
    },
    async ({ brandId, language }) => {
      const id = requireBrandId(brandId);
      const data = await api.put<{ language?: string; changed?: boolean }>(
        apiPath`/api/agent/v1/brands/${id}/content-language`,
        { language }
      );
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              brandId: id,
              language: data?.language ?? language,
              changed: data?.changed ?? false,
              note: "Applies to new generations only. Nothing already generated was translated.",
            }),
          },
        ],
      };
    }
  );

  // ── Get brand languages (110-multilingual-brand) ──────────────────────────
  server.tool(
    "get_brand_languages",
    "Get all languages the brand publishes in: { defaultLanguage, languages (default first), maxAllowed (plan cap) }. The default sits at the domain root; others under /{code}, e.g. /cs. For only the default, get_brand_content_language also works.",
    {
      brandId: z.string().optional().describe("Brand ID (defaults to active brand)"),
    },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/languages`);
      return { content: [{ type: "text" as const, text: JSON.stringify({ brandId: id, ...(data as object) }) }] };
    }
  );

  // ── Add a brand language (110-multilingual-brand) ─────────────────────────
  server.tool(
    "add_brand_language",
    "Enable another publishing language for the brand. Idempotent. Settings only: creates no blog, keywords or pages (next: seo_generate_keywords with language, landing-page translation tools). Fails at the plan's language cap (Trial/Legacy Growth 1, Starter (PRO) 2, Growth (ENTERPRISE) all supported languages); tell the user to upgrade.",
    {
      brandId: z.string().optional().describe("Brand ID (defaults to active brand)"),
      language: z
        .enum(SUPPORTED_LANGUAGE_CODES),
    },
    async ({ brandId, language }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(apiPath`/api/agent/v1/brands/${id}/languages`, { language });
      return { content: [{ type: "text" as const, text: JSON.stringify({ brandId: id, ...(data as object) }) }] };
    }
  );

  // ── Remove a brand language (110-multilingual-brand) ──────────────────────
  server.tool(
    "remove_brand_language",
    "Disable a publishing language for the brand. The default language cannot be removed; change it first with set_brand_content_language. Published content is kept; the language just stops being a target for new work.",
    {
      brandId: z.string().optional().describe("Brand ID (defaults to active brand)"),
      language: z
        .enum(SUPPORTED_LANGUAGE_CODES)
        .describe("Language to disable."),
    },
    async ({ brandId, language }) => {
      const id = requireBrandId(brandId);
      const data = await api.delete<unknown>(
        apiPath`/api/agent/v1/brands/${id}/languages?language=${language}`
      );
      return { content: [{ type: "text" as const, text: JSON.stringify({ brandId: id, ...(data as object) }) }] };
    }
  );

  // ── Get brand members ─────────────────────────────────────────────────────
  server.tool(
    "get_brand_members",
    "List all active members of a brand with their role and user info (id, name, email).",
    {
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<{ members?: unknown[] }>(apiPath`/api/agent/v1/brands/${id}/members`);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(data) }],
      };
    }
  );

  // ── Onboarding status (interactive step 3 — poll) ────────────────────────
  server.tool(
    "get_onboarding_status",
    "STEP 3 of brand onboarding. Polls background analysis + theme generation. detail='short' returns status only; detail='medium' (default) adds audienceSummary+themeCount; detail='full' returns raw data. Poll every ~15s. When done, surface the audience review + themes to the user.",
    {
      detail: detailParam("medium"),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<Record<string, unknown>>(apiPath`/api/agent/v1/brands/${id}/status`);
      let result: unknown;
      if (detail === "short") {
        result = { status: data?.status };
      } else if (detail === "medium") {
        result = {
          status: data?.status,
          audienceSummary: truncate(data?.audienceReview, 300),
          themeCount: Array.isArray(data?.themes) ? data.themes.length : null,
        };
      } else {
        result = data;
      }
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
      };
    }
  );

  // ── List themes ───────────────────────────────────────────────────────────
  server.tool(
    "list_themes",
    "List the brand's content themes with their IDs.",
    {
      detail: detailParam("short"),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown[]>(apiPath`/api/agent/v1/brands/${id}/themes`);
      const rawThemes = (Array.isArray(data) ? data : []) as Record<string, unknown>[];
      const proj: Projector<Record<string, unknown>> = {
        short: (t) => ({ id: t.id, title: t.title }),
        medium: (t) => slimTheme(t),
      };
      const result = { count: rawThemes.length, detail, themes: projectList(detail, rawThemes, proj) };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
      };
    }
  );

  // ── Edit theme ────────────────────────────────────────────────────────────
  server.tool(
    "edit_theme",
    "Edit a content theme's title or content instructions.",
    {
      themeId: z.string(),
      title: z.string().optional(),
      content: z.string().optional().describe("New content instructions"),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ themeId, title, content, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.patch(apiPath`/api/agent/v1/brands/${id}/themes/${themeId}`, { title, content });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
      };
    }
  );

  // ── Delete theme ──────────────────────────────────────────────────────────
  server.tool(
    "delete_theme",
    "Delete a content theme.",
    {
      themeId: z.string(),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ themeId, brandId }) => {
      const id = requireBrandId(brandId);
      await api.delete(apiPath`/api/agent/v1/brands/${id}/themes/${themeId}`);
      return {
        content: [{ type: "text" as const, text: `Theme ${themeId} deleted.` }],
      };
    }
  );

  // ── Generate themes ───────────────────────────────────────────────────────
  server.tool(
    "generate_themes",
    "AI-generate new content themes. Costs credits. Waits briefly; if still running returns status 'generating': call list_themes a few seconds later.",
    {
      count: z.number().min(1).max(20).optional().default(5),
      instructions: z.string().optional().describe("e.g. 'Focus on startup growth'"),
      input: z.string().optional().describe("Source text or file path to derive themes from."),
      language: languageParam("Output language. Omit for the brand's language."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ count, instructions, input, language, brandId }) => {
      const id = requireBrandId(brandId);

      await api.post(apiPath`/api/agent/v1/brands/${id}/themes/generate`, {
        count,
        instructions,
        input,
        language,
      });

      // Poll brand until theme generation is complete, or the grace window elapses.
      const done = await pollUntilDone(apiPath`/api/agent/v1/brands/${id}`);
      if (done === null) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                status: "generating",
                note: "Theme generation is still running server-side. Call list_themes in a few seconds to retrieve the new themes once ready.",
              }),
            },
          ],
        };
      }

      // Fetch the freshly generated themes
      const themes = await api.get<unknown[]>(apiPath`/api/agent/v1/brands/${id}/themes`);
      const slim = Array.isArray(themes) ? themes.map(slimTheme) : themes;
      return {
        content: [{ type: "text" as const, text: JSON.stringify(slim, null, 2) }],
      };
    }
  );

  // ── Get social media rules ────────────────────────────────────────────────
  server.tool(
    "get_social_media_rules",
    "Read the brand's per-platform social content rules (content, structure, engagement, visuals, secrets, guidelines, content types, things to avoid, core principles). Call BEFORE set_social_media_rules so you change only the intended fields.",
    {
      platform: z
        .enum(["linkedin", "x/twitter", "facebook", "instagram", "threads", "general"])
        .optional()
        .describe("Omit for all platforms."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ platform, brandId }) => {
      const id = requireBrandId(brandId);
      const url = apiPath`/api/agent/v1/brands/${id}/social-media-rules${apiQuery(platform ? new URLSearchParams({ platform }) : undefined)}`;
      const data = await api.get<unknown>(url);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(data) }],
      };
    }
  );

  // ── Set social media rules ────────────────────────────────────────────────
  server.tool(
    "set_social_media_rules",
    "Update a brand's social content rules for ONE platform. Merges by default (only send changes; other fields kept, arrays you send replace the old array). replace=true overwrites the platform's whole ruleset. See current values with get_social_media_rules.",
    {
      platform: z
        .enum(["linkedin", "x/twitter", "facebook", "instagram", "threads", "general"]),
      rules: z
        .object({
          content: z
            .object({
              postLength: z.string().optional(),
              captionLength: z.string().optional(),
              paragraphs: z.string().optional(),
              readingLevel: z.string().optional(),
              emojis: z.string().optional(),
              hashtags: z.string().optional(),
            })
            .passthrough()
            .optional()
            .describe("Length, paragraphs, reading level, emojis, hashtags."),
          structure: z
            .object({
              hook: z.string().optional(),
              ending: z.string().optional(),
              links: z.string().optional(),
              careerAngle: z.string().optional(),
              sentences: z.string().optional(),
              storytelling: z.string().optional(),
              personalization: z.string().optional(),
              formatting: z.string().optional(),
              threads: z.string().optional(),
            })
            .passthrough()
            .optional()
            .describe("Hook, ending/CTA, links, sentences, storytelling, formatting, threads."),
          engagement: z
            .object({
              questions: z.string().optional(),
              reactions: z.string().optional(),
              shareability: z.string().optional(),
              community: z.string().optional(),
              authenticity: z.string().optional(),
              firstComment: z.string().optional(),
              savability: z.string().optional(),
            })
            .passthrough()
            .optional()
            .describe("Comments, shares, saves, authenticity, community."),
          visualStrategy: z
            .object({
              consistency: z.string().optional(),
              firstFrame: z.string().optional(),
              textOnImage: z.string().optional(),
              branding: z.string().optional(),
              quality: z.string().optional(),
            })
            .passthrough()
            .optional()
            .describe("Visual consistency, first frame, image text, branding, quality."),
          secrets: z.array(z.string()).optional().describe("Platform tactics."),
          guidelines: z.array(z.string()).optional().describe("Posting guidelines."),
          contentTypes: z.array(z.string()).optional().describe("Content types that perform well."),
          avoid: z.array(z.string()).optional().describe("Things to avoid."),
          principles: z.array(z.string()).optional().describe("Core principles."),
        })
        .describe("Ruleset (partial when merging)."),
      replace: z
        .boolean()
        .optional()
        .describe("Overwrite instead of merge."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ platform, rules, replace, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = { platform, rules };
      if (replace !== undefined) body.replace = replace;
      const data = await api.patch<unknown>(apiPath`/api/agent/v1/brands/${id}/social-media-rules`, body);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(data) }],
      };
    }
  );

  // ── Business type (schema.org offering) ───────────────────────────────────
  server.tool(
    "get_business_type",
    "Read the brand's business type (what it sells), used for schema.org data on its pages. Returns offering: kind, schemaType, applicationCategory, source (auto = detected, user = set explicitly, never overwritten). offering is null if nothing detected yet.",
    {
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/schema-offering`);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  server.tool(
    "set_business_type",
    "Set what the brand sells, used for schema.org structured data. Saved as user's choice, never overwritten by auto-detection. Pass kind (local_business = customers visit a location; service = delivered by people) and optionally schemaType; unknown schemaType is rejected with the allowed list. Or reset: true alone to drop the choice and re-detect from the site.",
    {
      kind: z.enum(["software", "product", "local_business", "service", "none"]).optional().describe("Required unless reset."),
      schemaType: z.string().optional().describe("schema.org subtype valid for kind, e.g. HairSalon (local_business), LegalService (service), WebApplication (software). Omit for default."),
      applicationCategory: z
        .enum([
          "BusinessApplication",
          "SecurityApplication",
          "DeveloperApplication",
          "DesignApplication",
          "EducationalApplication",
          "FinanceApplication",
          "HealthApplication",
          "MultimediaApplication",
          "CommunicationApplication",
          "UtilitiesApplication",
        ])
        .optional()
        .describe("Software only: the application category."),
      reset: z.boolean().optional().describe("Send alone."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ kind, schemaType, applicationCategory, reset, brandId }) => {
      const id = requireBrandId(brandId);
      let body: Record<string, unknown>;
      if (reset) {
        body = { reset: true };
      } else {
        if (!kind) {
          return { content: [{ type: "text" as const, text: "Pass either kind or reset: true." }] };
        }
        body = { kind };
        if (schemaType !== undefined) body.schemaType = schemaType;
        if (applicationCategory !== undefined) body.applicationCategory = applicationCategory;
      }
      const data = await api.put<unknown>(apiPath`/api/agent/v1/brands/${id}/schema-offering`, body);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );
  // ── Adult (NSFW) flag ─────────────────────────────────────────────────────
  server.tool(
    "get_brand_nsfw",
    `Read whether the brand is flagged adult (NSFW), with detection source: "auto" (from the site) or "user" (set explicitly, never overwritten). Only adult brands can use over18 Reddit communities.`,
    {
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/brands/${id}/nsfw`);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  server.tool(
    "set_brand_nsfw",
    "Set whether the brand is adult (NSFW). The choice is saved and auto-detection never overwrites it. Pass nsfw, or reset: true alone to drop the choice and re-detect from the site.",
    {
      nsfw: z.boolean().optional().describe("Required unless reset is true."),
      reset: z.boolean().optional().describe("Drop saved choice and re-detect. Send without nsfw."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ nsfw, reset, brandId }) => {
      const id = requireBrandId(brandId);
      let body: Record<string, unknown>;
      if (reset) {
        body = { reset: true };
      } else {
        if (nsfw === undefined) {
          return { content: [{ type: "text" as const, text: "Pass either nsfw (true/false) or reset: true." }] };
        }
        body = { nsfw };
      }
      const data = await api.put<unknown>(apiPath`/api/agent/v1/brands/${id}/nsfw`, body);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );
}
