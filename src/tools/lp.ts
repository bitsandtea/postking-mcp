/**
 * Landing pages + side pages tools.
 *
 * All tools wrap /api/agent/v1/landing-pages/* and /api/agent/v1/brands/{id}/landing-pages
 * as mapped in docs/43-agentic/08-update-mcp/00-reqs.md §3.1.
 *
 * Async ops (generate, side-page generate) return { operationId } — use get_job to poll them.
 * vibe-edit is the exception: it lives in a separate session store, not the generic
 * job/operation queue — poll it with get_vibe_edit_status, not get_job.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { api, ApiError, isNetworkError } from "../client.js";
import { requireBrandId, getActiveBrandId } from "../state.js";
import { detailParam, project, projectList, pick, truncate } from "../detail.js";
import { brandDashboardUrl } from "../links.js";
import { languageParam, SUPPORTED_LANGUAGE_CODES } from "../languages.js";
import { redirectNote, redirectToParam, robotsParam, withRedirectTo, warningsNote } from "../redirect-shared.js";
import { toUrlSegment } from "../sidePageSlug.js";
import { jsonValue, jsonObject, buildJsonValue } from "../jsonValue.js";
import { limitBundleImports } from "../bundleImportSlots.js";
import { fetchBundleFiles, BundleFetchError, type BundleManifestFile } from "../bundleImport.js";
import { apiPath, apiQuery } from "../apiPath.js";

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

/**
 * Arbitrary JSON value for section/field writes (set_landing_page_section).
 *
 * `z.any()` renders as an unconstrained `{}` JSON-schema node (no `type`), which
 * some MCP clients / tool-calling layers interpret as "string" and pre-stringify
 * arrays/objects before sending — silently corrupting non-scalar values on the
 * wire (e.g. `tiers: []` arrives as the literal string `"[]"`). Declaring an
 * explicit union gives callers a real `type: array|object|...` to target.
 */
const jsonValueSchema: z.ZodType<unknown> = jsonValue;

/**
 * Defensive unwrap for callers that pass a JSON-looking string anyway (common,
 * since many agent runtimes stringify tool args). If `value` is a string whose
 * trimmed form looks like a JSON array/object and parses cleanly, unwrap it once
 * so the server receives the real array/object instead of a doubly-encoded string.
 * A literal content string that happens to start with `{`/`[` and also parses as
 * valid JSON is vanishingly unlikely for LP section/field values.
 */
function coerceJsonValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

/**
 * The 12 built-in landing-page section-order keys. Mirrors PostKing's
 * `SECTION_ORDER_KEYS` (`types/landing-page-shared.types.ts`) — it had drifted
 * and was missing `videos`, which made any `sectionOrder` sent from here
 * silently push the videos section to the bottom (the server appends canonical
 * keys the caller omitted).
 */
const SECTION_ORDER_KEYS = [
  "hero",
  "showcase",
  "videos",
  "howItWorks",
  "features",
  "categoryExplorer",
  "replacesStack",
  "comparisonMatrix",
  "cta",
  "faq",
  "pricing",
  "roiCalculator",
] as const;

/**
 * A landing page may also carry freeform HTML sections (feature 117), keyed
 * under `content.customHtml` and ordered as `customHtml:<id>`.
 */
const CUSTOM_HTML_KEY_REGEX = /^customHtml:[a-z0-9][a-z0-9-]{0,39}$/;

const sectionOrderKeySchema = z.union([
  z.enum(SECTION_ORDER_KEYS),
  z
    .string()
    .regex(
      CUSTOM_HTML_KEY_REGEX,
      "freeform section keys look like customHtml:<id> (lowercase letters, digits, hyphens)"
    ),
]);

/** Truncate string values to `n` chars; pass non-strings through unchanged. */
function truncateVal(v: unknown, n: number): unknown {
  return typeof v === "string" ? truncate(v, n) : v;
}

// ── Section helpers ──────────────────────────────────────────────────────────

function getSections(row: unknown): Record<string, unknown> | null {
  if (row === null || typeof row !== "object" || Array.isArray(row)) return null;
  const r = row as Record<string, unknown>;
  for (const key of ["sections", "content", "data"] as const) {
    const v = r[key];
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      return v as Record<string, unknown>;
    }
  }
  return null;
}

function sectionKeys(row: unknown): string[] {
  const secs = getSections(row);
  if (secs !== null) return Object.keys(secs);
  if (row !== null && typeof row === "object" && !Array.isArray(row)) {
    return Object.keys(row as object);
  }
  return [];
}

function wordCount(s: unknown): number {
  const str = typeof s === "string" ? s : JSON.stringify(s);
  return str.trim() === "" ? 0 : str.trim().split(/\s+/).length;
}

function sectionWordCounts(row: unknown): Record<string, number> | { total: number } {
  const secs = getSections(row);
  if (secs !== null) {
    const counts: Record<string, number> = {};
    for (const [k, v] of Object.entries(secs)) {
      counts[k] = wordCount(v);
    }
    return counts;
  }
  if (row !== null && typeof row === "object" && !Array.isArray(row)) {
    const r = row as Record<string, unknown>;
    let total = 0;
    for (const v of Object.values(r)) {
      if (typeof v === "string") total += wordCount(v);
    }
    return { total };
  }
  return { total: 0 };
}

// ── Interfaces ───────────────────────────────────────────────────────────────

interface LpListItem {
  id?: string;
  slug?: string;
  name?: string;
  status?: string;
  updatedAt?: string;
  currentVersionId?: string | number;
  publishedVersionId?: string | number;
  webUrl?: string;
  [k: string]: unknown;
}

interface LpDetail {
  id?: string;
  slug?: string;
  name?: string;
  status?: string;
  updatedAt?: string;
  currentVersionId?: string | number;
  publishedVersionId?: string | number;
  webUrl?: string;
  previewUrl?: string;
  data?: unknown;
  content?: unknown;
  sections?: unknown;
  [k: string]: unknown;
}

interface LpDraft {
  id?: string;
  slug?: string;
  name?: string;
  status?: string;
  versionData?: unknown;
  data?: unknown;
  content?: unknown;
  sections?: unknown;
  _meta?: { versionId?: number | string; status?: string; previewUrl?: string; [k: string]: unknown };
  [k: string]: unknown;
}

/** Retry hint for a stale apply, driven by the server's `rerunAvailable` / `rerunOfSessionId`. */
export function staleApplyHint(rerunAvailable: boolean, rerunOfSessionId?: string): string {
  if (rerunAvailable && rerunOfSessionId) {
    return ` The page changed since this edit was made. Call vibe_edit_landing_page with rerunOfSessionId="${rerunOfSessionId}" to run it again for free (no credits).`;
  }
  return " The page changed since this edit was made and a free re-run is not available. Start a new edit with vibe_edit_landing_page.";
}

/**
 * The draft route returns `{ ...versionData, _meta: { versionId, status, previewUrl, ... } }`,
 * so identity fields live in `_meta`, not at the top level. `slug` comes from the tool input.
 */
