import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { jsonObject } from "../../jsonValue.js";
import { api } from "../../client.js";
import { requireBrandId } from "../../state.js";
import { config } from "../../config.js";
import { derivedJobFields } from "../jobs.js";
import { languageParam } from "../../languages.js";
import { apiPath } from "../../apiPath.js";

/**
 * SEO / GEO flow — side-page generation linked to a cluster/brief, and
 * standalone comparison-page creation (no cluster/brief flow required).
 *
 * See src/tools/seo/index.ts for the full flow doc comment.
 */

export function registerSeoSidePageTools(server: McpServer) {
  // ── 13. Generate a side page linked to an SEO cluster ─────────────────────
  server.tool(
    "seo_generate_side_page",
    "Generate a side page under a landing page (slug = PARENT landing slug), optionally linked to an SEO cluster. Modes:\n- freeform: key + prompt (+ keywords, selectedSections, voiceProfileId, sidePageType).\n- brief: key + brief (+ briefId, roadmapItemId).\n- feature / how-to / use-case page: key + prompt + pageType (+ name, keywords); brief and selectedSections ignored. Media slots (feature.hero, feature.row.{stp_id}.media, guide.hero, guide.step.{stp_id}.media, usecase.hero, usecase.row.{stp_id}.media) take image/video via assign_asset_to_slot.\n- deep (pageType only): depth 'deep' = researched SEO page, ~4-7 min, costs article credits (402 if short). Result has briefId, written, sidePageId, sidePageSlug, wordCount, verification. written:false + cannibalizationGuard = a page on the topic exists. review:true stops at the brief: seo_get_brief, seo_edit_brief, then seo_approve_briefs writes it.\nRaw-HTML parent (from import_landing_page_html): landing output is stored as a single-HTML text page; use pageType (or sidePageType 'custom') for structure. Relay persistedType and downgradeReason to the user.\nAsync, ~2-5 min: returns operationId, sidePageId; poll get_job until completed/failed/partially_failed/cancelled. Comparison briefs run synchronously and return sidePageId.",
    {
      slug: z.string().min(1).describe("Parent landing page slug"),
      key: z.string().min(1).describe("Side page URL slug under the parent."),
      prompt: z
        .string()
        .optional()
        .describe("Freeform/pageType prompt. Omit with brief."),
      brief: jsonObject
        .optional()
        .describe("Brief mode: structured outline."),
      keywords: z
        .array(z.string())
        .optional()
        .describe("Freeform: target keywords."),
      selectedSections: z
        .union([z.array(z.string()), z.record(z.string(), z.boolean())])
        .optional()
        .describe(
          "Freeform only: array of ids or {id:boolean}. Ids: hero, showcase, features, cta, faq, pricing, howItWorks. Omit/empty = all defaults."
        ),
      pageType: z
        .enum(["feature", "how_to", "use_case"])
        .optional()
        .describe(
          "Preferred for these three; implies spotlight (omit sidePageType). feature = ONE feature/service (story rows with screenshots/video, FAQ). how_to = ONE task step by step (1.8-3k words, 4-8 steps, manual route first, then the brand). use_case = ONE audience and their jobs (proof only when real). Edit with set_side_page_section."
        ),
      sidePageType: z
        .enum(["landing", "text", "comparison", "custom", "spotlight"])
        .optional()
        .describe(
          "Default 'landing' (full marketing page). 'text' = {title,htmlContent}. 'comparison' needs a persisted comparison briefId. 'custom' = ordered blocks (see list_block_types, add_block). 'spotlight' = one feature/service (hero, 3-6 step tour, 3-6 benefits, proof, CTA; feature layout); needs key + prompt, honours name/keywords, ignores selectedSections/brief. Prefer pageType for feature/how-to/use-case. A search-targeted how-to is usually better as a blog article (seo_write_article / generate_blog_post)."
        ),
      recipe: z
        .enum(["use_case", "how_to"])
        .optional()
        .describe(
          "Deprecated, use pageType. Only with sidePageType 'custom' (else 400)."
        ),
      name: z
        .string()
        .optional()
        .describe(
          "Display title (nav, breadcrumbs). Used by spotlight; other types derive it."
        ),
      depth: z
        .enum(["standard", "deep"])
        .optional()
        .describe(
          "pageType only. 'standard' (default, ~1 min, side-page price) or 'deep' (research, brief, write, verify). Needs prompt or keyword."
        ),
      keyword: z
        .string()
        .optional()
        .describe("Deep only: target search query. Default: first of keywords, else derived from prompt."),
      review: z
        .boolean()
        .optional()
        .describe("Deep only: true = stop at brief, no charge. Default false."),
      forceCannibalization: z
        .boolean()
        .optional()
        .describe("Deep only. Write even if it duplicates existing content. Only when the user explicitly asks for a duplicate; never decide yourself."),
      voiceProfileId: z.string().optional().describe("Voice profile to write in."),
      autoAssignAssets: z
        .boolean()
        .optional()
        .describe("Fill empty image/video slots from existing brand assets; never overwrites."),
      clusterId: z
        .string()
        .optional()
        .describe("SEO cluster to link. Deep: the brief joins it; omitted = new single-page cluster."),
      briefId: z
        .string()
        .optional()
        .describe("Persisted SeoBrief id; required for comparison generation."),
      roadmapItemId: z.string().optional().describe("Roadmap item this page fulfils."),
      language: languageParam("Output language. Omit for the brand's language."),
    },
    async ({ slug, key, prompt, brief, keywords, selectedSections, sidePageType, pageType, recipe, name, depth, keyword, review, forceCannibalization, voiceProfileId, autoAssignAssets, clusterId, briefId, roadmapItemId, language }) => {
      const body: Record<string, unknown> = { key };
      if (depth !== undefined) body.depth = depth;
      if (keyword !== undefined) body.keyword = keyword;
      if (review !== undefined) body.review = review;
      if (forceCannibalization !== undefined) body.forceCannibalization = forceCannibalization;
      if (prompt !== undefined) body.prompt = prompt;
      if (brief !== undefined) body.brief = brief;
      if (keywords !== undefined) body.keywords = keywords;
      if (selectedSections !== undefined) body.selectedSections = selectedSections;
      if (sidePageType !== undefined) body.sidePageType = sidePageType;
      if (pageType !== undefined) body.pageType = pageType;
      if (recipe !== undefined) body.recipe = recipe;
      if (name !== undefined) body.name = name;
      if (voiceProfileId !== undefined) body.voiceProfileId = voiceProfileId;
      if (autoAssignAssets !== undefined) body.autoAssignAssets = autoAssignAssets;
      if (clusterId !== undefined) body.clusterId = clusterId;
      if (briefId !== undefined) body.briefId = briefId;
      if (roadmapItemId !== undefined) body.roadmapItemId = roadmapItemId;
      if (language) body.language = language;
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/generate`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Create a manual comparison page (no cluster / brief flow required) ─────
  server.tool(
    "create_comparison_page",
    "Create a comparison page ('X vs Y', alternatives, 'best <category>') without the SEO cluster/brief flow. Async: returns { briefId, sidePageId, sidePageSlug, landingPageSlug, webUrl, warnings } if done quickly, else { status:'still_generating', operationId }: poll get_job until completed. Don't call again or write the page yourself while pending. Relay any warnings to the user.",
    {
      mode: z
        .enum(["research", "simple"])
        .describe(
          "research = crawl competitors + live search results, then write (minutes, strongest; prefer when inputs are sparse, it discovers options). simple = no crawl, writes from what you pass (fast; feed facts via seedData)."
        ),
      primaryKeyword: z
        .string()
        .min(1)
        .describe(
          "Target topic, e.g. 'best CRM for startups'"
        ),
      options: z
        .array(
          z.object({
            name: z.string().min(1),
            domain: z.string().optional().describe("Website domain (helps research crawl)"),
            isBrandOwn: z.boolean().optional().describe("True if the user's own brand"),
          })
        )
        .optional()
        .describe("Things compared. Omit to let research mode discover them."),
      pinnedCompetitor: z
        .object({
          name: z.string().min(1),
          domain: z.string().optional(),
        })
        .optional()
        .describe("Competitor to anchor a head-to-head around."),
      preset: z
        .enum(["head_to_head", "alternatives_listicle", "category_roundup"])
        .optional()
        .describe("Page shape. Inferred when omitted."),
      allowGenericRoundup: z
        .boolean()
        .optional()
        .describe("Allow a generic category roundup with no options."),
      seedData: z
        .string()
        .optional()
        .describe("simple mode only: your own notes/facts about the options."),
      briefData: jsonObject
        .optional()
        .describe("Advanced: prebuilt structured brief, used directly."),
      parentLandingPageSlug: z
        .string()
        .optional()
        .describe("Parent LP. Default: brand's primary LP."),
      proposedSlug: z
        .string()
        .optional()
        .describe("URL slug; default from primaryKeyword."),
      voiceProfileId: z.string().optional().describe("Voice profile id"),
      brandId: z.string().optional().describe("Brand ID (defaults to active brand)"),
    },
    async ({ mode, primaryKeyword, options, pinnedCompetitor, preset, allowGenericRoundup, seedData, briefData, parentLandingPageSlug, proposedSlug, voiceProfileId, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = { mode, primaryKeyword };
      if (options !== undefined) body.options = options;
      if (pinnedCompetitor !== undefined) body.pinnedCompetitor = pinnedCompetitor;
      if (preset !== undefined) body.preset = preset;
      if (allowGenericRoundup !== undefined) body.allowGenericRoundup = allowGenericRoundup;
      if (seedData !== undefined) body.seedData = seedData;
      if (briefData !== undefined) body.briefData = briefData;
      if (parentLandingPageSlug !== undefined) body.parentLandingPageSlug = parentLandingPageSlug;
      if (proposedSlug !== undefined) body.proposedSlug = proposedSlug;
      if (voiceProfileId !== undefined) body.voiceProfileId = voiceProfileId;

      const created = await api.post<{ operationId: string; status?: string; webUrl?: string }>(
        apiPath`/api/agent/v1/brands/${id}/comparison-pages`,
        body
      );
      const operationId = created.operationId;
      const webUrl = created.webUrl;

      // Comparison pages (especially research mode) can take minutes, so we
      // only wait up to generateGracePollMs (mirrors generate_post) before handing
      // the agent a "still running, keep polling" instruction instead of holding
      // the MCP request open — the remote gateway kills longer-blocking calls.
      // Terminal-state detection reuses derivedJobFields (the same helper
      // get_job uses against the operations endpoint).
      const maxAttempts = Math.ceil(config.generateGracePollMs / config.pollIntervalMs);
      let op: Record<string, unknown> = {};
      let timedOut = false;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        await new Promise<void>((r) => setTimeout(r, config.pollIntervalMs));
        op = await api.get<Record<string, unknown>>(
          apiPath`/api/agent/v1/brands/${id}/operations/${operationId}`
        );
        const { done, summary } = derivedJobFields(op);
        if (done) {
          if (String(op.state) !== "completed") {
            throw new Error(`Comparison page generation ${summary}`);
          }
          break;
        }
        if (attempt === maxAttempts - 1) timedOut = true;
      }

      if (timedOut) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                status: "still_generating",
                operationId,
                ...(webUrl ? { webUrl } : {}),
                instruction:
                  "Generation is STILL RUNNING — it has NOT failed. Do NOT write or invent the comparison page yourself. Wait ~15s, then call get_job with this operationId (wait:true). Repeat until state is 'completed', then read the page details from the operation's result.",
              }),
            },
          ],
        };
      }

      const result = (op.result && typeof op.result === "object" ? op.result : {}) as Record<string, unknown>;
      const warnings = Array.isArray(result.warnings) ? (result.warnings as string[]) : [];
      const out: Record<string, unknown> = {
        status: "completed",
        briefId: result.briefId,
        sidePageId: result.sidePageId,
        sidePageSlug: result.sidePageSlug,
        landingPageSlug: result.landingPageSlug,
        ...(webUrl ? { webUrl } : {}),
        warnings,
      };
      if (warnings.length > 0) {
        out.note = `Generation completed with ${warnings.length} warning(s) — relay these to the user: ${warnings.join(" | ")}`;
      }
      return {
        content: [{ type: "text" as const, text: JSON.stringify(out) }],
      };
    }
  );
}