export function lpDraftHeader(slug: string, row: LpDraft): Record<string, unknown> {
  const meta = row._meta ?? {};
  const name = row.name ?? (row.config as { pageName?: string } | undefined)?.pageName;
  const out: Record<string, unknown> = {
    slug,
    versionId: meta.versionId,
    status: meta.status ?? row.status,
    name,
    previewUrl: meta.previewUrl,
  };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

interface RawHtmlInternalLinkAudit {
  href?: string;
  slug?: string;
  existingSidePage?: boolean;
  [k: string]: unknown;
}

interface RawHtmlBundleReportSummary {
  filesUploaded?: number;
  totalBytes?: number;
  entryPath?: string;
  orphaned?: string[];
  skipped?: { path?: string; reason?: string }[];
  sanitizedSvgs?: string[];
  malwareScan?: "clean" | "skipped";
  sidePagesCreated?: number;
  [k: string]: unknown;
}

interface RawHtmlImportReport {
  externalHosts?: string[];
  relativeAssetPaths?: string[];
  placeholders?: string[];
  internalLinks?: RawHtmlInternalLinkAudit[];
  themeExtracted?: boolean;
  truncated?: boolean;
  extractability?: { verdict?: "ok" | "warn" | "blocked"; reasons?: string[] };
  /** Present only on a bundle-sourced import (import_landing_page_bundle). */
  bundle?: RawHtmlBundleReportSummary;
  [k: string]: unknown;
}

interface RawHtmlImportResult {
  landingPage?: { id?: string; slug?: string; [k: string]: unknown };
  report?: RawHtmlImportReport;
  [k: string]: unknown;
}

interface LpVersionItem {
  id?: string | number;
  name?: string;
  createdAt?: string;
  editorId?: string;
  description?: string;
  previewUrl?: string;
  [k: string]: unknown;
}

interface LpVersionDetail {
  id?: string | number;
  name?: string;
  createdAt?: string;
  description?: string;
  editorId?: string;
  data?: unknown;
  content?: unknown;
  sections?: unknown;
  previewUrl?: string;
  [k: string]: unknown;
}

interface SidePageItem {
  id?: string;
  slug?: string;
  name?: string;
  type?: string;
  isPublished?: boolean;
  publishedAt?: string;
  updatedAt?: string;
  currentVersionId?: number;
  publishedVersionId?: number;
  overrides?: unknown;
  config?: unknown;
  slotMap?: unknown;
  siteMetadata?: unknown;
  previewUrl?: string;
  liveUrl?: string;
  [k: string]: unknown;
}

interface SidePageDetail {
  id?: string;
  slug?: string;
  name?: string;
  type?: string;
  isPublished?: boolean;
  publishedAt?: string;
  updatedAt?: string;
  currentVersionId?: number;
  publishedVersionId?: number;
  overrides?: unknown;
  config?: unknown;
  slotMap?: unknown;
  siteMetadata?: unknown;
  rendered?: string;
  renderLinks?: unknown;
  previewUrl?: string;
  liveUrl?: string;
  [k: string]: unknown;
}

interface SidePageVersionItem {
  id?: string | number;
  name?: string;
  createdAt?: string;
  editorId?: string;
  description?: string;
  source?: string;
  [k: string]: unknown;
}

interface SidePageVersionDetail {
  type?: string;
  overrides?: unknown;
  siteMetadata?: unknown;
  slotMap?: unknown;
  config?: unknown;
  _meta?: {
    versionId?: string | number;
    isCurrent?: boolean;
    isPublished?: boolean;
    createdAt?: string;
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

interface VibeEditChange {
  index?: number;
  path?: string;
  before?: unknown;
  after?: unknown;
  [k: string]: unknown;
}

interface VibeEditProgressDetail {
  at?: string;
  [k: string]: unknown;
}

interface VibeEditStatus {
  status?: string;
  progress?: number | string | VibeEditProgressDetail;
  stale?: boolean;
  baseVersionId?: string | number;
  currentVersionId?: string | number;
  changesCount?: number;
  credits?: unknown;
  changes?: VibeEditChange[];
  editedData?: unknown;
  error?: string;
  createdAt?: string;
  elapsedSeconds?: number;
  stalled?: boolean;
  result?: {
    changes?: VibeEditChange[];
    credits?: unknown;
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

interface ApplyVibeEditResult {
  success?: boolean;
  versionId?: string | number;
  applied?: number;
  skipped?: number;
  previousVersionId?: string | number;
  /** Changes not written because the page no longer holds what the edit was made against. */
  skippedChanges?: { path: string; reason: string }[];
  /** True when this edit was already applied; nothing new was written. */
  alreadyApplied?: boolean;
  [k: string]: unknown;
}

export function registerLpTools(server: McpServer) {
  // ── List landing pages ────────────────────────────────────────────────────
  server.tool(
    "list_landing_pages",
    "List landing pages (id, slug, name, status, languageCode). Check languageCode on multilingual brands (see get_brand_languages). Use view_landing_page for full content.",
    { brandId: brandOpt, detail: detailParam("short") },
    async ({ brandId, detail }) => {
      const id = requireBrandId(brandId);
      const raw = await api.get<Record<string, unknown>>(
        apiPath`/api/agent/v1/brands/${id}/landing-pages`
      );
      const pages: LpListItem[] = Array.isArray(raw["landingPages"])
        ? (raw["landingPages"] as LpListItem[])
        : Array.isArray(raw["pages"])
        ? (raw["pages"] as LpListItem[])
        : Array.isArray(raw)
        ? (raw as unknown as LpListItem[])
        : [];
      const proj = {
        short: (row: LpListItem) => pick(row, ["id", "slug", "name", "status", "languageCode"]),
        medium: (row: LpListItem) =>
          pick(row, ["id", "slug", "name", "status", "languageCode", "distribution", "updatedAt", "currentVersionId", "publishedVersionId", "webUrl"]),
      };
      const text = JSON.stringify({ count: pages.length, detail, landingPages: projectList(detail, pages, proj) });
      return { content: [{ type: "text" as const, text }] };
    }
  );

  // ── Generate landing page (async) ─────────────────────────────────────────
  server.tool(
    "generate_landing_page",
    "Create a new landing page and AI-generate its content (50 credits). Async: returns { slug, operationId, pollUrl }; poll get_job(operationId) until completed, failed, partially_failed or cancelled. For targeted edits to an existing page use vibe_edit_landing_page.",
    {
      topic: z.string().describe("Topic or product of the page."),
      slug: z.string().optional().describe("URL slug. Derived from topic if omitted."),
      instructions: z.string().optional().describe("Generation brief (audience, sections, tone, offers). Defaults to topic."),
      voiceProfileId: z.string().optional().describe("Voice profile for writing style"),
      language: languageParam("Output language, also for slug/URL wording. Omit for the brand's language."),
      brandId: brandOpt,
    },
    async ({ topic, slug, instructions, voiceProfileId, language, brandId }) => {
      const id = requireBrandId(brandId);
      const pageSlug = slug ?? topic.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
      await api.post<Record<string, unknown>>(apiPath`/api/agent/v1/brands/${id}/landing-pages`, { slug: pageSlug, brandId: id, name: topic });
      const genData = await api.post<Record<string, unknown>>(apiPath`/api/agent/v1/landing-pages/${pageSlug}/generate`, {
        instructions: instructions ?? topic,
        voiceProfileId,
        // Left off the body entirely when unset so the brand default applies.
        language,
      });
      return { content: [{ type: "text" as const, text: JSON.stringify({ slug: pageSlug, ...genData }, null, 2) }] };
    }
  );

  // ── Import landing page from raw HTML ─────────────────────────────────────
  server.tool(
    "import_landing_page_html",
    "Import a landing page from pasted HTML or a live URL. Synchronous. Pass exactly one of html or url. Creates a new page (slug auto-generated) unless convertExistingSlug. Returns {landingPage:{id,slug}, report} (external hosts, relative asset paths, placeholders, internal links, truncation, extractability). Client-rendered app shells return {error:'not_extractable', reasons} with nothing saved: tell the user and suggest static/exported HTML or publishing from their site builder. The result is a raw-HTML page: its side pages become text pages inside its header/footer; for structured ones run convert_landing_page_to_sections. e.g. {url:'https://example.com/pricing', name:'Pricing'}.",
    {
      brandId: brandOpt,
      html: z.string().optional().describe("Full page source. This or url."),
      url: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "Live page URL. This or html. Scheme defaults to https."
        ),
      name: z.string().optional().describe("Display name for the new page."),
      convertExistingSlug: z
        .string()
        .optional()
        .describe("Overwrite this existing landing page instead of creating one."),
      createMissingSidePages: z
        .boolean()
        .optional()
        .describe("Create stub side pages for internal links that don't exist."),
    },
    async ({ brandId, html, url, name, convertExistingSlug, createMissingSidePages }) => {
      if (!html && !url) {
        throw new Error("Provide either `html` (paste) or `url` (fetch).");
      }
      const id = brandId ?? getActiveBrandId() ?? undefined;
      const body: Record<string, unknown> = {};
      if (id !== undefined) body.brandId = id;
      if (html !== undefined) body.html = html;
      if (url !== undefined) body.url = url;
      if (name !== undefined) body.name = name;
      if (convertExistingSlug !== undefined) body.convertExistingSlug = convertExistingSlug;
      if (createMissingSidePages !== undefined) body.createMissingSidePages = createMissingSidePages;
      try {
        const data = await api.post<RawHtmlImportResult>(apiPath`/api/agent/v1/landing-pages/import-html`, body);
        const result: Record<string, unknown> = { landingPage: data.landingPage, report: data.report };
        if (id) result.dashboardUrl = brandDashboardUrl(id, "landing_pages");
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        if (err instanceof ApiError && err.status === 422 && err.code === "NOT_EXTRACTABLE") {
          const reasons = Array.isArray(err.details?.reasons) ? (err.details!.reasons as string[]) : [];
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  error: "not_extractable",
                  message:
                    (err.message ||
                      "This page can't be imported: it's a client-rendered app whose content depends on framework scripts that can't be hosted here.") +
                    " Suggest to the user: paste static/exported HTML instead (e.g. a static-site export, or a pre-rendered page's \"View Source\"), or publish directly from their site builder instead of importing.",
                  reasons,
                }),
              },
            ],
          };
        }
        throw err;
      }
    }
  );

  // ── Import landing page from a bundle of hosted files ──────────────────────
  server.tool(
    "import_landing_page_bundle",
    "Import a static-build bundle (entry HTML plus img/css/font/js) as a raw-HTML landing page. Files must already be at fetchable URLs (e.g. uploaded via upload_asset); it does not accept a local folder. For a local folder, tell the user to run the CLI: pking lp import-bundle <folder>.\nInclude the entry HTML in files. Creates a new page unless convertExistingSlug is given (overwrites that page).\nExecutables, scripts for shell/server, archives, .wasm and secrets (.env, .git, id_rsa) fail the whole import. Limits: 500 files, 150MB total, 20MB per image/font/video, 2MB per CSS file.\nReturns the same shape as import_landing_page_html plus report.bundle.",
    {
      brandId: brandOpt,
      files: z
        .array(
          z.object({
            path: z.string().min(1).max(1024).describe("Relative to bundle root, forward slashes, no leading slash, e.g. img/home/a.webp"),
            url: z.string().url().max(4096).describe("Public URL of the file."),
          })
        )
        .min(1)
        .max(500)
        .describe("Every file in the bundle, including the entry HTML."),
      entryPath: z.string().max(1024).optional().describe("Entry HTML path (must match a files path) if several .html files are ambiguous; the error lists candidates."),
      name: z.string().max(300).optional().describe("Name for the new page"),
      convertExistingSlug: z
        .string()
        .max(300)
        .optional()
        .describe("Existing page slug to overwrite instead of creating one"),
      createMissingSidePages: z
        .boolean()
        .optional()
        .describe("Create side pages from the other .html files"),
    },
    limitBundleImports(async ({ brandId: id, files, entryPath, name, convertExistingSlug, createMissingSidePages }, report) => {
      let form: FormData;
      try {
        form = await fetchBundleFiles(files as BundleManifestFile[]);
      } catch (err) {
        if (err instanceof BundleFetchError) {
          if (err.timedOut) report("timedOut");
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  error: "bundle_fetch_failed",
                  offendingPath: err.path || undefined,
                  message: err.message,
                }),
              },
            ],
          };
        }
        throw err;
      }

      if (id !== undefined) form.append("brandId", id);
      if (entryPath !== undefined) form.append("entryPath", entryPath);
      if (name !== undefined) form.append("name", name);
      if (convertExistingSlug !== undefined) form.append("convertExistingSlug", convertExistingSlug);
      if (createMissingSidePages !== undefined) form.append("createMissingSidePages", String(createMissingSidePages));

      try {
        const data = await api.postMultipart<RawHtmlImportResult>(apiPath`/api/agent/v1/landing-pages/import-html-bundle`, form);
        const result: Record<string, unknown> = { landingPage: data.landingPage, report: data.report };
        if (id) result.dashboardUrl = brandDashboardUrl(id, "landing_pages");
        report("succeeded");
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        if (err instanceof ApiError && err.status === 422 && err.code === "NOT_EXTRACTABLE") {
          const reasons = Array.isArray(err.details?.reasons) ? (err.details!.reasons as string[]) : [];
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  error: "not_extractable",
                  message:
                    (err.message ||
                      "This bundle can't be imported: it's a client-rendered app whose content depends on framework scripts that can't be hosted here.") +
                    " Suggest to the user: use a fully static/exported build instead.",
                  reasons,
                }),
              },
            ],
          };
        }
        if (err instanceof ApiError) {
          const details = err.details as
            | { offendingPath?: string; reason?: string; candidates?: string[] }
            | undefined;
          // BUNDLE_REJECTED can arrive with status 400, 413, or 422
          // (BundleRejectedError.status on the server); entry-ambiguity
          // VALIDATION errors carry `details.candidates` at 400; quota
          // errors carry BUNDLE_QUOTA_EXCEEDED. Branch on the error shape,
          // not the HTTP status, so all three still get the friendly message.
          if (
            err.code === "BUNDLE_REJECTED" ||
            Array.isArray(details?.candidates) ||
            err.code === "BUNDLE_QUOTA_EXCEEDED"
          ) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify({
                    error: "bundle_rejected",
                    message: err.message,
                    offendingPath: details?.offendingPath,
                    reason: details?.reason,
                    candidates: details?.candidates,
                  }),
                },
              ],
            };
          }
        }
        throw err;
      }
    })
  );

  // ── View landing page ─────────────────────────────────────────────────────
  server.tool(
    "view_landing_page",
    "Fetch a landing page. detail defaults to full: data, previewUrl (preview link) and webUrl (dashboard editor). medium: summary, sectionKeys, word counts, both URLs. short: id, slug, name, status. Section bodies and HTML only at full. distribution: hosted (PostKing serves it), self_hosted (customer's renderer on the public API) or external (their own site); see set_landing_page_distribution.",
    {
      slug: z.string(),
      detail: detailParam("full"),
    },
    async ({ slug, detail }) => {
      const raw = await api.get<Record<string, unknown>>(apiPath`/api/agent/v1/landing-pages/${slug}`);
      const p = (raw["landingPage"] !== undefined ? raw["landingPage"] : raw) as LpDetail;
      const proj = {
        short: (row: LpDetail) => pick(row, ["id", "slug", "name", "status"]),
        medium: (row: LpDetail) => ({
          ...pick(row, ["id", "slug", "name", "status", "distribution", "updatedAt", "currentVersionId", "publishedVersionId", "webUrl", "previewUrl"]),
          sectionKeys: sectionKeys(row),
          sectionWordCounts: sectionWordCounts(row),
        }),
      };
      const text = JSON.stringify(project(detail, p, proj));
      return { content: [{ type: "text" as const, text }] };
    }
  );

  // ── Edit landing page (manual patch) ─────────────────────────────────────
  server.tool(
    "edit_landing_page",
    "Update landing page metadata only (title, instructions, robots), not content. For content use set_landing_page_section (targeted writes) or vibe_edit_landing_page (AI edits).",
    {
      slug: z.string(),
      title: z.string().optional(),
      instructions: z.string().optional().describe("Editor instructions stored for reference"),
      robots: robotsParam.optional().describe("Meta robots. noindex also drops the page from sitemap and llms.txt."),
    },
    async ({ slug, title, instructions, robots }) => {
      const data = await api.patch<Record<string, unknown>>(apiPath`/api/agent/v1/landing-pages/${slug}`, {
        // Server field is `name` (LP PUT renames via `name`); `title` was never read.
        name: title,
        instructions,
        robots,
      });
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Regenerate landing page ───────────────────────────────────────────────
  server.tool(
    "regenerate_landing_page",
    "Regenerate a whole landing page's content (50 credits); for targeted changes use vibe_edit_landing_page. Generated sections are replaced. Kept from the draft unless the new content sets them: config (analytics, head code), site metadata, navigation, freeform HTML sections, section order/visibility, footer link columns, slot assignments.\nAsync: poll get_job(pollUrl: <returned pollUrl>), not the bare operationId. Stalled runs fail after about 10 min; rerun. 409 if one is already running.",
    {
      slug: z.string().describe("Landing page slug"),
      voiceProfileId: z.string().optional(),
      instructions: z.string().optional().describe("Extra guidance"),
      language: languageParam("Output language. Omit for the brand's language."),
    },
    async ({ slug, voiceProfileId, instructions, language }) => {
      const body: Record<string, unknown> = {};
      if (voiceProfileId) body.voiceProfileId = voiceProfileId;
      if (instructions) body.instructions = instructions;
      if (language) body.language = language;
      const data = await api.post<Record<string, unknown>>(apiPath`/api/agent/v1/landing-pages/${slug}/generate`, body);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Convert raw-HTML landing page to sections ─────────────────────────────
  server.tool(
    "convert_landing_page_to_sections",
    "Convert an imported raw-HTML landing page (import_landing_page_html) to sections, so side pages can be structured JSON. Keeps theme, nav, footer and domain; creates a new DRAFT with regenerated hero/features/cta. 50 credits, refunded if it fails. The raw version stays restorable (restore_lp_version) and the published page is unchanged until publish_landing_page. 409 if the page isn't raw HTML.\nAsync: returns {operationId, pollUrl, textSidePages: [{slug, briefIds}]}. Poll get_job(pollUrl: <that pollUrl>), NOT the bare operationId. When completed, review, then re-run seo_generate_side_page (brief mode, those briefIds) for each text side page (it reads the parent's draft, no publish needed), and publish_landing_page. Side pages appear in public exports and list_content_changes only after the parent is published.",
    {
      slug: z.string().describe("Slug of a raw-HTML landing page."),
      voiceProfileId: z.string().optional(),
      instructions: z.string().optional().describe("Extra guidance for the regeneration."),
      language: languageParam("Language to regenerate in. Omit to keep the page's current language."),
    },
    async ({ slug, voiceProfileId, instructions, language }) => {
      const body: Record<string, unknown> = { regenerate: true };
      if (voiceProfileId) body.voiceProfileId = voiceProfileId;
      if (instructions) body.instructions = instructions;
      if (language) body.language = language;
      const data = await api.post<Record<string, unknown>>(apiPath`/api/agent/v1/landing-pages/${slug}/convert-to-sections`, body);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Vibe edit (AI edit) ───────────────────────────────────────────────────
  server.tool(
    "vibe_edit_landing_page",
    "AI-propose a landing page edit from natural-language instructions (15 credits, refunded if it fails). Nothing changes yet: 1) returns operationId. 2) Poll get_vibe_edit_status(slug, operationId), NOT get_job. 3) Review changes[] (index, path, before/after). 4) apply_vibe_edit with all=true or chosen indices/paths. 5) publish_landing_page to go live. Usually 60-120s, up to 15 min; repeated 'Calling AI service' is normal, keep polling until completed or failed. Uses credits.",
    {
      slug: z.string().describe("Landing page slug"),
      instructions: z
        .string()
        .optional()
        .describe("e.g. 'Make the CTA more urgent'. Required unless rerunOfSessionId."),
      rerunOfSessionId: z
        .string()
        .optional()
        .describe(
          "Free re-run: operationId of an edit apply_vibe_edit rejected as stale (never applied). Repeats original instructions; new instructions ignored."
        ),
      scope: z
        .enum(["full", "section"])
        .optional()
        .describe("'section' requires sectionId."),
      sectionId: z
        .string()
        .optional()
        .describe(
          "Required when scope='section', e.g. hero, features, pricing, cta, faq, howItWorks, showcase, categoryExplorer, replacesStack, comparisonMatrix, roiCalculator."
        ),
      language: languageParam("Output language. Omit for the brand's language."),
    },
    async ({ slug, instructions, rerunOfSessionId, scope, sectionId, language }) => {
      if (scope === "section" && !sectionId) {
        throw new Error("sectionId is required when scope='section'");
      }
      if (!instructions && !rerunOfSessionId) {
        throw new Error("instructions is required (unless rerunOfSessionId is set)");
      }
      const body: Record<string, unknown> = {};
      if (instructions) body.instructions = instructions;
      if (rerunOfSessionId) body.rerunOfSessionId = rerunOfSessionId;
      if (scope) body.scope = scope;
      if (sectionId) body.sectionId = sectionId;
      if (language) body.language = language;
      // One key per invocation, reused by its own transport retry, so a dropped
      // connection never creates (and charges) a second edit session.
      const idempotencyKey = randomUUID();
      const post = () =>
        api.post<Record<string, unknown>>(apiPath`/api/agent/v1/landing-pages/${slug}/ai-edit`, body, {
          headers: { "Idempotency-Key": idempotencyKey },
        });
      let data: Record<string, unknown>;
      try {
        data = await post();
      } catch (err) {
        if (!isNetworkError(err)) throw err;
        data = await post();
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Get vibe edit status ──────────────────────────────────────────────────
  server.tool(
    "get_vibe_edit_status",
    "Poll a vibe edit. Medium detail lists changes with index and path, used to select a subset in apply_vibe_edit (values truncated to 200 chars; full is untruncated). Usually 60-120s, up to 15 min; repeated processing is not stuck. Treat as dead only if status=failed or elapsedSeconds > 900. On failed, tell the user the error. On completed, call apply_vibe_edit; this tool applies nothing.",
    {
      slug: z.string().describe("Landing page slug"),
      operationId: z.string().describe("From vibe_edit_landing_page"),
      detail: detailParam("medium"),
    },
    async ({ slug, operationId, detail }) => {
      const raw = await api.get<Record<string, unknown>>(
        apiPath`/api/agent/v1/landing-pages/${slug}/ai-edit/status/${operationId}`
      );
      const p = raw as VibeEditStatus;
      const proj = {
        short: (row: VibeEditStatus) => pick(row, ["status", "progress", "error", "elapsedSeconds", "stalled"]),
        medium: (row: VibeEditStatus) => ({
          ...pick(row, [
            "status",
            "progress",
            "stale",
            "baseVersionId",
            "currentVersionId",
            "changesCount",
            "error",
            "elapsedSeconds",
            "createdAt",
            "stalled",
          ]),
          credits: row.result?.credits,
          changes: Array.isArray(row.result?.changes)
            ? row.result.changes.map((c, i) => ({
                index: typeof c.index === "number" ? c.index : i,
                path: c.path,
                before: truncateVal(c.before, 200),
                after: truncateVal(c.after, 200),
              }))
            : [],
        }),
      };
      const text = JSON.stringify(project(detail, p, proj));
      return { content: [{ type: "text" as const, text }] };
    }
  );

  // ── Apply vibe edit ───────────────────────────────────────────────────────
  server.tool(
    "apply_vibe_edit",
    "Apply a completed vibe edit to the DRAFT as one new version. Pass exactly one of all=true, indices or paths. Does NOT publish (publish_landing_page). Undo with restore_lp_version and previousVersionId. Retrying an applied edit returns alreadyApplied:true, writes nothing. skippedChanges lists changes left out. If the draft moved on, returns error 'stale_session': if rerunAvailable, call vibe_edit_landing_page with rerunOfSessionId (free), else start a new edit; section-based pages may instead retry with force=true (not raw HTML).",
    {
      slug: z.string().describe("Landing page slug"),
      operationId: z.string().describe("From vibe_edit_landing_page"),
      all: z.boolean().optional().describe("Apply all changes"),
      indices: z.array(z.number().int()).optional().describe("Change index values from get_vibe_edit_status"),
      paths: z.array(z.string()).optional().describe("Change path values from get_vibe_edit_status"),
      force: z
        .boolean()
        .optional()
        .describe("Layer changes onto a moved-on draft (section pages only)"),
      name: z.string().optional().describe("New version name"),
      description: z.string().optional().describe("New version description"),
    },
    async ({ slug, operationId, all, indices, paths, force, name, description }) => {
      const selectorFlags = [
        all === true,
        Array.isArray(indices) && indices.length > 0,
        Array.isArray(paths) && paths.length > 0,
      ];
      const selectors = selectorFlags.filter(Boolean).length;
      if (selectors !== 1) {
        throw new Error(
          "Pass exactly one of: all=true, a non-empty indices array, or a non-empty paths array. Empty arrays don't count as a selector."
        );
      }
      const body: Record<string, unknown> = {};
      if (all !== undefined) body.all = all;
      if (indices !== undefined) body.indices = indices;
      if (paths !== undefined) body.paths = paths;
      if (force !== undefined) body.force = force;
      if (name !== undefined) body.name = name;
      if (description !== undefined) body.description = description;
      try {
        const data = await api.post<ApplyVibeEditResult>(
          apiPath`/api/agent/v1/landing-pages/${slug}/ai-edit/session/${operationId}/apply`,
          body
        );
        return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        if (err instanceof ApiError && err.status === 409 && err.code === "STALE_SESSION") {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  error: "stale_session",
                  message:
                    (err.message || "The draft has moved on since this vibe edit was proposed.") +
                    staleApplyHint(
                      err.details?.rerunAvailable === true,
                      typeof err.details?.rerunOfSessionId === "string" ? err.details.rerunOfSessionId : undefined
                    ),
                  ...(err.details?.raw === true ? { raw: true } : {}),
                  rerunAvailable: err.details?.rerunAvailable === true,
                  ...(typeof err.details?.rerunOfSessionId === "string"
                    ? { rerunOfSessionId: err.details.rerunOfSessionId }
                    : {}),
                  baseVersionId: err.details?.baseVersionId,
                  currentVersionId: err.details?.currentVersionId,
                }),
              },
            ],
          };
        }
        throw err;
      }
    }
  );

  // ── Set landing page section (structured manual edit) ─────────────────────
  server.tool(
    "set_landing_page_section",
    "Set one field on a landing page section (dot-path, e.g. plans.0.ctaUrl), or replace a whole section with replaceSection=true. Each call saves one new draft version; for many related changes use vibe_edit_landing_page. Values not matching the section's shape are rejected with the expected shape, nothing saved. Example: section=hero, field=title.prefix, value='New headline' (hero.title is {prefix, suffix}; a plain string to title is rejected). Writing a list field (e.g. items) REPLACES the whole list; for one item use items.2.answer; add one with the next free index (past that is rejected).\nFooter: section=footer, field=linkScope, value all (default) or related controls auto footer link columns on the LP's side pages (related = only connected pages/articles; main LP unaffected; override per page via set_side_page_section footer fields.linkScope).\nPricing plans[]: cta is the button label, never a URL; link goes in url (or urls.monthly/urls.annual, annualUrl). hidePrice:true hides the price (keep price:0) and shows priceLabel, e.g. 'Custom'. A contactSales plan with price 0 is also hidden.\nNav: section=navigation, field=menuItems, items {id, title, path, newTab, children?, description?(max 80 chars, on child links)}. 3 levels max, max 8 children each; an item with children may omit path; level-3 needs path. e.g. {id:1,title:'Product',newTab:false,children:[{id:11,title:'Features',path:'/features',newTab:false}]}. Optional field=menuStyle: flyout (default) or columns.\nBadges: section=featuredOn, items[] of {type:'badge', html:<directory snippet as given>, placement:'top'(default, hero)|'more'}. Needs an http(s) link, max 4 KB, max 24.\nCustom HTML: section=customHtml, map id->{name?,html}; field=<id>, value={name,html}, or replaceSection=true for the whole map. Rejected if it breaks rules: only blk-* classes; no script/style/iframe/on* handlers; style attr sets only --blk-* properties; img/video src must be https on try.postking.app or cdn.postking.app. Order it on the page with set_lp_section_layout key customHtml:<id>.",
    {
      slug: z.string().describe("Landing page slug"),
      section: z
        .string()
        .describe(
          "Bare section key, e.g. hero, features, pricing, cta, faq. Roots slotMap, config, navigation, siteMetadata also accepted."
        ),
      field: z
        .string()
        .optional()
        .describe("Dot-path within the section. Required unless replaceSection=true."),
      value: jsonValueSchema.describe(
        "New field value (or whole section with replaceSection). Any JSON type, sent as is, not stringified."
      ),
      replaceSection: z.boolean().optional().describe("Replace the whole section with value"),
      name: z.string().optional().describe("New version name"),
      description: z.string().optional().describe("New version description"),
      baseVersionId: z
        .number()
        .int()
        .optional()
        .describe(
          "Optional staleness check: page's currentVersionId (from view_landing_page/view_lp_draft). 409 if it moved on; re-read and re-apply. Omit = last write wins."
        ),
      humanize: z
        .boolean()
        .optional()
        .describe(
          "Run the de-slop cleanup on the content before saving."
        ),
    },
    async ({ slug, section, field, value, replaceSection, name, description, baseVersionId, humanize }) => {
      if (!replaceSection && field === undefined) {
        throw new Error("field is required unless replaceSection=true");
      }
      const resolvedValue = coerceJsonValue(value);
      const body: Record<string, unknown> = replaceSection
        ? { replaceSection: true, section, value: resolvedValue }
        : { section, field, value: resolvedValue, nested: true };
      if (name !== undefined) body.name = name;
      if (description !== undefined) body.description = description;
      if (baseVersionId !== undefined) body.baseVersionId = baseVersionId;
      if (humanize !== undefined) body.humanize = humanize;
      try {
        const data = await api.post<Record<string, unknown>>(apiPath`/api/agent/v1/landing-pages/${slug}/update`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        // A stale baseVersionId comes back as the agent envelope with
        // code STALE_SESSION (reason STALE_VERSION). Other 409s (for example
        // raw-HTML mode) are passed through unchanged.
        if (err instanceof ApiError && err.status === 409 && err.code === "STALE_SESSION") {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  error: "stale_version",
                  message:
                    (err.message || "The landing page has changed since you loaded it.") +
                    " Re-fetch the page (view_landing_page or view_lp_draft) to see the latest currentVersionId and content, then re-apply your edit against it.",
                }),
              },
            ],
          };
        }
        throw err;
      }
    }
  );

  // ── Set landing page section layout (order + visibility) ──────────────────
  server.tool(
    "set_lp_section_layout",
    "Reorder and/or show/hide a landing page's sections. Pass at least one of sectionOrder or sectionVisibility. Changes go to a new DRAFT version, live only after publish_landing_page; restore_lp_version restores layout with content. Each part applies independently: if one fails, the result shows {order, visibility, partialFailure: true}. Errors only if every requested part fails.",
    {
      slug: z.string().describe("Landing page slug."),
      sectionOrder: z
        .array(sectionOrderKeySchema)
        .optional()
        .describe(
          "Full ordered list of section keys, including 'customHtml:<id>' for each id in content.customHtml (omitted ones go to the end)."
        ),
      sectionVisibility: z
        .record(z.string(), z.boolean())
        .optional()
        .describe("Section key to true/false, for toggleable sections only (a subset of the order keys)."),
    },
    async ({ slug, sectionOrder, sectionVisibility }) => {
      if (sectionOrder === undefined && sectionVisibility === undefined) {
        throw new Error("Pass at least one of sectionOrder or sectionVisibility.");
      }

      const requested = (sectionOrder !== undefined ? 1 : 0) + (sectionVisibility !== undefined ? 1 : 0);

      let orderResult: unknown;
      let orderError: string | undefined;
      if (sectionOrder !== undefined) {
        try {
          orderResult = await api.patch<Record<string, unknown>>(
            apiPath`/api/agent/v1/landing-pages/${slug}/section-order`,
            { sectionOrder }
          );
        } catch (err) {
          orderError = err instanceof Error ? err.message : String(err);
          if (requested === 1) throw err;
        }
      }

      let visibilityResult: unknown;
      let visibilityError: string | undefined;
      if (sectionVisibility !== undefined) {
        try {
          visibilityResult = await api.patch<Record<string, unknown>>(
            apiPath`/api/agent/v1/landing-pages/${slug}/section-visibility`,
            { sections: sectionVisibility }
          );
        } catch (err) {
          visibilityError = err instanceof Error ? err.message : String(err);
          if (requested === 1) throw err;
        }
      }

      if (orderError !== undefined && visibilityError !== undefined) {
        throw new Error(`Both section-order and section-visibility updates failed. order: ${orderError}; visibility: ${visibilityError}`);
      }

      const result: Record<string, unknown> = {};
      if (sectionOrder !== undefined) {
        result.order = orderError !== undefined ? { error: orderError } : orderResult;
      }
      if (sectionVisibility !== undefined) {
        result.visibility = visibilityError !== undefined ? { error: visibilityError } : visibilityResult;
      }
      if (orderError !== undefined || visibilityError !== undefined) {
        result.partialFailure = true;
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  // ── Set distribution (hosted vs. self-hosted) ─────────────────────────────
  server.tool(
    "set_landing_page_distribution",
    "Set who serves a landing page, and its public URL settings: siteBaseUrl (origin the URLs are built on), sidePagePattern, trailingSlash. self_hosted = customer's own renderer reads the public API (GET /api/landing-pages/{slug}?host=<host>, /api/blog-posts?slug=<slug>, /api/blog-posts/{articleSlug}?slug=<slug>); optional example: https://github.com/bitsandtea/postking-selfhost. Localhost testing then works without a domain. Production: add_domain (hostingMode 'self_hosted'), verify_domain (TXT only), connect_landing_page_domain. 409 if a connected domain's hostingMode disagrees with the new value: disconnect it first.",
    {
      slug: z.string().describe("Landing page slug"),
      distribution: z
        .enum(["hosted", "self_hosted", "external"])
        .optional()
        .describe("hosted (default, PostKing serves), self_hosted (your renderer), external (your own site serves; PostKing only emits URLs from siteBaseUrl + sidePagePattern; 409 if a domain is connected)."),
      siteBaseUrl: z.string().nullable().optional().describe("https origin (optional path) for public URLs, e.g. https://example.com. Overrides connected-domain base. null clears."),
      sidePagePattern: z.string().nullable().optional().describe("Side-page path; must contain {slug} ({lang} optional), e.g. /p/{slug}/. Default /{slug}. null clears."),
      trailingSlash: z.boolean().optional().describe("true ends side-page URLs with '/', false removes it (default). Rewrites sidePagePattern; if none set, true creates '{pathPrefix}/{slug}/'. Combinable with sidePagePattern."),
    },
    async ({ slug, distribution, siteBaseUrl, sidePagePattern, trailingSlash }) => {
      const body: Record<string, unknown> = {};
      if (distribution !== undefined) body.distribution = distribution;
      if (siteBaseUrl !== undefined) body.siteBaseUrl = siteBaseUrl;
      if (sidePagePattern !== undefined) body.sidePagePattern = sidePagePattern;
      if (trailingSlash !== undefined) body.trailingSlash = trailingSlash;
      if (Object.keys(body).length === 0) {
        return { content: [{ type: "text" as const, text: "No fields to update. Pass at least one of: distribution, siteBaseUrl, sidePagePattern, trailingSlash." }] };
      }
      const data = await api.patch<Record<string, unknown>>(apiPath`/api/agent/v1/landing-pages/${slug}/distribution`, body);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Related-page cards on side pages ──────────────────────────────────────
  server.tool(
    "get_related_pages_settings",
    "Read which pages may appear in the related-page cards at the bottom of a landing page's side pages: exclusions, page counts per source and folder names. New pages are eligible by default.",
    { slug: z.string().describe("Landing page slug") },
    async ({ slug }) => {
      const data = await api.get<Record<string, unknown>>(apiPath`/api/agent/v1/landing-pages/${slug}/related-pages`);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  const relatedSelection = z
    .object({
      sources: z.array(z.enum(["articles", "features", "comparisons", "other"])).optional(),
      folders: z.array(z.string()).optional().describe("e.g. 'subreddits' covers subreddits/saas"),
      pages: z.array(z.string()).optional().describe("Side-page addresses, e.g. 'features/one'"),
    })
    .strict();

  server.tool(
    "set_related_pages_settings",
    "Change which pages may appear in the related-page cards at the bottom of a landing page's side pages; footer and in-text links are unaffected. New pages are eligible by default. Partial update, live immediately: only what you name changes. Example: exclude={folders:['subreddits']} keeps every subreddits/... page out of the cards; include undoes an exclusion (a page stays out while its source or folder is excluded).",
    {
      slug: z.string().describe("Landing page slug"),
      exclude: relatedSelection.optional().describe("Leave these out of the cards"),
      include: relatedSelection.optional().describe("Undo earlier exclusions"),
      reset: z.boolean().optional().describe("true clears every exclusion before exclude is applied"),
    },
    async ({ slug, exclude, include, reset }) => {
      if (!exclude && !include && !reset) throw new Error("Pass exclude, include or reset.");
      const data = await api.put<Record<string, unknown>>(apiPath`/api/agent/v1/landing-pages/${slug}/related-pages`, {
        exclude,
        include,
        reset,
      });
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Connect a domain to a landing page ────────────────────────────────────
  server.tool(
    "connect_landing_page_domain",
    "Attach an already-verified domain to a landing page. Page must be published first (publish_landing_page); requires paid access. Pass domainId or domain. The domain's hostingMode must match the page's distribution ('postking' with 'hosted', 'self_hosted' with 'self_hosted'); a mismatch returns 409 naming which side to change. Fix with set_landing_page_distribution or add a domain with the matching hostingMode, then retry.",
    {
      slug: z.string().describe("Landing page slug"),
      domainId: z.string().optional().describe("From list_domains. Preferred over `domain`."),
      domain: z.string().optional().describe("Fallback hostname, e.g. 'example.com'."),
    },
    async ({ slug, domainId, domain }) => {
      if (!domainId && !domain) {
        throw new Error("Provide domainId (preferred) or domain.");
      }
      try {
        const data = await api.post<Record<string, unknown>>(apiPath`/api/agent/v1/landing-pages/${slug}/domain/connect`, {
          domainId,
          domain,
        });
        return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  error: "distribution_mismatch",
                  message:
                    (err.message || "This domain's hostingMode doesn't match the page's distribution.") +
                    " Call set_landing_page_distribution to switch the page's distribution to match this domain's hostingMode, or add_domain with a hostingMode that matches the page's current distribution, then retry connect_landing_page_domain.",
                }),
              },
            ],
          };
        }
        throw err;
      }
    }
  );

  // ── Publish landing page ──────────────────────────────────────────────────
  server.tool(
    "publish_landing_page",
    "Publish a landing page to its public URL. For self_hosted distribution it only exposes content on the public API; the customer's own renderer serves the URL (setup: set_landing_page_distribution).",
    {
      slug: z.string(),
    },
    async ({ slug }) => {
      const data = await api.post<Record<string, unknown>>(apiPath`/api/agent/v1/landing-pages/${slug}/publish`);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Delete landing page ───────────────────────────────────────────────────
  server.tool(
    "delete_landing_page",
    "Permanently delete a landing page. Irreversible. Redirect only if you pass redirectTo. Output reports the redirect and any host warnings.",
    {
      slug: z.string(),
      confirm: z.literal(true),
      redirectTo: z.string().optional().describe(`Target for the LP's root URL: URL or /path (301), or "gone" (410). Omitted or "none": no redirect (404).`),
    },
    async ({ slug, redirectTo }) => {
      const data = await api.delete(withRedirectTo(apiPath`/api/agent/v1/landing-pages/${slug}`, redirectTo));
      return {
        content: [{ type: "text" as const, text: `Landing page "${slug}" deleted. ${redirectNote(data)}${warningsNote(data)}` }],
      };
    }
  );

  // ── View draft ────────────────────────────────────────────────────────────
  server.tool(
    "view_lp_draft",
    "View the unpublished draft of a landing page. detail='full' (default) includes full versionData plus previewUrl (preview link, works about 7 days); 'medium' adds sectionKeys/sectionWordCounts + previewUrl; 'short' is slug/versionId/status/name/previewUrl only.",
    {
      slug: z.string().describe("Landing page slug"),
      detail: detailParam("full"),
    },
    async ({ slug, detail }) => {
      const raw = await api.get<Record<string, unknown>>(apiPath`/api/agent/v1/landing-pages/${slug}/draft`);
      const p = raw as LpDraft;
      const proj = {
        short: (row: LpDraft) => lpDraftHeader(slug, row),
        medium: (row: LpDraft) => ({
          ...lpDraftHeader(slug, row),
          sectionKeys: sectionKeys(row),
          sectionWordCounts: sectionWordCounts(row),
        }),
      };
      const text = JSON.stringify(project(detail, p, proj));
      return { content: [{ type: "text" as const, text }] };
    }
  );

  // ── List versions ─────────────────────────────────────────────────────────
  server.tool(
    "list_lp_versions",
    "List a landing page's saved versions. Each has a previewUrl (works about 7 days); the top-level previewUrl is the current draft. Use view_lp_version for section content.",
    {
      slug: z.string().describe("Landing page slug"),
      detail: detailParam("short"),
    },
    async ({ slug, detail }) => {
      const raw = await api.get<Record<string, unknown>>(apiPath`/api/agent/v1/landing-pages/${slug}/versions`);
      const versions: LpVersionItem[] = Array.isArray(raw)
        ? (raw as unknown as LpVersionItem[])
        : Array.isArray(raw["versions"])
        ? (raw["versions"] as LpVersionItem[])
        : [];
      const previewUrl = typeof raw["previewUrl"] === "string" ? raw["previewUrl"] : null;
      const proj = {
        short: (row: LpVersionItem) => pick(row, ["id", "name", "createdAt", "previewUrl"]),
        medium: (row: LpVersionItem) => pick(row, ["id", "name", "createdAt", "editorId", "description", "previewUrl"]),
      };
      const text = JSON.stringify({
        count: versions.length,
        detail,
        previewUrl,
        versions: projectList(detail, versions, proj),
      });
      return { content: [{ type: "text" as const, text }] };
    }
  );

  // ── View version ──────────────────────────────────────────────────────────
  server.tool(
    "view_lp_version",
    "View one landing page version. Returns previewUrl (preview link, works about 7 days). detail='full' gives full data; 'medium' gives section keys and word counts.",
    {
      slug: z.string().describe("Landing page slug."),
      versionId: z.number().int().describe("From list_lp_versions."),
      detail: detailParam("full"),
    },
    async ({ slug, versionId, detail }) => {
      const raw = await api.get<Record<string, unknown>>(
        apiPath`/api/agent/v1/landing-pages/${slug}/versions/${versionId}`
      );
      const p = raw as LpVersionDetail;
      const proj = {
        short: (row: LpVersionDetail) => pick(row, ["id", "name", "createdAt"]),
        medium: (row: LpVersionDetail) => ({
          ...pick(row, ["id", "name", "description", "createdAt", "previewUrl"]),
          sectionKeys: sectionKeys(row),
          sectionWordCounts: sectionWordCounts(row),
        }),
      };
      const text = JSON.stringify(project(detail, p, proj));
      return { content: [{ type: "text" as const, text }] };
    }
  );

  // ── Restore version ───────────────────────────────────────────────────────
  server.tool(
    "restore_lp_version",
    "Roll the landing page draft back to a prior version. Published version is not touched.",
    {
      slug: z.string().describe("Landing page slug"),
      versionId: z.number().int().describe("From list_lp_versions"),
    },
    async ({ slug, versionId }) => {
      const data = await api.put<Record<string, unknown>>(
        apiPath`/api/agent/v1/landing-pages/${slug}/versions/${versionId}`,
        { action: "make-current" }
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Delete version ────────────────────────────────────────────────────────
  server.tool(
    "delete_lp_version",
    "Permanently delete an old landing page version. The server rejects deleting the published or only remaining version.",
    {
      slug: z.string().describe("Landing page slug"),
      versionId: z.number().int().describe("From list_lp_versions"),
      confirm: z.literal(true),
    },
    async ({ slug, versionId }) => {
      await api.delete(apiPath`/api/agent/v1/landing-pages/${slug}/versions/${versionId}`);
      return {
        content: [{ type: "text" as const, text: `Version ${versionId} deleted from "${slug}".` }],
      };
    }
  );

  // ─────────────────── Side pages ────────────────────────────────────────────

  // ── List side pages ───────────────────────────────────────────────────────
  server.tool(
    "list_side_pages",
    "List side pages of a landing page. Every row has previewUrl (draft preview) and liveUrl (only with a connected custom domain). medium/full add currentVersionId (draft) and publishedVersionId (live); if they differ there are unpublished edits. Overrides/config content: view_side_page.",
    {
      slug: z.string().describe("Parent landing page slug"),
      detail: detailParam("short"),
    },
    async ({ slug, detail }) => {
      const raw = await api.get<Record<string, unknown>>(
        apiPath`/api/agent/v1/landing-pages/${slug}/side-pages`
      );
      const pages: SidePageItem[] = Array.isArray(raw["sidePages"])
        ? (raw["sidePages"] as SidePageItem[])
        : Array.isArray(raw)
        ? (raw as unknown as SidePageItem[])
        : [];
      const proj = {
        short: (row: SidePageItem) => pick(row, ["id", "slug", "name", "type", "isPublished", "previewUrl", "liveUrl"]),
        medium: (row: SidePageItem) =>
          pick(row, [
            "id",
            "slug",
            "name",
            "type",
            "isPublished",
            "publishedAt",
            "updatedAt",
            "currentVersionId",
            "publishedVersionId",
            "previewUrl",
            "liveUrl",
          ]),
      };
      const text = JSON.stringify({ count: pages.length, detail, sidePages: projectList(detail, pages, proj) });
      return { content: [{ type: "text" as const, text }] };
    }
  );

  // ── Generate side page (async, AI generator) ──────────────────────────────
  server.tool(
    "generate_side_page",
    "AI-generate a side page under a parent landing page (the generator, not a blank row creator). Async: returns operationId and sidePageId; poll get_job until completed (errors: failed, partially_failed, cancelled). Result has previewUrl, plus liveUrl only if a custom domain is connected. Comparison briefs may run synchronously and return sidePageId with no operationId. Modes: (1) freeform: key + prompt (optional keywords, selectedSections, voiceProfileId, sidePageType). (2) brief: key + brief (optional briefId, roadmapItemId). (3) feature / how-to / use-case page: key + prompt + pageType (brief and selectedSections ignored). If the parent LP is raw HTML, landing-type output is stored as a single-HTML text page; structured sections need a section-based parent (convert_landing_page_to_sections first), or use pageType / sidePageType custom. Relay persistedType and downgradeReason to the user if returned. depth=deep (pageType only) costs article credits (402 if short), ~4-7 min; result adds briefId, written, sidePageSlug, wordCount, verification, assignedSlots/unmatchedSlots. written:false + cannibalizationGuard means a page on that topic exists (forceCannibalization:true to write anyway).",
    {
      slug: z.string().min(1).describe("Parent landing page slug"),
      key: z.string().min(1).describe("Side-page URL slug fragment under the parent LP"),
      prompt: z
        .string()
        .optional()
        .describe("Freeform prompt. Omit when passing brief."),
      brief: jsonObject
        .optional()
        .describe("Structured outline; canonical payload when set."),
      keywords: z
        .array(z.string())
        .optional()
        .describe("Freeform: target keywords"),
      selectedSections: z
        .union([z.array(z.string()), z.record(z.string(), z.boolean())])
        .optional()
        .describe(
          `Freeform: limit to these sections, as array ["hero","features"] or map {hero:true,faq:false}. Ids: hero, showcase, features, cta, faq, pricing, howItWorks. Omit or empty = all defaults.`
        ),
      pageType: z
        .enum(["feature", "how_to", "use_case"])
        .optional()
        .describe(
          "Preferred for these pages; implies sidePageType spotlight (omit sidePageType). feature = ONE feature or service. how_to = teach ONE task step by step (1.8-3k words, 4-8 steps, manual route first, then the brand). use_case = ONE audience and their jobs. Edit afterwards with set_side_page_section; media slots take images or videos (assign_asset_to_slot)."
        ),
      sidePageType: z
        .enum(["landing", "text", "comparison", "custom", "spotlight"])
        .optional()
        .describe(
          "Default landing (full sectioned marketing page). text = flat {title, htmlContent}. comparison needs a persisted comparison briefId. custom = ordered blocks[] page (list_block_types, add_block etc.) when fixed sections don't fit. spotlight = focused ONE feature/service page (no testimonial carousel, pricing or showcase); freeform only (key + prompt), ignores selectedSections/brief, edit with set_side_page_section. For feature/how-to/use-case use pageType. A how-to targeting a search query is usually better as a blog article (seo_write_article / generate_blog_post)."
        ),
      recipe: z
        .enum(["use_case", "how_to"])
        .optional()
        .describe(
          "Deprecated, use pageType. Only with sidePageType custom (else 400)."
        ),
      name: z
        .string()
        .optional()
        .describe(
          "Display title (nav, breadcrumbs). Honoured by spotlight only; other types derive it from content."
        ),
      depth: z
        .enum(["standard", "deep"])
        .optional()
        .describe(
          "Only with pageType. standard (default) = one pass, ~1 min, side-page price. deep = researched SEO page (live search, sources, brand truths, duplicate check, verify); needs prompt or keyword."
        ),
      keyword: z
        .string()
        .optional()
        .describe("Deep only: target search query. Default: first of keywords, else derived from prompt."),
      review: z
        .boolean()
        .optional()
        .describe(
          "Deep only. true = stop at the brief (status pending_review, no charge): seo_get_brief, seo_edit_brief, then seo_approve_briefs writes the page. Default false."
        ),
      forceCannibalization: z
        .boolean()
        .optional()
        .describe("Deep only: write even if a blog article or side page on the topic exists. Default false."),
      clusterId: z
        .string()
        .optional()
        .describe("Keyword cluster to link to. Deep mode: omit to create a new one."),
      voiceProfileId: z.string().optional().describe("Voice profile to write in"),
      autoAssignAssets: z
        .boolean()
        .optional()
        .describe("Fill empty image/video slots from the brand asset library after generation."),
      briefId: z
        .string()
        .optional()
        .describe("Saved SEO brief id; required for comparison generation"),
      roadmapItemId: z.string().optional().describe("Roadmap item this page fulfils"),
      language: languageParam("Output language. Omit for the brand's language."),
    },
    async ({ slug, key, prompt, brief, keywords, selectedSections, sidePageType, pageType, recipe, name, depth, keyword, review, forceCannibalization, clusterId, voiceProfileId, autoAssignAssets, briefId, roadmapItemId, language }) => {
      const body: Record<string, unknown> = { key };
      if (depth !== undefined) body.depth = depth;
      if (keyword !== undefined) body.keyword = keyword;
      if (review !== undefined) body.review = review;
      if (forceCannibalization !== undefined) body.forceCannibalization = forceCannibalization;
      if (clusterId !== undefined) body.clusterId = clusterId;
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
      if (briefId !== undefined) body.briefId = briefId;
      if (roadmapItemId !== undefined) body.roadmapItemId = roadmapItemId;
      if (language) body.language = language;
      const data = await api.post<Record<string, unknown>>(
        apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/generate`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Import side page from raw HTML ────────────────────────────────────────
  server.tool(
    "import_side_page_html",
    "Import a side page under a parent LP from a public URL (PostKing fetches it; don't download it) or pasted HTML. Pass exactly one of url or html. Raw-HTML parent: synchronous, returns sidePage {id, slug}, previewUrl, liveUrl. Sectioned parent: text seeds async generation; returns operationId: poll get_job until completed (or failed/partially_failed/cancelled); don't write the content yourself. liveUrl only with a custom domain. 409 = slug exists: choose another sidePageSlug or edit the existing page (edit_side_page / set_side_page_section). 400 = invalid or blocked (private network) URL.",
    {
      slug: z.string().min(1).describe("Parent landing page slug"),
      url: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "Page URL to fetch. Exactly one of url/html."
        ),
      html: z.string().optional().describe("Full HTML. Exactly one of url/html."),
      sidePageSlug: z
        .string()
        .optional()
        .describe(
          "New page URL slug. Required with html; with url, defaults from its path."
        ),
      voiceProfileId: z.string().optional().describe("Voice profile (sectioned parent only)"),
      autoAssignAssets: z
        .boolean()
        .optional()
        .describe("Auto-assign brand assets to image slots (sectioned parent only)"),
    },
    async ({ slug, url, html, sidePageSlug, voiceProfileId, autoAssignAssets }) => {
      if (!url && !html) {
        throw new Error("Provide either `url` (fetch) or `html` (paste).");
      }
      if (url && html) {
        throw new Error("Provide only one of `url` or `html`, not both.");
      }
      if (html && !sidePageSlug) {
        throw new Error("`sidePageSlug` is required when importing from raw `html` — there's no URL to derive it from.");
      }
      const body: Record<string, unknown> = {};
      if (url !== undefined) body.url = url;
      if (html !== undefined) body.html = html;
      if (sidePageSlug !== undefined) body.slug = sidePageSlug;
      if (voiceProfileId !== undefined) body.voiceProfileId = voiceProfileId;
      if (autoAssignAssets !== undefined) body.autoAssignAssets = autoAssignAssets;
      const data = await api.post<Record<string, unknown>>(
        apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/import-html`,
        body
      );
      const out: Record<string, unknown> = { ...data };
      if (data.mode === "generate") {
        out.instruction =
          "Parent is a sectioned page — the imported page's text seeded an async side-page generation. Poll get_job with the returned operationId until state is 'completed' (or 'failed'/'partially_failed'/'cancelled'); the generated side page's sections and previewUrl/liveUrl will be populated once complete. Do NOT fabricate the page's content yourself while this is running.";
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }] };
    }
  );

  // ── View side page ────────────────────────────────────────────────────────
  server.tool(
    "view_side_page",
    "View a side page's DRAFT for editing. Image slots hold asset ids, not URLs. For published render-ready content use export_side_page. detail full (default) includes rendered (merged section JSON, not HTML) and overrides; read it before set_side_page_section. medium: summary plus overrideSectionKeys (section ids for set_side_page_section). short: id/slug/name/type/isPublished. All levels return previewUrl (draft), and liveUrl only with a custom domain. medium/full: currentVersionId (draft) differing from publishedVersionId means unpublished edits.",
    {
      slug: z.string().describe("Parent landing page slug"),
      sideKey: z
        .string()
        .describe(
          "Slug from list_side_pages. Nested keys like features/feature-1 pass as-is."
        ),
      detail: detailParam("full"),
    },
    async ({ slug, sideKey, detail }) => {
      const raw = await api.get<Record<string, unknown>>(
        apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/${toUrlSegment(sideKey)}`
      );
      const p = (raw["sidePage"] !== undefined ? raw["sidePage"] : raw) as SidePageDetail;
      const proj = {
        short: (row: SidePageDetail) => pick(row, ["id", "slug", "name", "type", "isPublished", "previewUrl", "liveUrl"]),
        medium: (row: SidePageDetail) => ({
          ...pick(row, [
            "id",
            "slug",
            "name",
            "type",
            "isPublished",
            "publishedAt",
            "updatedAt",
            "currentVersionId",
            "publishedVersionId",
            "previewUrl",
            "liveUrl",
          ]),
          overrideSectionKeys:
            row.overrides !== null && typeof row.overrides === "object" && !Array.isArray(row.overrides)
              ? Object.keys(row.overrides as object)
              : [],
        }),
      };
      const text = JSON.stringify(project(detail, p, proj));
      return { content: [{ type: "text" as const, text }] };
    }
  );

  // ── Edit side page ────────────────────────────────────────────────────────
  server.tool(
    "edit_side_page",
    `Edit a side page's metadata (any type) and, for type text only, its content (title, htmlContent). For landing/comparison content, or AI rewrite of a text page, use set_side_page_section. SEO metadata (any type) is not written here: use set_side_page_section({sectionId:"siteMetadata", fields:{...}}). Every edit creates a new draft version (undo with list_side_page_versions / restore_side_page_version). On a published page it stays draft until set_side_page_state({published:true}). overrides takes precedence over title/htmlContent. Under a raw-HTML parent the page renders inside the parent's shell. A rename returns slugRewriteOperationId to poll; a rename or unpublish returns redirect.`,
    {
      slug: z.string().describe("Parent landing page slug."),
      sideKey: z
        .string()
        .describe(
          "Key from list_side_pages; nested keys like features/feature-1 as-is."
        ),
      instructions: z.string().optional().describe("Stored as a note for later context. Does NOT trigger an AI edit."),
      name: z
        .string()
        .optional()
        .describe(
          "Display title in footer/nav 'Solutions' links and breadcrumbs."
        ),
      newKey: z
        .string()
        .optional()
        .describe(
          `Rename slug: 1-2 segments of [a-z0-9-], e.g. features/feature-1. 400 if first segment is api, assets, blog, byslug, dev or tools, or second is "draft" or all digits. 409 if in use. Old URL 301s; internal links are rewritten in background.`
        ),
      updateReferences: z
        .boolean()
        .optional()
        .describe(
          "On rename, rewrite internal references. Default true."
        ),
      type: z
        .enum(["landing", "text"])
        .optional()
        .describe("Convert page type. text to landing requires overrides with landing sections (hero, features, cta, faq...)."),
      overrides: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Replaces all page content; validated against the target type (text: {title, htmlContent}; landing: section objects)."),
      title: z
        .string()
        .optional()
        .describe(
          "Text pages only: content title (not name). Omitted htmlContent is preserved. Ignored on landing/comparison."
        ),
      htmlContent: z
        .string()
        .optional()
        .describe(
          "Text pages only: HTML body. Omitted title is preserved. Ignored on landing/comparison."
        ),
      authorId: z
        .string()
        .nullable()
        .optional()
        .describe("From list_blog_authors. null = brand default."),
      hideAuthor: z
        .boolean()
        .optional()
        .describe("true = credit the brand, show no author."),
      redirectTo: redirectToParam(`Old URL handling on rename or unpublish. Omit = auto 301 (rename: old to new; unpublish of a live page: to closest page). "none" = 404, "gone" = 410, or URL//path.`),
      robots: robotsParam.optional().describe("noindex also drops the page from the sitemap and llms.txt."),
    },
    async ({ slug, sideKey, instructions, name, newKey, updateReferences, type, overrides, title, htmlContent, authorId, hideAuthor, redirectTo, robots }) => {
      const body: Record<string, unknown> = {};
      if (redirectTo !== undefined) body.redirectTo = redirectTo;
      if (robots !== undefined) body.robots = robots;
      if (authorId !== undefined) body.authorId = authorId;
      if (hideAuthor !== undefined) body.hideAuthor = hideAuthor;
      if (instructions !== undefined) body.instructions = instructions;
      if (name !== undefined) body.name = name;
      if (newKey !== undefined) {
        body.slug = newKey;
        body.updateReferences = updateReferences !== undefined ? updateReferences : true;
      }
      if (type !== undefined) body.type = type;
      if (overrides !== undefined) body.overrides = overrides;
      if (overrides === undefined && (title !== undefined || htmlContent !== undefined)) {
        // The underlying PATCH replaces `overrides` WHOLESALE (it does not
        // deep-merge) and text pages require both `title` and `htmlContent`
        // together (SidePageContentTextSchema) — so a caller passing only
        // one field needs the other fetched first, or the write 400s / wipes
        // the unset field.
        let currentTitle: string | undefined;
        let currentHtmlContent: string | undefined;
        if (title === undefined || htmlContent === undefined) {
          const current = await api.get<Record<string, unknown>>(
            apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/${toUrlSegment(sideKey)}`
          );
          const currentOverrides = (current["overrides"] ?? {}) as Record<string, unknown>;
          currentTitle = typeof currentOverrides["title"] === "string" ? (currentOverrides["title"] as string) : undefined;
          currentHtmlContent =
            typeof currentOverrides["htmlContent"] === "string" ? (currentOverrides["htmlContent"] as string) : undefined;
        }
        body.overrides = {
          title: title !== undefined ? title : currentTitle,
          htmlContent: htmlContent !== undefined ? htmlContent : currentHtmlContent,
        };
      }
      const data = await api.patch<Record<string, unknown>>(
        apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/${toUrlSegment(sideKey)}`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Delete side page ──────────────────────────────────────────────────────
  server.tool(
    "delete_side_page",
    "Delete a side page. A live page's URL auto-301s by default; see redirectTo. Output reports the resulting redirect.",
    {
      slug: z.string().describe("Parent landing page slug."),
      sideKey: z
        .string()
        .describe(
          `Slug from list_side_pages; nested keys like "features/feature-1" as-is.`
        ),
      confirm: z.literal(true),
      redirectTo: redirectToParam(`Old URL handling. Omit: 301 to the landing page root (only if it was live). "none": 404. "gone": 410. Or a URL or /path to 301 to.`),
    },
    async ({ slug, sideKey, redirectTo }) => {
      const data = await api.delete(
        withRedirectTo(apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/${toUrlSegment(sideKey)}`, redirectTo)
      );
      return {
        content: [
          { type: "text" as const, text: `Side page "${sideKey}" deleted from "${slug}". ${redirectNote(data)}${warningsNote(data)}` },
        ],
      };
    }
  );

  // ── Edit side page section ────────────────────────────────────────────────
  server.tool(
    "set_side_page_section",
    "Update one section of a side page with structured typed fields. Wrong shape = 400. Read the current shape with view_side_page(detail:'full') first and send the same shape back with edits. Pass ONE of: fields (partial object, merged onto section), field (dot-path) + value, or instructions alone (AI rewrite, 10 credits). Every edit creates a new draft version (list_side_page_versions / restore_side_page_version); on a published page it stays draft until set_side_page_state({published:true}).\nLanding sections are typed objects, e.g. hero {title:{prefix,suffix},description,testimonials[]}; comparison sections (matrix, verdict, scorecard, decisionTree, priceCalculator, competitorClaims, ...) use their own shape. Pricing plans[]: cta is the button label, never a URL; link goes in url (or urls.monthly/urls.annual, annualUrl). hidePrice:true (keep price:0) hides price and shows priceLabel, e.g. 'Custom'.\nSpotlight pages with a layout (feature|guide|usecase) are ONE layout document: send it whole or fields merged onto it; unknown keys 400. All: layout, kicker, h1, sub, ctaPrimary, ctaPrimaryHref?, ctaSecondary?, ctaSecondaryHref?, heroMedia?({slotKey}), faqTitle?, faqItems?, relatedTitle?, ctaFootTitle, ctaFootBody. feature adds: trustLine?, problem{title,body}, rows[2-6]({id,kicker,title,body,bullets?,media?}), extrasTitle?, extras?, factsTitle?, facts?, proof?. guide adds: timeLabel?, difficulty?, labels?, productCard{title,body,cta}, summaryTitle?, summary[2-5], explainer{title,paragraphs}, needsTitle?, needs?, steps[3-10]({id,title,body,list?,table?,callout?,media?}), mistakesTitle?, mistakes?. usecase adds: problem{title,body}, beforeLabel?, jobs[2-4]({id,title,rows,...}), proof?, includedTitle?, included?. Copy every id and media slotKey verbatim (slotKey embeds the id); omit id and media on new items.\nFlat spotlight (no layout): ONE document; any sectionId (e.g. hero, steps, benefits) edits the whole of it. Strict keys: kicker, h1, sub, ctaPrimary, ctaSecondary?, ctaPrimaryHref?, ctaSecondaryHref?, heroImg?, mechKicker, mechTitle, steps[3-6]({id,title,body,img?}), benKicker, benTitle, benefits[3-6]({title,body}), statValue, statLabel, quote, quoteAuthor, quoteRole, ctaFootTitle, ctaFootBody. Images are {slotKey:'spotlight.hero'} or {slotKey:'spotlight.step.{stepId}.img'}, never URLs. Keep each surviving step's id and img unchanged, even when reordering; omit both on new steps.\nAttach image/video assets with assign_asset_to_slot.\ntype 'text' pages: one {title,htmlContent} document; any sectionId (e.g. content) edits it: fields:{title,htmlContent}, field 'title'|'htmlContent' + value, or instructions. edit_side_page also writes these directly.\nsectionId 'footer' (every page type): fields {linkScope?:'all'|'related', mode?:'inherit'|'replace'|'extend', sections?:[{title,source?:'auto'|'custom',autoType?:'side_pages'|'comparison_pages'|'blogs'|'tools',links:[{title,href}]}]}. related = auto columns list only pages/articles connected to this page; omit linkScope to inherit the landing default. replace swaps parent link columns, extend appends; sections without mode = replace; no sections keeps parent. Brand/legal/socials always inherited (on landing-type pages they can be overridden). null removes a key; {linkScope:null,mode:null,sections:null} resets. instructions alone rejected.\nsectionId 'siteMetadata' (every page type): SEO title, description, keywords, favicon, canonicalUrl, schemaTypes[], openGraph.{title,description,siteName,image}, twitter.{title,description,card,image}. fields (shallow merge) or field e.g. 'openGraph.description' + value. instructions alone rejected.",
    {
      slug: z.string().describe("Parent landing page slug"),
      sideKey: z
        .string()
        .describe(
          "Side page slug from list_side_pages; pass nested 'features/x' as-is."
        ),
      sectionId: z
        .string()
        .describe(
          "Section id from view_side_page (hero, features, matrix...), or 'footer' / 'siteMetadata'."
        ),
      fields: z
        .record(z.string(), jsonValueSchema)
        .optional()
        .describe(
          "Partial section object, shallow-merged."
        ),
      field: z
        .string()
        .optional()
        .describe("Dot-path, e.g. 'title.prefix'. Requires value."),
      value: buildJsonValue()
        .optional()
        .describe("New value for field."),
      instructions: z
        .string()
        .optional()
        .describe(
          "Alone: AI rewrites the section. With fields/field: saved as a note only."
        ),
      language: languageParam("Output language. Omit for the brand's language. Used only with instructions alone."),
      humanize: z
        .boolean()
        .optional()
        .describe(
          "Anti-slop cleanup of supplied fields/value before saving; ignored for instructions alone."
        ),
    },
    async ({ slug, sideKey, sectionId, fields, field, value, instructions, language, humanize }) => {
      const body: Record<string, unknown> = { sectionId };
      if (fields !== undefined) body.fields = coerceJsonValue(fields);
      if (field !== undefined) body.field = field;
      if (value !== undefined) body.value = coerceJsonValue(value);
      if (instructions !== undefined) body.instructions = instructions;
      if (language) body.language = language;
      if (humanize !== undefined) body.humanize = humanize;
      const data = await api.patch<Record<string, unknown>>(
        apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/${toUrlSegment(sideKey)}/section`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Set side page state ───────────────────────────────────────────────────
  server.tool(
    "set_side_page_state",
    "Publish or unpublish a side page. Publishing makes the CURRENT DRAFT live (this is how edit_side_page / set_side_page_section edits go live) and removes any auto redirect. Unpublishing hides it but keeps the last published version, so re-publishing without edits restores it. Unpublishing a live page auto-creates a 301 unless redirectTo says otherwise. Returns publishedVersionId (unchanged on unpublish) and redirect.",
    {
      slug: z.string().describe("Parent landing page slug."),
      sideKey: z
        .string()
        .describe(
          "Side page slug from list_side_pages. Pass nested ones as-is, e.g. features/feature-1."
        ),
      published: z.boolean(),
      redirectTo: redirectToParam(`Only when unpublishing. Omit: 301 to the landing page root (only if it was live). "none": plain 404. "gone": 410. Or a URL or /path for a 301 there.`),
    },
    async ({ slug, sideKey, published, redirectTo }) => {
      const data = await api.post<Record<string, unknown>>(
        apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/${toUrlSegment(sideKey)}/state`,
        { published, redirectTo }
      );
      const note = published ? "" : `\n${redirectNote(data)}${warningsNote(data)}`;
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) + note }] };
    }
  );

  // ── Set side page footer label ────────────────────────────────────────────
  server.tool(
    "set_side_page_footer_label",
    "Set or clear the footer link label of side pages; it replaces the page name in auto-generated footer columns (including related). Use when the title is too long. Pass sideKey + label, or pages[] for bulk (no duplicates). Longer than 60 chars is rejected. Takes effect immediately, no publish. Footer overrides from set_side_page_section are untouched. Returns pages and notFound (unmatched keys).",
    {
      slug: z.string().describe("Parent landing page slug"),
      sideKey: z
        .string()
        .optional()
        .describe(
          "Side page slug from list_side_pages, nested as-is (features/feature-1). Use with label."
        ),
      label: z
        .string()
        .max(60)
        .nullable()
        .optional()
        .describe(`null or "" clears it (page name is used).`),
      pages: z
        .array(
          z.object({
            sideKey: z.string().describe("From list_side_pages."),
            label: z.string().max(60).nullable().describe(`null or "" clears it.`),
          })
        )
        .min(1)
        .max(200)
        .optional()
        .describe("Use instead of sideKey/label."),
    },
    async ({ slug, sideKey, label, pages }) => {
      const body = pages
        ? { pages: pages.map((p) => ({ slug: p.sideKey, label: p.label })) }
        : { sidePageSlug: sideKey, label };
      const data = await api.post<Record<string, unknown>>(
        apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/footer-labels`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── List side page versions ───────────────────────────────────────────────
  server.tool(
    "list_side_page_versions",
    "List saved versions of a side page. Returns currentVersionId (draft) and publishedVersionId (live). Section content: view_side_page_version.",
    {
      slug: z.string().describe("Parent landing page slug"),
      sideKey: z
        .string()
        .describe(
          `Side page slug from list_side_pages. Pass nested keys as-is, e.g. "features/feature-1".`
        ),
      detail: detailParam("short"),
    },
    async ({ slug, sideKey, detail }) => {
      const raw = await api.get<Record<string, unknown>>(
        apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/${toUrlSegment(sideKey)}/versions`
      );
      const versions: SidePageVersionItem[] = Array.isArray(raw["versions"])
        ? (raw["versions"] as SidePageVersionItem[])
        : Array.isArray(raw)
        ? (raw as unknown as SidePageVersionItem[])
        : [];
      const sidePageId = raw["sidePageId"];
      const currentVersionId = raw["currentVersionId"];
      const publishedVersionId = raw["publishedVersionId"];
      const proj = {
        short: (row: SidePageVersionItem) => pick(row, ["id", "name", "createdAt", "source"]),
        medium: (row: SidePageVersionItem) =>
          pick(row, ["id", "name", "createdAt", "source", "editorId", "description"]),
      };
      const text = JSON.stringify({
        count: versions.length,
        detail,
        sidePageId,
        currentVersionId,
        publishedVersionId,
        versions: projectList(detail, versions, proj),
      });
      return { content: [{ type: "text" as const, text }] };
    }
  );

  // ── View side page version ────────────────────────────────────────────────
  server.tool(
    "view_side_page_version",
    "View a side-page version snapshot. detail: full (default) = type, overrides, siteMetadata, slotMap, config, _meta (versionId, isCurrent, isPublished, createdAt); medium = type, _meta, overrideSectionKeys; short = _meta only.",
    {
      slug: z.string().describe("Parent landing page slug"),
      sideKey: z
        .string()
        .describe(
          "Side page slug from list_side_pages; pass nested ones as-is, e.g. features/feature-1"
        ),
      versionId: z.number().int().describe("From list_side_page_versions"),
      detail: detailParam("full"),
    },
    async ({ slug, sideKey, versionId, detail }) => {
      const raw = await api.get<Record<string, unknown>>(
        apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/${toUrlSegment(sideKey)}/versions/${versionId}`
      );
      const p = raw as SidePageVersionDetail;
      const proj = {
        short: (row: SidePageVersionDetail) => ({ _meta: row._meta }),
        medium: (row: SidePageVersionDetail) => ({
          type: row.type,
          _meta: row._meta,
          overrideSectionKeys:
            row.overrides !== null && typeof row.overrides === "object" && !Array.isArray(row.overrides)
              ? Object.keys(row.overrides as object)
              : [],
        }),
      };
      const text = JSON.stringify(project(detail, p, proj));
      return { content: [{ type: "text" as const, text }] };
    }
  );

  // ── Restore side page version ─────────────────────────────────────────────
  server.tool(
    "restore_side_page_version",
    "Restore a side page's draft to a prior version by creating a new version copied from it (history is kept). Draft only: the live page is unchanged until set_side_page_state({ published: true }).",
    {
      slug: z.string().describe("Parent landing page slug"),
      sideKey: z
        .string()
        .describe(
          `Slug from list_side_pages; nested keys like "features/feature-1" passed as-is.`
        ),
      versionId: z.number().int().describe("From list_side_page_versions"),
    },
    async ({ slug, sideKey, versionId }) => {
      const data = await api.put<Record<string, unknown>>(
        apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/${toUrlSegment(sideKey)}/versions/${versionId}`,
        { action: "restore" }
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Delete side page version ──────────────────────────────────────────────
  server.tool(
    "delete_side_page_version",
    "Permanently delete a side-page version. Deleting the current draft is allowed; the draft moves to the newest remaining version. The server rejects deleting the published (live) version or the only remaining one.",
    {
      slug: z.string().describe("Parent landing page slug"),
      sideKey: z
        .string()
        .describe(
          `Side page slug from list_side_pages. Nested keys as-is, e.g. "features/feature-1".`
        ),
      versionId: z.number().int().describe("From list_side_page_versions."),
      confirm: z.literal(true),
    },
    async ({ slug, sideKey, versionId }) => {
      await api.delete(apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/${toUrlSegment(sideKey)}/versions/${versionId}`);
      return {
        content: [
          { type: "text" as const, text: `Version ${versionId} deleted from side page "${sideKey}" on "${slug}".` },
        ],
      };
    }
  );

  // ─────────────────── Asset slots ────────────────────────────────────────────

  // ── List asset slots ──────────────────────────────────────────────────────
  server.tool(
    "list_asset_slots",
    "List image/video slots and their current assets for a landing page or side page. Call before assign_asset_to_slot to get valid slotKeys. Spotlight pages (layout feature|guide|usecase) have dynamic slots, each taking image or video: feature.hero, feature.row.{stp_id}.media, guide.hero, guide.step.{stp_id}.media, usecase.hero, usecase.row.{stp_id}.media.",
    {
      slug: z.string().describe("Landing page slug"),
      sidePageSlug: z.string().optional().describe("Inspect this side page's slots instead of the main page's"),
      pageKey: z.string().optional().describe("Page within the LP, default 'main'; ignored if sidePageSlug set"),
    },
    async ({ slug, sidePageSlug, pageKey }) => {
      const qs = new URLSearchParams();
      if (sidePageSlug !== undefined) qs.set("sidePageSlug", sidePageSlug);
      if (pageKey !== undefined) qs.set("pageKey", pageKey);
      const suffix = apiQuery(qs);
      const data = await api.get<Record<string, unknown>>(
        apiPath`/api/agent/v1/landing-pages/${slug}/assets/slots${suffix}`
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Assign asset to slot ──────────────────────────────────────────────────
  server.tool(
    "assign_asset_to_slot",
    "Assign, replace, or clear the asset in a landing-page or side-page slot. Array slots take assetIds, single slots assetId. Asset must be in the library (list_assets, upload_asset, import_asset_from_url) and match the slot's media type. Spotlight slots (feature.hero, feature.row.{stp_id}.media, guide.hero, guide.step.{stp_id}.media, usecase.hero, usecase.row.{stp_id}.media; copy stp_id from the page's rows/steps) accept image or video (click-to-play). Applies immediately; main landing page changes create a new draft version.",
    {
      slug: z.string().describe("Landing page slug"),
      slotKey: z.string().describe("From list_asset_slots, e.g. hero.backgroundVideo."),
      assetId: z.string().nullable().optional().describe("Single slot. null clears."),
      assetIds: z.array(z.string()).nullable().optional().describe("Array slot. [] or null clears."),
      sidePageSlug: z.string().optional().describe("Target a side page instead of the main page."),
      pageKey: z.string().optional().describe("Default 'main'; ignored with sidePageSlug."),
      clear: z.boolean().optional().describe("true empties the slot."),
    },
    async ({ slug, slotKey, assetId, assetIds, sidePageSlug, pageKey, clear }) => {
      const body: Record<string, unknown> = { slotKey };
      if (assetId !== undefined) body.assetId = assetId;
      if (assetIds !== undefined) body.assetIds = assetIds;
      if (sidePageSlug !== undefined) body.sidePageSlug = sidePageSlug;
      if (pageKey !== undefined) body.pageKey = pageKey;
      if (clear !== undefined) body.clear = clear;
      const data = await api.post<Record<string, unknown>>(
        apiPath`/api/agent/v1/landing-pages/${slug}/assets/assign`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ─────────────────── Translations (110-multilingual-brand) ─────────────────

  // ── Read a page's translation group ───────────────────────────────────────
  server.tool(
    "get_landing_page_translations",
    "Get a landing page's translation group. variants lists the OTHER language versions (empty if none). pathPrefix is null for the brand's default language (domain root), else /{languageCode}. Use before create_landing_page_translation to check whether the target language already exists.",
    {
      slug: z.string().describe("Landing page slug"),
    },
    async ({ slug }) => {
      const data = await api.get<unknown>(apiPath`/api/agent/v1/landing-pages/${slug}/translations`);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Create a new language variant ─────────────────────────────────────────
  server.tool(
    "create_landing_page_translation",
    "Create a DRAFT language variant of a landing page, in the source's translation group, under /{languageCode}, and translate the source page into it (20 credits, refunded if it fails). Async: returns operationId; poll get_job. Ignore pullFromSourceUrl in the response. 400 if slug is itself a translation (use the group's source page). 409 if that language already exists (check get_landing_page_translations).",
    {
      slug: z.string().describe("Source page slug."),
      language: z
        .enum(SUPPORTED_LANGUAGE_CODES)
        .describe(
          "Must differ from the source page's language."
        ),
    },
    async ({ slug, language }) => {
      const data = await api.post<unknown>(apiPath`/api/agent/v1/landing-pages/${slug}/translations`, { language });
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );
  // ── Translate a landing page's side pages into a variant ──────────────────
  server.tool(
    "create_side_page_translation",
    "Translate a landing page's side pages (pricing, comparison, ...). The landing page needs a variant in the target language first (create_landing_page_translation). Same slug, under the variant (e.g. /cs/pricing). Pass exactly one of sidePageSlugs or all. Creates drafts unless publish: true. Existing translations are skipped unless overwrite: true (new draft version, deletes nothing). 25 credits per translated page (skipped/failed free). Returns operationId; poll with get_job. Status: get_side_page_translations.",
    {
      slug: z.string().describe("SOURCE landing page slug"),
      language: z
        .enum(SUPPORTED_LANGUAGE_CODES)
        .describe("Target language (BCP-47)."),
      sidePageSlugs: z.array(z.string()).optional().describe("Excludes all."),
      all: z.boolean().optional().describe("Excludes sidePageSlugs."),
      overwrite: z.boolean().optional().describe("Re-translate existing translations as new draft version."),
      publish: z.boolean().optional().describe("Publish pages whose source is published. Default false."),
    },
    async ({ slug, ...body }) => {
      const data = await api.post<unknown>(apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/translations`, body);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Side-page translation status ──────────────────────────────────────────
  server.tool(
    "get_side_page_translations",
    "Side-page translation status of a landing page in one language: variantSlug plus per-page sourcePublished/translated/translatedPublished. variantSlug null means no variant in that language yet: run create_landing_page_translation first.",
    {
      slug: z.string().describe("SOURCE landing page slug"),
      language: z
        .enum(SUPPORTED_LANGUAGE_CODES),
    },
    async ({ slug, language }) => {
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/translations?language=${language}`
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );
}
