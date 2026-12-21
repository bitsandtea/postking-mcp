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
import { languageParam, SUPPORTED_LANGUAGE_CODES, LANGUAGE_CODE_LIST_TEXT } from "../languages.js";
import { redirectNote, redirectToParam, robotsParam, withRedirectTo, warningsNote } from "../redirect-shared.js";
import { toUrlSegment } from "../sidePageSlug.js";
import { jsonValue, jsonObject, buildJsonValue } from "../jsonValue.js";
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
    "Lists landing pages. Default detail='short' (id/slug/name/status/languageCode) — languageCode matters on a brand publishing in more than one language (see get_brand_languages), since pages in different languages are otherwise indistinguishable. Use view_landing_page for full content.",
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
    [
      "Create and AI-generate a new landing page for the brand.",
      "Step 1: Creates the LP record with the given slug.",
      "Step 2: Kicks off async AI content generation immediately.",
      "Returns { slug, operationId, pollUrl } — poll with get_job(operationId) until state is 'completed' (or 'failed'/'partially_failed'/'cancelled' on error).",
      "For targeted edits to an existing page, prefer vibe_edit_landing_page.",
    ].join(" "),
    {
      topic: z.string().describe("Topic or product this landing page should be about"),
      slug: z.string().optional().describe("URL slug (auto-derived from topic if omitted)"),
      instructions: z.string().optional().describe("Detailed generation brief (audience, sections, tone, offers). Defaults to `topic` when omitted."),
      voiceProfileId: z.string().optional().describe("Voice profile ID for writing style"),
      language: languageParam("Also drives the slug/URL wording for the generated page."),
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
    [
      "Bring-your-own-HTML: import an existing landing page from pasted HTML or a live URL. Synchronous — no polling needed.",
      "Pass exactly one of `html` (paste the full page source) or `url` (fetch and import from a live page).",
      "By default creates a brand-new landing page (optionally with `name`; the slug is always auto-generated). Pass `convertExistingSlug` instead to overwrite an existing landing page's content with the imported HTML.",
      "Set `createMissingSidePages` to true to auto-create stub side pages for internal links discovered in the HTML that don't already exist.",
      "Returns { landingPage: {id, slug}, report } where report audits the import: externalHosts (third-party domains referenced), relativeAssetPaths (local asset paths that may need re-hosting), placeholders (unresolved template tokens found), internalLinks (each { href, slug, existingSidePage }), themeExtracted (whether a theme was inferred from the HTML), truncated (whether the source HTML was cut down to fit limits), and extractability ({ verdict: 'ok'|'warn', reasons } — 'warn' means framework hydration scripts won't load post-import but static content still renders).",
      "If the source is a client-rendered app shell whose content depends entirely on framework scripts that can't be hosted here (e.g. a bare Next.js/React app shell), the import is refused before anything is persisted — this tool returns a non-throwing result { error: 'not_extractable', message, reasons } instead. Relay the reasons to the user and suggest pasting a static/exported HTML instead, or publishing directly from their site builder.",
      "The resulting parent is a raw-HTML page: side pages created under it become `text` pages rendered inside the imported header/footer shell. To get structured side pages instead, run convert_landing_page_to_sections. Set `config.baseUrl` to the real public domain (canonical/OG/sitemap URLs derive from it).",
      "Example: import_landing_page_html({ url: 'https://example.com/pricing', name: 'Pricing' }).",
    ].join(" "),
    {
      brandId: brandOpt,
      html: z.string().optional().describe("Full HTML source to import (paste mode). Provide this or `url`, not both."),
      url: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "Live page URL to fetch and import (URL mode). Provide this or `html`, not both. Scheme-less domains (e.g. \"example.com\") are accepted and default to https."
        ),
      name: z.string().optional().describe("Display name for the new landing page"),
      convertExistingSlug: z
        .string()
        .optional()
        .describe("Slug of an EXISTING landing page to overwrite with the imported HTML, instead of creating a new one"),
      createMissingSidePages: z
        .boolean()
        .optional()
        .describe("Auto-create stub side pages for internal links found in the HTML that don't already exist"),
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
    [
      "Import a multi-file static-build bundle (entry HTML + its img/css/font/js assets) as a raw-HTML landing page, resolving every relative asset path instead of leaving them broken.",
      "IMPORTANT: this tool does NOT accept a local folder — MCP tool arguments can't carry a directory's worth of file bytes. For a local folder on disk, tell the user to run the postking CLI's `pking lp import-bundle <folder>` command instead; that command walks the folder directly and uploads it in one request.",
      "This tool is for files that are already hosted somewhere reachable (e.g. brand Assets you already uploaded via upload_asset, or any public URL). Pass `files` as a manifest of `{path, url}` pairs — `path` is the file's path relative to the bundle root (forward-slash, no leading slash, e.g. \"img/home-v2/a.webp\"), `url` is where to fetch its bytes from. The server fetches every URL itself, then forwards the assembled bundle to the same import endpoint the CLI uses.",
      "Include the entry HTML file's own path/url in `files` too (e.g. {path:\"index.html\", url:...}). Pass `entryPath` if the bundle has more than one .html file and it's ambiguous which is the entry — the error result lists candidates when needed.",
      "Refused file types (executables, shell/server scripts, archives, .wasm, secrets like .env/.git/id_rsa) fail the whole import and name the offending path. Caps: 500 files, 150MB total, 20MB per image/font/video, 2MB per CSS file.",
      "By default creates a brand-new landing page (optionally with `name`); pass `convertExistingSlug` to overwrite an existing landing page's content with the imported bundle instead. Set `createMissingSidePages` to true to auto-create side pages from other .html files found in the bundle.",
      "Returns the same shape as import_landing_page_html, plus report.bundle: { filesUploaded, totalBytes, entryPath, orphaned (uploaded but never referenced), skipped, sanitizedSvgs, malwareScan, sidePagesCreated }.",
    ].join(" "),
    {
      brandId: brandOpt,
      files: z
        .array(
          z.object({
            path: z.string().min(1).describe("Path relative to the bundle root, forward-slash, no leading slash (e.g. \"img/home-v2/a.webp\")."),
            url: z.string().url().describe("Publicly fetchable URL to download this file's bytes from."),
          })
        )
        .min(1)
        .max(500)
        .describe("Manifest of every file in the bundle, including the entry HTML itself."),
      entryPath: z.string().optional().describe("Explicit entry HTML path (must match one of `files`' paths) when the bundle has multiple .html files and detection would be ambiguous."),
      name: z.string().optional().describe("Display name for the new landing page"),
      convertExistingSlug: z
        .string()
        .optional()
        .describe("Slug of an EXISTING landing page to overwrite with the imported bundle, instead of creating a new one"),
      createMissingSidePages: z
        .boolean()
        .optional()
        .describe("Auto-create side pages from other .html files found in the bundle besides the entry"),
    },
    async ({ brandId, files, entryPath, name, convertExistingSlug, createMissingSidePages }) => {
      const id = brandId ?? getActiveBrandId() ?? undefined;

      let form: FormData;
      try {
        form = await fetchBundleFiles(files as BundleManifestFile[]);
      } catch (err) {
        if (err instanceof BundleFetchError) {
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
    }
  );

  // ── View landing page ─────────────────────────────────────────────────────
  server.tool(
    "view_landing_page",
    [
      "Fetch a landing page by slug. detail='full' (default) returns full data JSONB plus previewUrl (public GUI preview link) and webUrl (dashboard editor link); 'medium' returns summary + sectionKeys/sectionWordCounts + previewUrl + webUrl; 'short' returns id/slug/name/status. Section bodies and rendered HTML appear only at full.",
      "Includes `distribution`: 'hosted' (default, PostKing/universal-lp serves it) 'self_hosted' (the customer runs their own renderer against the public API) or 'external' (their own site serves it) — see set_landing_page_distribution.",
    ].join(" "),
    {
      slug: z.string().describe("Landing page slug"),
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
    [
      "Update METADATA ONLY — title, instructions and/or `robots` (index/follow; noindex also drops the LP root from the sitemap and llms.txt) — of a landing page. Does NOT touch page content.",
      "For content changes, use set_landing_page_section (targeted field/section writes) or vibe_edit_landing_page (AI-powered edits).",
    ].join(" "),
    {
      slug: z.string().describe("Landing page slug"),
      title: z.string().optional().describe("New title"),
      instructions: z.string().optional().describe("Editor instructions stored for reference"),
      robots: robotsParam.optional(),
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
    [
      "Re-generate a landing page's entire content using AI (whole-page only; for targeted changes use vibe_edit_landing_page).",
      "Kept from the current draft unless the new content sets them: config (analytics ids, custom head code, ...), site metadata, navigation, freeform HTML sections, section order/visibility, footer link columns and slot assignments (including other pages' slot maps). Generated sections are replaced.",
      "Returns { operationId, pollUrl } — poll with get_job(pollUrl: <the returned pollUrl>), NOT the bare operationId. A run that stops updating is reported as failed after about 10 minutes; start it again. A second call while one is still running returns 409.",
      "For targeted edits to an existing page, prefer vibe_edit_landing_page.",
    ].join(" "),
    {
      slug: z.string().describe("Landing page slug"),
      voiceProfileId: z.string().optional().describe("Voice profile ID"),
      instructions: z.string().optional().describe("Extra guidance for the AI"),
      language: languageParam("Regenerates the page in this language; omit to keep the page on the brand's configured content language."),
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
    [
      "Converts an imported raw-HTML landing page (import_landing_page_html) to section-based so side pages can be structured JSON.",
      "Keeps theme/nav/footer/domain; creates a new DRAFT version and regenerates hero/features/cta sections. The prior raw version stays restorable (restore_lp_version flips it back). The published version is NOT changed until you publish_landing_page.",
      "Returns { operationId, pollUrl } — poll with get_job(pollUrl: <the returned pollUrl>), NOT the bare operationId, until completed, review, then publish_landing_page.",
      "Also returns textSidePages ({slug, briefIds}): once the conversion job completes, re-run seo_generate_side_page (brief mode, existing briefIds) for each text side page — side-page generation reads the parent's DRAFT, so no publish is needed first. Publish the parent (publish_landing_page) for the side pages to appear in public exports / list_content_changes.",
      "Errors with 409 if the page is not raw HTML.",
    ].join(" "),
    {
      slug: z.string().describe("Landing page slug (must be a raw-HTML page)"),
      voiceProfileId: z.string().optional().describe("Voice profile ID"),
      instructions: z.string().optional().describe("Extra guidance for the regeneration"),
      language: languageParam("Regenerates the page in this language; omit to keep the page's current language."),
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
    [
      "Use AI to propose an edit to a landing page based on natural-language instructions. This is step 1 of a propose → review → apply flow — it does NOT change anything by itself:",
      "1) Call this tool. Returns { operationId } — nothing is applied yet.",
      "2) Poll get_vibe_edit_status(slug, operationId) — NOT get_job — until status is 'completed'. Vibe-edit sessions live in a separate store from the generic job/operation queue, so get_job will not find them.",
      "3) Review the `changes` array returned by get_vibe_edit_status: field-level before/after entries, each with an `index` and a `path`.",
      "4) Call apply_vibe_edit with all=true (accept everything) or a subset via indices/paths.",
      "5) Call publish_landing_page to make the applied changes live.",
      "scope='full' edits the whole page; scope='section' restricts the edit to one section — sectionId is REQUIRED when scope='section'. Example section keys: hero, features, pricing, cta, faq, howItWorks, showcase, categoryExplorer, replacesStack, comparisonMatrix, roiCalculator.",
      "Vibe edits typically complete in 60-120 seconds but can take up to 15 minutes. The 'Calling AI service' step covers most of the runtime — seeing it repeatedly does NOT mean the operation is stuck. Keep polling get_vibe_edit_status for up to 15 minutes before treating the operation as failed; the status response includes elapsedSeconds and a progress heartbeat, and the server itself reports status 'failed' (with stalled: true) if the worker actually dies.",
    ].join(" "),
    {
      slug: z.string().describe("Landing page slug"),
      instructions: z
        .string()
        .optional()
        .describe("Natural-language edit instructions, e.g. 'Make the CTA more urgent'. Required unless rerunOfSessionId is set (a re-run always repeats the original instructions)."),
      rerunOfSessionId: z
        .string()
        .optional()
        .describe(
          "FREE re-run: the operationId of a completed edit that apply_vibe_edit rejected as stale (details.rerunOfSessionId) and was never applied. No credits are charged; the ORIGINAL instructions are repeated and any `instructions` you pass here are ignored."
        ),
      scope: z
        .enum(["full", "section"])
        .optional()
        .describe("'full' edits the whole page; 'section' restricts the edit to one section (sectionId required)"),
      sectionId: z
        .string()
        .optional()
        .describe(
          "REQUIRED when scope='section'. E.g. hero, features, pricing, cta, faq, howItWorks, showcase, categoryExplorer, replacesStack, comparisonMatrix, roiCalculator."
        ),
      language: languageParam("Regenerates the edited content in this language; omit to keep the page on the brand's configured content language."),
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
    [
      "Poll vibe (AI) edit session status. detail='medium' (default) is the REVIEW view: { status, progress, stale, baseVersionId, currentVersionId, changesCount, credits, changes, error, elapsedSeconds, createdAt, stalled }",
      "where each `changes` entry is { index, path, before, after } (before/after truncated to 200 chars) — use these `index`/`path` values to select a subset in apply_vibe_edit.",
      "'short' returns just { status, progress, error, elapsedSeconds, stalled }. 'full' returns the raw payload including the untruncated editedData.",
      "`error` is populated when status is 'failed' and carries the failure reason — surface it to the user instead of just reporting 'failed'.",
      "Vibe edits typically complete in 60-120 seconds but can take up to 15 minutes — do NOT treat repeated 'processing'/'Calling AI service' progress as stuck. `createdAt` is when the operation started, `elapsedSeconds` is seconds since then, and `progress.at` is a heartbeat timestamp refreshed every ≤30s by a healthy worker. Only treat the edit as dead when status is 'failed' (server-detected, including `stalled: true` when the worker died) OR elapsedSeconds exceeds 900 — keep polling otherwise.",
      "When status is 'completed', call apply_vibe_edit next (this tool never applies anything).",
    ].join(" "),
    {
      slug: z.string().describe("Landing page slug"),
      operationId: z.string().describe("Operation ID from vibe_edit_landing_page"),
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
    [
      "Applies a completed vibe edit (from vibe_edit_landing_page) to the DRAFT as ONE new version.",
      "Pass exactly one of: all=true (accept every change), indices (subset by their `index` from get_vibe_edit_status), or paths (subset by their `path`).",
      "This does NOT publish — call publish_landing_page next to go live. Can be undone via restore_lp_version using the returned previousVersionId.",
      "If the edit was already applied (for example a retry after a lost response) the call succeeds with alreadyApplied:true and writes nothing. skippedChanges lists changes that were left out because the page no longer holds what the edit was made against.",
      "If the draft has moved on since the edit was proposed (stale session), this returns a structured { error: 'stale_session', rerunAvailable, rerunOfSessionId?, ... } payload instead of applying. When rerunAvailable is true, call vibe_edit_landing_page with rerunOfSessionId (from the payload) to run it again for free; otherwise start a new edit. For section-model pages you can instead retry this call with force=true to layer the selected changes onto the current draft (raw-HTML pages cannot use force).",
    ].join(" "),
    {
      slug: z.string().describe("Landing page slug"),
      operationId: z.string().describe("Operation ID from vibe_edit_landing_page"),
      all: z.boolean().optional().describe("Apply every proposed change"),
      indices: z.array(z.number().int()).optional().describe("Subset of change `index` values to apply"),
      paths: z.array(z.string()).optional().describe("Subset of change `path` values to apply"),
      force: z
        .boolean()
        .optional()
        .describe("Apply even if the draft has moved on since the edit was proposed (stale session)"),
      name: z.string().optional().describe("Name for the new version"),
      description: z.string().optional().describe("Description for the new version"),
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
    [
      "Set one field on a landing page section (dot-paths in `field` supported, e.g. 'plans.0.ctaUrl'), or replace a whole section with replaceSection=true.",
      "Pass the bare content-section key (e.g. 'hero', 'features', 'pricing') — the server maps it into the page's content tree. Top-level roots like slotMap, config, navigation, siteMetadata are also accepted as-is.",
      "Each call creates a new draft version — for many related changes across a page, prefer vibe_edit_landing_page instead.",
      "Example: section='hero', field='title.prefix', value='New headline' (hero.title is an object {prefix, suffix}; writing a plain string to 'title' is rejected). A value that does not match the section's shape is rejected with the expected shape and nothing is saved.",
      "Writing to a list field (e.g. field='items') REPLACES the whole list; to change one item use an index path like 'items.2.answer' (an index past the end of the list is rejected; use the next free index to add one).",
      "Every call saves one new draft version.",
      "Footer link scope (section='footer', field='linkScope', value='all'|'related'): the LP-wide default for how the automatic footer columns (source:'auto', autoType side_pages/comparison_pages/blogs) are filled on its SIDE PAGES. 'all' (default) = same lists everywhere; 'related' = each side page's footer lists only the side pages and articles connected to it (same keyword cluster + internal-link graph, max 6 each; falls back to the full lists when a page has no connections yet). The main landing page footer is unaffected. Override per page with set_side_page_section({sectionId:'footer', fields:{linkScope:...}}).",
      "Pass `baseVersionId` (the page's `currentVersionId`, from view_landing_page/view_lp_draft) to opt into a staleness check: if the live version has moved on since you read it, the server rejects with a 409 instead of silently layering your change onto whatever is live now. Omit it to keep the default last-write-wins behavior. On a 409, re-fetch the page to see what changed and re-apply your edit against the new draft.",
      "Pricing plans (section='pricing', plans[]): `cta` is the button LABEL (e.g. 'Start Free Trial'), never a URL; the link goes in `url` (or `urls.monthly`/`urls.annual`, `annualUrl`). Optional `hidePrice` (boolean, default false) hides the price numeral, period and billing note for that plan (keep price: 0); `priceLabel` (e.g. 'Custom') is shown instead when hidePrice is true. A contactSales plan with price 0 and no hidePrice is also treated as hidden.",
      "Navigation menu (section='navigation', field='menuItems', value=[...]): items are { id, title, path, newTab }. A dropdown is an item with `children` (max 8): [{ id, title, path, newTab, description? (max 80 chars) }]. A parent with children may omit `path` (it then only opens the dropdown). Level-2 links may themselves have `children` (max 8 level-3 links, same fields, path required) and may omit `path` when they do; level 3 has no children (3 levels max). Example item: { id: 1, title: 'Product', newTab: false, children: [{ id: 11, title: 'Features', path: '/features', newTab: false }, { id: 12, title: 'Guides', newTab: false, children: [{ id: 121, title: 'Setup', path: '/setup', newTab: false }] }] }. Invalid menus are rejected and nothing is saved. Optional: write section='navigation', field='menuStyle', value='flyout' (default; level-3 links open beside their item) or 'columns' (grouped columns).",
      "Directory badges (section='featuredOn', items[]): an item { type: 'badge', html: '<the directory badge snippet>', placement: 'top'|'more' } shows a directory's dofollow badge in the hero 'Featured on' strip ('top', default) or the 'Also featured on' row at the end of the home page ('more'). Paste the snippet as given; it is sanitized server-side (only a/img/span/div/br, http(s) links) and rejected if it has no http(s) link or is over 4 KB. Max 24 badges. To add one without replacing the list, write field='items.<next index>'.",
      "Freeform HTML sections live at section='customHtml' as a map of id -> { name?, html }. Set one with field='<id>' and value={ name, html }, or replace the whole map with replaceSection=true. The html is sanitized server-side and REJECTED (not stripped) if it breaks the rules: only blk-* classes, no script/style/iframe/on* handlers, style may set only --blk-* custom properties, and every <img>/<video> src must be an https:// URL on try.postking.app or cdn.postking.app. Place each one in the page order with set_lp_section_layout using the key 'customHtml:<id>'.",
    ].join(" "),
    {
      slug: z.string().describe("Landing page slug"),
      section: z
        .string()
        .describe(
          "Bare section key. For content sections use e.g. hero, features, pricing, cta, faq — the server maps these into the page's content tree. Top-level roots like slotMap, config, navigation, siteMetadata are also accepted."
        ),
      field: z
        .string()
        .optional()
        .describe("Dot-path field within the section to set, e.g. 'title' or 'plans.0.ctaUrl'. Required unless replaceSection=true."),
      value: jsonValueSchema.describe(
        "New value for the field (or the whole section when replaceSection=true). May be any JSON type — string, number, boolean, null, array, or object — sent verbatim, not stringified."
      ),
      replaceSection: z.boolean().optional().describe("Replace the entire section with `value` instead of setting one field"),
      name: z.string().optional().describe("Name for the new version"),
      description: z.string().optional().describe("Description for the new version"),
      baseVersionId: z
        .number()
        .int()
        .optional()
        .describe(
          "Optimistic-concurrency opt-in. Pass the page's `currentVersionId` (from view_landing_page/view_lp_draft) to have the server reject with a 409 if the live version moved on since you read it, instead of silently layering this change onto whatever is live now. Omit to keep the default last-write-wins behavior."
        ),
      humanize: z
        .boolean()
        .optional()
        .describe(
          "Run the anti-slop humanization pass (dash normalization, banned-phrase replacement, and the de-slop critic) over the supplied content before saving."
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
    [
      "Reorder and/or toggle visibility of a landing page's sections. Pass at least one of sectionOrder/sectionVisibility.",
      "Layout is versioned like content: the change lands in the DRAFT (a new version) and goes live only when the page is published (publish_landing_page); restore_lp_version restores the layout along with the content.",
      `Valid section-order keys (all 12 built-ins): ${SECTION_ORDER_KEYS.join(", ")}.`,
      "A page's freeform HTML sections are ordered too: pass 'customHtml:<id>' for each id in content.customHtml. Omitting one appends it at the end.",
      "sectionVisibility keys are the toggleable subset of the above.",
      "When both are given, order is attempted first, then visibility — each is applied independently, so one can succeed while the other fails.",
      "The result always reports both outcomes: { order: <result>|{error}, visibility: <result>|{error}, partialFailure: true } if only one part failed.",
      "This tool only throws if every requested part fails (or if a single requested part fails).",
    ].join(" "),
    {
      slug: z.string().describe("Landing page slug"),
      sectionOrder: z
        .array(sectionOrderKeySchema)
        .optional()
        .describe(
          "Full ordered list of section keys — the 12 built-ins plus any 'customHtml:<id>' freeform sections"
        ),
      sectionVisibility: z
        .record(z.boolean())
        .optional()
        .describe("Map of section key → visible (true/false) for the toggleable sections"),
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
    [
      "Set whether a landing page is served by PostKing ('hosted', the default) or by the customer's OWN infrastructure ('self_hosted').",
      "Self-hosted means the customer runs their own renderer against the public landing-pages API (GET /api/landing-pages/{slug}?host=<host>, GET /api/blog-posts?slug=<slug>, GET /api/blog-posts/{articleSlug}?slug=<slug>) instead of PostKing/universal-lp serving the page. A minimal, MIT-licensed example is https://github.com/bitsandtea/postking-selfhost — optional, not required; any custom build against those endpoints works the same.",
      "Once set to self_hosted, localhost testing against this page works immediately, no domain needed. For a production host, add a Domain with hostingMode: 'self_hosted' (add_domain), verify it (verify_domain — TXT ownership only), then connect_landing_page_domain.",
      "Also sets the page's public URL settings: siteBaseUrl (https origin the URLs are built on) and sidePagePattern (e.g. '/p/{slug}/') and a trailingSlash toggle. distribution 'external' means your own site serves the content: no domain is connected (switching to external while one is connected 409s).",
      "Mode-match rule: if a Domain is ALREADY connected to this page and its hostingMode disagrees with the new distribution value, this 409s asking you to disconnect that domain first — the two settings can never disagree.",
    ].join(" "),
    {
      slug: z.string().describe("Landing page slug"),
      distribution: z
        .enum(["hosted", "self_hosted", "external"])
        .optional()
        .describe("'hosted' (default, PostKing/universal-lp serves it), 'self_hosted' (you run your own renderer against the public API) or 'external' (your own site serves it; PostKing only emits URLs from siteBaseUrl + sidePagePattern, no domain may be connected)."),
      siteBaseUrl: z.string().nullable().optional().describe("https origin (optional path) the page's public URLs are built on, e.g. https://example.com. Overrides the connected-domain base. null clears."),
      sidePagePattern: z.string().nullable().optional().describe("Side-page path pattern; must contain {slug} ({lang} optional), e.g. '/p/{slug}/'. Default '/{slug}'. null clears."),
      trailingSlash: z.boolean().optional().describe("Convenience toggle: true makes side-page URLs end with '/', false removes it (default off, slashless). Rewrites the stored sidePagePattern; with none set, true materializes '{pathPrefix}/{slug}/'. Can be combined with sidePagePattern."),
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

  // ── Connect a domain to a landing page ────────────────────────────────────
  server.tool(
    "connect_landing_page_domain",
    [
      "Attach an already-verified Domain to a landing page. The page must be published first (publish_landing_page); requires paid access.",
      "Pass domainId (from list_domains), or domain (hostname string) as a fallback.",
      "Mode-match rule: the Domain's hostingMode must match the page's distribution — 'postking' hostingMode only ever pairs with 'hosted' distribution, and 'self_hosted' only with 'self_hosted'. A mismatch returns a 409 whose message names which side to change; call set_landing_page_distribution or add a Domain with the matching hostingMode, then retry.",
    ].join(" "),
    {
      slug: z.string().describe("Landing page slug"),
      domainId: z.string().optional().describe("Verified Domain ID (from list_domains). Preferred over `domain`."),
      domain: z.string().optional().describe("Domain hostname to connect, e.g. 'example.com' — fallback, looked up by name under this brand. Prefer `domainId`."),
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
    [
      "Publish a landing page, making it publicly accessible at its URL.",
      "For a page whose distribution is 'self_hosted' (set_landing_page_distribution), this makes the page's content available at the public API — the customer's own renderer, not PostKing/universal-lp, serves the actual public URL. See set_landing_page_distribution for the self-hosted setup (optional example: https://github.com/bitsandtea/postking-selfhost).",
    ].join(" "),
    {
      slug: z.string().describe("Landing page slug"),
    },
    async ({ slug }) => {
      const data = await api.post<Record<string, unknown>>(apiPath`/api/agent/v1/landing-pages/${slug}/publish`);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Delete landing page ───────────────────────────────────────────────────
  server.tool(
    "delete_landing_page",
    "Permanently delete a landing page. Pass confirm: true to proceed — this is irreversible. No redirect is created unless you pass redirectTo (explicit only for landing pages): a URL/path for a 301 from the LP's root path, or \"gone\" for 410. The output reports the resulting redirect and any host warnings.",
    {
      slug: z.string().describe("Landing page slug"),
      confirm: z.literal(true).describe("Must be true to confirm deletion"),
      redirectTo: z.string().optional().describe("Where the LP's root URL should go once deleted: a URL or /path (301), or \"gone\" (410). Omitted or \"none\" = no redirect (404)."),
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
    "View the unpublished draft of a landing page. detail='full' (default) includes full versionData plus previewUrl (public GUI preview link, ?version= form); 'medium' adds sectionKeys/sectionWordCounts + previewUrl; 'short' is slug/versionId/status/name/previewUrl only.",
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
    "List all saved versions of a landing page. Default detail='short'. Each version includes previewUrl (public GUI preview link — the published version's form when that version is the live one, otherwise the ?version= form); the top-level previewUrl is for the current draft. Use view_lp_version to see section content.",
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
    "View a specific LP version. detail='full' (default) returns full data plus previewUrl (public GUI preview link — the published form if this is the live version, otherwise the ?version= form); 'medium' adds sectionKeys/sectionWordCounts + previewUrl.",
    {
      slug: z.string().describe("Landing page slug"),
      versionId: z.number().int().describe("Numeric version ID from list_lp_versions"),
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
    "Undo/rollback the draft to a prior version. Find valid version IDs via list_lp_versions. This does not touch the published version.",
    {
      slug: z.string().describe("Landing page slug"),
      versionId: z.number().int().describe("Numeric version ID from list_lp_versions to restore as the draft"),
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
    "Permanently delete a historical landing page version. Cannot delete the published version or the only remaining version (the server will reject those). Pass confirm: true to proceed.",
    {
      slug: z.string().describe("Landing page slug"),
      versionId: z.number().int().describe("Numeric version ID from list_lp_versions"),
      confirm: z.literal(true).describe("Must be true to confirm deletion"),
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
    "List side pages attached to a landing page. Default detail='short'. Heavy JSONB (overrides/config) only at full via view_side_page. Every detail level includes previewUrl (a browser-openable draft-preview link, always available) and liveUrl (a browser-openable public link, present only when a custom domain is connected). medium/full also include currentVersionId (the draft) and publishedVersionId (the live version) per row — compare them to spot pages with unpublished draft edits without a second call.",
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
    [
      "AI-generates a side page under a parent landing page. Async — kicks off the side-page generator and returns `{ success, operationId, operationRowId, pollUrl, sidePageId }`.",
      "This is the GENERATOR (POST /side-pages/generate) — NOT a row creator. Comparison-type briefs may run synchronously and return `sidePageId` directly with no operationId.",
      "Two body modes:",
      "  • freeform: pass `key` + `prompt` (+ optional `keywords`, `selectedSections`, `voiceProfileId`, `sidePageType`). Freeform now writes real section-level content (hero/features/showcase/faq/cta), not just metadata.",
      "  • brief: pass `key` + `brief` (structured outline) + optional `briefId` and `roadmapItemId`.",
      "  • feature / how-to / use-case page: pass `key` + `prompt` + `pageType: \"feature\" | \"how_to\" | \"use_case\"` (+ optional `name`, `keywords`); sidePageType can be omitted (pageType implies `spotlight`). feature = ONE feature or service, story rows with screenshots/video, FAQ. how_to = teaches the reader to do one task step by step (1.8-3k words, 4-8 steps, the manual route first, then the brand as the faster way). use_case = ONE audience and their jobs (jobs with rows; proof only when real). `brief` and `selectedSections` are ignored for these. Media slots (feature.hero, feature.row.{stp_id}.media, guide.hero, guide.step.{stp_id}.media, usecase.hero, usecase.row.{stp_id}.media) take an image or video asset — see assign_asset_to_slot. `sidePageType: \"spotlight\"` alone still works (feature layout). `sidePageType: \"custom\"` + `recipe` is a DEPRECATED alias — use pageType.",
      "DEEP MODE (feature / how_to / use_case only): add `depth: \"deep\"` for a researched page — PostKing picks the search keyword (or uses `keyword`), adds it to an SEO cluster (`clusterId`, else a new one), builds a brief from live Google results, sources and brand truths, checks for duplicate pages, then writes item by item to word targets with a linked source on every outside stat, verifies and repairs once. About 4-7 minutes; costs article credits (402 up front when short). Poll get_job: the result carries briefId, written, sidePageId, sidePageSlug, wordCount, verification, assignedSlots/unmatchedSlots. `written: false` + `cannibalizationGuard` = a page on that topic already exists (pass forceCannibalization: true to write anyway). `review: true` stops at the brief (status pending_review, no charge): seo_get_brief → seo_edit_brief → seo_approve_briefs writes the page. Use the default `depth: \"standard\"` for a quick page in about a minute.",
      "Raw-HTML parents: if the parent landing page is raw HTML (created via import_landing_page_html), landing-type output is stored as a single-HTML `text` page — structured landing sections need a section-based parent (run convert_landing_page_to_sections first); on raw parents use `pageType` (or `sidePageType: \"custom\"`) for structure. The response includes `persistedType` and `downgradeReason` (when the requested type was downgraded) — relay them to the user.",
      "Poll `get_job` with the returned `operationId` until `state` is `completed` (or `failed`/`partially_failed`/`cancelled` on error); the generated page's sections will be populated once complete. The completed job's result includes previewUrl (browser-openable draft-preview link, always present) and liveUrl (browser-openable public link, present only when a custom domain is connected).",
    ].join(" "),
    {
      slug: z.string().min(1).describe("Parent landing page slug"),
      key: z.string().min(1).describe("Side-page key (URL slug fragment under the parent LP)"),
      prompt: z
        .string()
        .optional()
        .describe("Freeform-mode generation prompt (omit when passing `brief`)"),
      brief: jsonObject
        .optional()
        .describe("Brief-mode structured outline. When set, this is the canonical payload."),
      keywords: z
        .array(z.string())
        .optional()
        .describe("Freeform-mode: target keywords to weave into the page"),
      selectedSections: z
        .union([z.array(z.string()), z.record(z.string(), z.boolean())])
        .optional()
        .describe(
          "Freeform-mode: restrict generation to these sections. Pass either an array of ids (e.g. [\"hero\", \"features\"]) or a map of id -> boolean (e.g. { hero: true, faq: false }). Valid ids: hero, showcase, features, cta, faq, pricing, howItWorks. Omit (or pass an empty array/map) to generate all default sections."
        ),
      pageType: z
        .enum(["feature", "how_to", "use_case"])
        .optional()
        .describe(
          "PREFERRED way to pick a feature / how-to / use-case page; implies sidePageType:'spotlight' (omit sidePageType). " +
            "'feature' = ONE feature or service: hero, story rows (each a job the feature does, with a screenshot or short video), extras, facts, FAQ. " +
            "'how_to' = teaches the reader to do ONE task step by step (about 1.8-3k words, 4-8 steps): the manual route first, then the brand as the faster way. " +
            "'use_case' = ONE audience and their jobs: a problem statement, 2-4 jobs each with rows, proof only when real ones exist in brand truths. " +
            "Each page is a single layout document (layout: feature | guide | usecase) edited with set_side_page_section; media slots take images or videos (see assign_asset_to_slot)."
        ),
      sidePageType: z
        .enum(["landing", "text", "comparison", "custom", "spotlight"])
        .optional()
        .describe(
          "Defaults to 'landing' (the full sectioned marketing page: hero, showcase, features, testimonials, pricing, faq, cta). " +
            "'text' = flat {title, htmlContent} document. " +
            "'comparison' only with a persisted comparison briefId. " +
            "'custom' = the block-model page type (an ordered blocks[] array — see list_block_types/add_block/edit_block/delete_block/reorder_blocks) when the page needs a shape the fixed section list can't express. " +
            "'spotlight' = the FEATURE / SERVICE SPOTLIGHT page — a fixed-schema single-topic page: hero (kicker/h1/sub/CTA + optional hero image), a 3-6 step click-through feature tour, 3-6 benefits, a stat + customer-quote proof band, and a CTA footer. " +
            "Pick 'spotlight' when the page explains ONE feature or service: it has no testimonial carousel, pricing table or showcase section, so it stays feature-focused instead of pulling in the full marketing template. " +
            "Spotlight is freeform-only (`key` + `prompt` required; `name` sets the display title, `keywords` are honoured) and IGNORES `selectedSections`/`brief` — its section set is fixed. Edit it afterwards with set_side_page_section (one flat document, see that tool). " +
            "Spotlight also supports optional `keyFacts` (2-4 label/value pairs in the hero) and `faqItems` (3-8 Q&A), included when the brand context supports them. " +
            "WHICH TYPE FOR WHICH PAGE: prefer `pageType` (feature | how_to | use_case) over sidePageType for those three. " +
            "Note: a how-to that targets a search query is usually better written as a blog article (seo_write_article / generate_blog_post); use a how_to side page when the guide is product-led and belongs in the site nav."
        ),
      recipe: z
        .enum(["use_case", "how_to"])
        .optional()
        .describe(
          "DEPRECATED — use pageType. Only with sidePageType:'custom' (rejected with 400 otherwise); routes to the guide/usecase layouts. Constrains the block page to a fixed shape and stores it so later edits keep it. " +
            "'use_case' = hero, problem, outcomes for this customer, optional proof (stats / case studies / quotes, only when real ones exist in brand truths), optional how-it-works and logos, FAQ, CTA. " +
            "'how_to' = hero ('How to ...' with time and difficulty), optional 'what you'll need' checklist, steps (max 8), safety note only when the topic carries real risk, tips checklist, FAQ, CTA. " +
            "Omit for a freeform custom page. Works for any industry; copy follows the brand's own vocabulary."
        ),
      name: z
        .string()
        .optional()
        .describe(
          "Display title for the new side page (used in footer/nav links and breadcrumbs). Honoured by sidePageType:'spotlight'; other types derive the name from the generated content."
        ),
      depth: z
        .enum(["standard", "deep"])
        .optional()
        .describe(
          "Only with pageType. 'standard' (default) = quick one-pass page (~1 min, side-page price). 'deep' = researched SEO page: keyword, cluster, brief with live search results + sources + brand truths, duplicate check, item-by-item write to word targets with linked sources, verify + repair. ~4-7 min, article credits. Requires pageType and `prompt` or `keyword`."
        ),
      keyword: z
        .string()
        .optional()
        .describe("Deep only: the search query the page should rank for (e.g. 'how to schedule linkedin posts'). Omitted = first of `keywords`, else derived from `prompt`."),
      review: z
        .boolean()
        .optional()
        .describe(
          "Deep only. false (default) = approve the brief and write the page in one job. true = stop when the brief is ready (no charge): read it with seo_get_brief, adjust with seo_edit_brief, then seo_approve_briefs writes the page."
        ),
      forceCannibalization: z
        .boolean()
        .optional()
        .describe("Deep only: write even when the duplicate check finds a blog article or side page on the same topic. Default false (job completes with written: false and the matches)."),
      clusterId: z
        .string()
        .optional()
        .describe("SEO keyword cluster to link the page to. Deep mode adds the page's brief to this cluster; omitted = a new single-page cluster."),
      voiceProfileId: z.string().optional().describe("Voice profile to write in"),
      autoAssignAssets: z
        .boolean()
        .optional()
        .describe("Fill empty image/video slots from the brand's existing asset library after generation. Deep pages match each slot's planned shot against asset names/descriptions/tags and never overwrite a filled slot."),
      briefId: z
        .string()
        .optional()
        .describe("Persisted SeoBrief ID — required for comparison-type generation"),
      roadmapItemId: z.string().optional().describe("Roadmap item ID this side page is fulfilling"),
      language: languageParam(
        "Applies to every generation mode (freeform, brief, spotlight, custom)."
      ),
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
    [
      "Bring-your-own-HTML: import a side page under a parent landing page directly from a live URL or pasted HTML. Pass exactly one of `url` or `html`.",
      "When using `url`, PostKing fetches the page server-side — you do NOT need to download or paste the HTML yourself; just pass the URL.",
      "`sidePageSlug` (maps to the request body's `slug`) sets the URL-slug fragment for the new side page under the parent LP. With `url` it's optional — derived from the URL's path when omitted. With `html` it's REQUIRED, since there's no URL to derive a slug from.",
      "The outcome depends on the PARENT landing page's type — two possible modes:",
      "  • Parent is a raw-HTML page: import runs SYNCHRONOUSLY. Returns 201 with { sidePage: { id, slug }, mode: 'import', previewUrl?, liveUrl? } — nothing further to do.",
      "  • Parent is a sectioned page: the source page's text is extracted and seeds an ASYNC side-page generation. Returns 202 with { mode: 'generate', operationId, key } — poll get_job(operationId) exactly like generate_side_page, until state is 'completed' (or 'failed'/'partially_failed'/'cancelled'). Do NOT fabricate the page's content yourself while it's running; the completed job's result carries previewUrl/liveUrl once done.",
      "previewUrl is a browser-openable draft-preview link (always available once the page exists); liveUrl is a browser-openable public link, present only when a custom domain is connected.",
      "409 means a side page with that slug already exists under this parent — pick a different sidePageSlug or edit the existing page (edit_side_page / set_side_page_section) instead. 400 covers invalid URLs or URLs blocked for security reasons (e.g. SSRF-blocked internal/private-network addresses).",
      "With `url`, the PostKing server fetches that public web page. Calls the PostKing Agent API (`POST /api/agent/v1/landing-pages/{slug}/side-pages/import-html`); API reference: https://try.postking.app/api/agent/v1/openapi.json, docs: https://docs.postking.app/landing-pages/side-pages-and-domains.",
    ].join(" "),
    {
      slug: z.string().min(1).describe("Parent landing page slug"),
      url: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "Live page URL to fetch and import (URL mode). Provide this or `html`, not both. PostKing fetches it server-side."
        ),
      html: z.string().optional().describe("Full HTML source to import (paste mode). Provide this or `url`, not both."),
      sidePageSlug: z
        .string()
        .optional()
        .describe(
          "Desired URL-slug fragment for the new side page under the parent LP (maps to the request body's `slug`). Optional with `url` (derived from the URL's path when omitted); REQUIRED with `html`."
        ),
      voiceProfileId: z.string().optional().describe("Voice profile to write in (used when the parent is a sectioned page and generation runs)"),
      autoAssignAssets: z
        .boolean()
        .optional()
        .describe("Auto-assign brand assets to image slots after generation (used when the parent is a sectioned page and generation runs)"),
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
    "View a side page's DRAFT for editing: sections plus `rendered` (the merged section JSON, not HTML). Image slots hold asset ids, not URLs. To consume published, render-ready content (absolute image URLs, JSON-LD, canonical, contentHash) use export_side_page instead. detail='full' (default) includes `rendered` and full overrides (use this to read a section's typed shape before editing it with set_side_page_section); 'medium' gives summary + overrideSectionKeys (the section ids you can pass to set_side_page_section); 'short' gives id/slug/name/type/isPublished. `rendered` appears only at full. Every detail level includes previewUrl (browser-openable draft-preview link, always available) and liveUrl (browser-openable public link, present only when a custom domain is connected). medium/full also include currentVersionId (the draft) and publishedVersionId (the live version) — a mismatch means there are unpublished draft edits.",
    {
      slug: z.string().describe("Parent landing page slug"),
      sideKey: z
        .string()
        .describe(
          "Side page key — the slug as returned by list_side_pages. A nested key containing \"/\" (e.g. \"features/feature-1\") is passed as-is; the server handles the URL encoding."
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
    "Update a side page's page-level metadata and, for type:\"text\" pages only, its content. " +
      "Metadata (any side-page type): `name` (display title, shown in auto-generated footer/nav 'Solutions' links and breadcrumbs), " +
      "`newKey` (rename the slug — 1 or 2 segments, e.g. \"features/feature-1\" for a nested page; the old URL 301s to the new one and internal references are rewritten in the background), " +
      "and `instructions` (stored as an annotation for future context — does NOT trigger an AI edit). " +
      "Content — type:\"text\" pages ONLY: `title` and/or `htmlContent`. Text side pages store a flat {title, htmlContent} " +
      "document, not per-section overrides, so this is the direct way to write their content — landing/comparison pages have " +
      "no `title`/`htmlContent` fields and must use set_side_page_section (or set_side_page_section with instructions-only for " +
      "an AI rewrite of a text page's whole document) instead. For SEO metadata (title/description/keywords/openGraph/twitter) " +
      "on ANY side-page type, this tool does NOT write it — use set_side_page_section({sectionId:\"siteMetadata\", fields:{...}}). " +
      "Passing only one of title/htmlContent fetches and preserves the " +
      "other automatically, so a partial write never clobbers the unset field. " +
      "Every edit creates a new draft version (see list_side_page_versions / restore_side_page_version) — nothing here is " +
      "destructive, any write (including a bad title/htmlContent edit) can be undone by restoring a prior version. On a " +
      "published page, edits stay draft-only until set_side_page_state({published:true}) publishes them. When newKey triggers " +
      "a reference rewrite, the response includes slugRewriteOperationId — poll it to confirm the cascade finished. " +
      "Type conversion: `type` (\"landing\"|\"text\") converts the page; `overrides` (object) replaces the page content wholesale and is validated against the target type. " +
      "Converting text→landing REQUIRES `overrides` with landing sections (hero, features, cta, faq…). Under a raw-HTML parent (import_landing_page_html) the page still renders inside the parent's raw shell. " +
      "If `overrides` is passed it takes precedence over `title`/`htmlContent`. " +
      "Author: `authorId` (BlogAuthor id, or null to fall back to the brand default) and `hideAuthor` (true = no author shown, the brand is credited) set who is credited on this page. " +
      "Indexing: `robots` sets index/follow (noindex also drops the page from the sitemap). `redirectTo` overrides where the old URL goes when a slug rename or unpublish happens (\"none\" = 404, \"gone\" = 410, or a URL/path); the response includes the resulting `redirect`.",
    {
      slug: z.string().describe("Parent landing page slug"),
      sideKey: z
        .string()
        .describe(
          "Side page key — the slug as returned by list_side_pages. A nested key containing \"/\" (e.g. \"features/feature-1\") is passed as-is; the server handles the URL encoding."
        ),
      instructions: z.string().optional().describe("Updated instructions for the AI"),
      name: z
        .string()
        .optional()
        .describe(
          "New display title for the side page. This is the title shown in auto-generated footer/nav 'Solutions' links and breadcrumbs. Changing it updates those links automatically."
        ),
      newKey: z
        .string()
        .optional()
        .describe(
          "New slug to RENAME the side page's key — 1 or 2 segments, lowercase [a-z0-9-], separated by \"/\" for a nested page (e.g. \"features/feature-1\"). Reserved first segments the renderer's own routes shadow: api, assets, blog, byslug, dev, tools — rejected with 400. Reserved second-segment shapes: \"draft\" or all-digits (e.g. \"2024\") — rejected with 400. \"~\" is stripped from input (it's the internal URL-segment separator). A slug already in use on this landing page returns 409. The old URL 301s to the new slug (override with redirectTo). Existing internal links from blogs/other pages to this page are rewritten automatically in the background (poll the returned slugRewriteOperationId)."
        ),
      updateReferences: z
        .boolean()
        .optional()
        .describe(
          "When renaming via newKey, rewrite existing internal references (blog backlinks, internalLinks) to point at the new slug. Defaults to true; set false to skip the cascade."
        ),
      type: z
        .enum(["landing", "text"])
        .optional()
        .describe("Convert the side page to this type. text→landing requires `overrides` with landing sections (hero, features, cta, faq…)."),
      overrides: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Full page content, replaces existing overrides wholesale; validated against the target type (text: {title, htmlContent}; landing: section objects)."),
      title: z
        .string()
        .optional()
        .describe(
          "type:\"text\" pages only: new page title (part of the flat {title, htmlContent} content document — different from `name`, which is the nav/footer display label). If `htmlContent` isn't also passed, the current htmlContent is fetched and preserved. Ignored for landing/comparison pages — use set_side_page_section there."
        ),
      htmlContent: z
        .string()
        .optional()
        .describe(
          "type:\"text\" pages only: new HTML body (part of the flat {title, htmlContent} content document). If `title` isn't also passed, the current title is fetched and preserved. Ignored for landing/comparison pages — use set_side_page_section there."
        ),
      authorId: z
        .string()
        .nullable()
        .optional()
        .describe("BlogAuthor id from list_blog_authors to show as the page's author; null = use the brand default (see set_side_page_author_defaults)."),
      hideAuthor: z
        .boolean()
        .optional()
        .describe("true = show no author; the brand is credited instead."),
      redirectTo: redirectToParam("newKey renames the slug (default: 301 old -> new)"),
      robots: robotsParam.optional(),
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
    "Delete a side page. Pass confirm: true to proceed. If it was live, its URL auto-301s to the landing page root unless you pass redirectTo (\"none\" keeps a 404, \"gone\" returns 410, or a URL/path). The output reports the resulting redirect.",
    {
      slug: z.string().describe("Parent landing page slug"),
      sideKey: z
        .string()
        .describe(
          "Side page key — the slug as returned by list_side_pages. A nested key containing \"/\" (e.g. \"features/feature-1\") is passed as-is; the server handles the URL encoding."
        ),
      confirm: z.literal(true).describe("Must be true to confirm deletion"),
      redirectTo: redirectToParam("the side page is deleted"),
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
    "Update one section of a side page with STRUCTURED, typed fields (not a content string). " +
      "The write must match the section's real shape or it is rejected with a 400 validation error. " +
      "Landing sections use typed objects, e.g. hero → { title: { prefix, suffix }, description, testimonials: [...] }; " +
      "comparison sections (matrix, verdict, scorecard, decisionTree, priceCalculator, competitorClaims, ...) use their comparison-schema shape. " +
      "Use view_side_page(detail:'full') first to see the current section shape, then send the same shape back with your edits. " +
      "Pass EITHER `fields` (a partial section object merged onto the current section) OR `field` (a dot-path) + `value` for a single nested change, OR `instructions` alone for a natural-language edit (the server runs an AI pass scoped to this section). " +
      "type:\"spotlight\" pages that carry a `layout` (feature | guide | usecase) take the WHOLE layout document (send the full document or fields merged onto it; unknown keys are a 400). Top-level keys — common to all: layout, kicker, h1, sub, ctaPrimary, ctaPrimaryHref?, ctaSecondary?, ctaSecondaryHref?, heroMedia? ({ slotKey }), faqTitle?, faqItems?, relatedTitle?, ctaFootTitle, ctaFootBody. feature adds: trustLine?, problem{title,body}, rows[2-6] ({ id, kicker, title, body, bullets?, media? }), extrasTitle?, extras?, factsTitle?, facts?, proof?. guide adds: timeLabel?, difficulty?, labels?, productCard{title,body,cta}, summaryTitle?, summary[2-5], explainer{title,paragraphs}, needsTitle?, needs?, steps[3-10] ({ id, title, body, list?, table?, callout?, media? }), mistakesTitle?, mistakes?. usecase adds: problem{title,body}, beforeLabel?, jobs[2-4] ({ id, title, rows, ... }), proof?, includedTitle?, included?. Every `id` and every media `slotKey` (e.g. feature.row.stp_ab12cd34.media) must be copied VERBATIM from view_side_page — a slotKey embeds its item's id; omit id and media on an item you add, never invent them. Attach actual assets (image or video) with assign_asset_to_slot. " +
      "Legacy flat spotlight pages (no `layout`): like text, ONE flat fixed-schema document — no per-section nesting. `sectionId` is accepted for symmetry (e.g. \"hero\"/\"steps\"/\"benefits\") but every edit applies to the whole document. Top-level keys: kicker, h1, sub, ctaPrimary, ctaSecondary?, ctaPrimaryHref?, ctaSecondaryHref?, heroImg?, mechKicker, mechTitle, steps[3-6] ({ id, title, body, img? }), benKicker, benTitle, benefits[3-6] ({ title, body }), statValue, statLabel, quote, quoteAuthor, quoteRole, ctaFootTitle, ctaFootBody. The root schema is strict — an unknown key is a 400, not a silent drop. Images are slot references ({ slotKey: \"spotlight.hero\" } / { slotKey: \"spotlight.step.{stepId}.img\" }), never URLs; attach the actual asset with assign_asset_to_slot. Each step carries a stable id (\"stp_\" + 8 hex chars): when you rewrite steps[], copy every surviving step's `id` and `img` across UNCHANGED — including when reordering, the image follows the id — and omit both on a step you are adding. " +
      "type:\"text\" pages: there is no per-section nesting — the whole page is one flat {title, htmlContent} document. `sectionId` is accepted for symmetry (e.g. \"content\"/\"htmlContent\"/\"title\") but every edit applies to the whole document: pass fields:{title,htmlContent}, field:\"title\"|\"htmlContent\"+value, or instructions alone for an AI rewrite of the whole page. edit_side_page's title/htmlContent params are a simpler direct-write shortcut for the same document. " +
      "sectionId=\"footer\" is also a top-level root that works on EVERY side-page type (it writes SidePage.config.footer, not overrides): fields:{linkScope?:\"all\"|\"related\", mode?:\"inherit\"|\"replace\"|\"extend\", sections?:[{title, source?:\"auto\"|\"custom\", autoType?:\"side_pages\"|\"comparison_pages\"|\"blogs\"|\"tools\", links:[{title,href}]}]}. linkScope: \"all\" = the same LP-wide auto footer lists as every other page (default), \"related\" = auto side_pages/comparison_pages/blogs columns list only pages and articles connected to THIS page (same cluster + internal links, max 6 each; falls back to the LP-wide lists if nothing is connected yet); omit to inherit the landing page default (set with set_landing_page_section section='footer', field='linkScope'). mode/sections: \"replace\" swaps the parent footer's link columns with `sections`, \"extend\" appends them, \"inherit\"/no sections keeps the parent columns (sections without a mode = replace). All other footer parts (brand, legal, socials) are always inherited. A key set to null is removed; fields:{linkScope:null,mode:null,sections:null} resets to fully inherited. Precedence: config.footer wins over a landing page's overrides.footer, which wins over the parent footer. On landing-type pages, footer writes touching other keys (brand, legal, ...) still go to overrides.footer. instructions alone is rejected for this root. The export/serve payload keeps content.footer and echoes the effective content.footer.linkScope. " +
      "sectionId=\"siteMetadata\" is also accepted as a top-level root, exactly like set_landing_page_section's slotMap/config/navigation/siteMetadata roots — it's SidePage.siteMetadata (SEO metadata), its own field independent of overrides, and works identically on EVERY side-page type (landing/comparison/text/spotlight/custom). Writable keys: title, description, keywords, favicon, canonicalUrl, schemaTypes[], openGraph.{title,description,siteName,image}, twitter.{title,description,card,image}. Use fields for a partial shallow merge (e.g. fields:{description:\"...\"}) or field:\"openGraph.description\"+value for one nested key. instructions ALONE is NOT supported for this root — there is no AI edit pass for siteMetadata, and the call is rejected rather than silently no-op'ing. Read the current values first with view_side_page(detail:'full'). " +
      "Pricing section (landing side pages): plans[].`cta` is the button LABEL (e.g. \"Start Free Trial\"), never a URL — the link goes in `url` (or `urls.monthly`/`urls.annual`, `annualUrl`). Optional `hidePrice` (boolean, default false) hides the price numeral/period/billing note for a plan (keep price: 0); `priceLabel` (e.g. \"Custom\") shows instead when hidePrice is true. " +
      "Every edit creates a new draft version (like landing-page section edits) — see list_side_page_versions / restore_side_page_version; on a published page, edits stay draft-only until set_side_page_state({published:true}) publishes them.",
    {
      slug: z.string().describe("Parent landing page slug"),
      sideKey: z
        .string()
        .describe(
          "Side page key — the slug as returned by list_side_pages. A nested key containing \"/\" (e.g. \"features/feature-1\") is passed as-is; the server handles the URL encoding."
        ),
      sectionId: z
        .string()
        .describe(
          "Section ID from view_side_page (e.g. hero, features, matrix, verdict). \"siteMetadata\" is also accepted as a top-level root (SEO metadata: title, description, keywords, favicon, canonicalUrl, schemaTypes[], openGraph.*, twitter.*) — works on every side-page type; requires fields or field+value, not instructions alone."
        ),
      fields: z
        .record(z.string(), jsonValueSchema)
        .optional()
        .describe(
          "Structured partial section object, shallow-merged onto the current section. Must conform to the section's typed shape."
        ),
      field: z
        .string()
        .optional()
        .describe("Dot-path to a single nested field (e.g. 'title.prefix'). Requires `value`."),
      value: buildJsonValue()
        .optional()
        .describe("New value for the single `field` above."),
      instructions: z
        .string()
        .optional()
        .describe(
          "Natural-language edit instructions. When provided alone (no fields/field), triggers an AI pass that rewrites this section's content according to the instructions. When combined with fields/field, stored only as an annotation for future context — no AI pass runs."
        ),
      language: languageParam(
        "Only consulted when `instructions` triggers an AI edit pass — ignored for structured fields/field writes, which never translate anything."
      ),
      humanize: z
        .boolean()
        .optional()
        .describe(
          "Run the anti-slop humanization pass (dash normalization, banned-phrase replacement, and the de-slop critic) over the supplied content before saving. Only consulted for structured `fields`/`field` writes — ignored when `instructions` alone triggers the AI edit pass, which does not run humanization."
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
    "Publish or unpublish a side page. published:true publishes the CURRENT DRAFT — it sets the published pointer to the latest draft version, which is how you make draft edits (from edit_side_page / set_side_page_section) live. published:false hides the page publicly but keeps the last-published version marker, so re-publishing with no further edits restores it instantly. The response includes `publishedVersionId` — the version now live (unchanged from before on unpublish) — so you know exactly which version is public without a follow-up view_side_page call. Unpublishing a live page auto-creates a 301 to the landing page root unless you pass `redirectTo` (\"none\" = plain 404, \"gone\" = 410, or a URL/path); the output includes the resulting `redirect`. Re-publishing removes the auto redirect.",
    {
      slug: z.string().describe("Parent landing page slug"),
      sideKey: z
        .string()
        .describe(
          "Side page key — the slug as returned by list_side_pages. A nested key containing \"/\" (e.g. \"features/feature-1\") is passed as-is; the server handles the URL encoding."
        ),
      published: z.boolean().describe("true = publish, false = unpublish"),
      redirectTo: redirectToParam("unpublishing (published:false only)"),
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
    "Set or clear the short footer label of one or many side pages. The label is the link text shown for the page in auto-generated footer columns (side pages / comparison pages, including the \"related\" footer) and REPLACES the page name there — use it when the page title is too long for a footer link. null or \"\" clears it so the page name is used again; max 60 characters (longer is rejected, not truncated). Single page: pass `sideKey` + `label`. Many pages: pass `pages:[{sideKey,label}]` (max 200, no duplicates) instead. Takes effect immediately (footer cache refreshed and the page cache purged) — no publish needed. Other page config (e.g. the footer override set with set_side_page_section sectionId=\"footer\") is untouched. Returns `pages` (slug, name, resulting footerLabel) and `notFound` (keys that matched no side page).",
    {
      slug: z.string().describe("Parent landing page slug"),
      sideKey: z
        .string()
        .optional()
        .describe(
          "Single mode: side page key — the slug as returned by list_side_pages (nested keys like \"features/feature-1\" are passed as-is). Use with `label`."
        ),
      label: z
        .string()
        .max(60)
        .nullable()
        .optional()
        .describe("Single mode: footer label for `sideKey`, max 60 chars. null or \"\" clears it."),
      pages: z
        .array(
          z.object({
            sideKey: z.string().describe("Side page key as returned by list_side_pages."),
            label: z.string().max(60).nullable().describe("Footer label, max 60 chars. null or \"\" clears it."),
          })
        )
        .min(1)
        .max(200)
        .optional()
        .describe("Bulk mode: up to 200 { sideKey, label } entries. Use instead of sideKey/label."),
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
    "List all saved versions of a side page. Default detail='short'. Always includes top-level currentVersionId (the draft) and publishedVersionId (the live version) so an agent can tell draft vs. live without a second call. Use view_side_page_version to see section content.",
    {
      slug: z.string().describe("Parent landing page slug"),
      sideKey: z
        .string()
        .describe(
          "Side page key — the slug as returned by list_side_pages. A nested key containing \"/\" (e.g. \"features/feature-1\") is passed as-is; the server handles the URL encoding."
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
    "View a specific side-page version snapshot. detail='full' (default) returns the complete snapshot { type, overrides, siteMetadata, slotMap, config } plus _meta { versionId, isCurrent, isPublished, createdAt }; 'medium' gives type + _meta + overrideSectionKeys (section ids only, no content); 'short' gives just _meta.",
    {
      slug: z.string().describe("Parent landing page slug"),
      sideKey: z
        .string()
        .describe(
          "Side page key — the slug as returned by list_side_pages. A nested key containing \"/\" (e.g. \"features/feature-1\") is passed as-is; the server handles the URL encoding."
        ),
      versionId: z.number().int().describe("Numeric version ID from list_side_page_versions"),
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
    "Restore a side page's draft to a prior version. Find valid version IDs via list_side_page_versions. This only changes the DRAFT — it moves currentVersionId forward to a new version copied from the target (forward history is never deleted). The live/public page is unaffected until you publish again via set_side_page_state({ published: true }).",
    {
      slug: z.string().describe("Parent landing page slug"),
      sideKey: z
        .string()
        .describe(
          "Side page key — the slug as returned by list_side_pages. A nested key containing \"/\" (e.g. \"features/feature-1\") is passed as-is; the server handles the URL encoding."
        ),
      versionId: z.number().int().describe("Numeric version ID from list_side_page_versions to restore as the draft"),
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
    "Permanently delete a historical side-page version. Deleting the current (draft) version is allowed and repoints the draft to the newest remaining version. Cannot delete the published (live) version or the only remaining version — the server will reject those and the rejection reason is returned as-is. Pass confirm: true to proceed.",
    {
      slug: z.string().describe("Parent landing page slug"),
      sideKey: z
        .string()
        .describe(
          "Side page key — the slug as returned by list_side_pages. A nested key containing \"/\" (e.g. \"features/feature-1\") is passed as-is; the server handles the URL encoding."
        ),
      versionId: z.number().int().describe("Numeric version ID from list_side_page_versions"),
      confirm: z.literal(true).describe("Must be true to confirm deletion"),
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
    "List the asset slots (image/video placeholders) for a landing page or side page, with each slot's current asset assignment. Use this to discover valid slotKeys before calling assign_asset_to_slot. Spotlight pages (feature/how-to/use-case, layout feature|guide|usecase) expose dynamic media slots: feature.hero, feature.row.{stp_id}.media, guide.hero, guide.step.{stp_id}.media, usecase.hero, usecase.row.{stp_id}.media — each takes an IMAGE or VIDEO asset. Pass sidePageSlug to inspect a side page's slots.",
    {
      slug: z.string().describe("Landing page slug"),
      sidePageSlug: z.string().optional().describe("Side page slug — inspect this side page's slots instead of the main LP's"),
      pageKey: z.string().optional().describe("Page key within the LP (defaults to 'main'; ignored when sidePageSlug is set)"),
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
    "Assign, reassign, or clear the asset in a landing-page or side-page slot. slotKey is a dotted key like 'hero.backgroundVideo' or 'cta.image' (discover valid keys with list_asset_slots). For array slots pass assetIds; for single slots pass assetId. The asset must already be in the brand's library (see list_assets / upload_asset / import_asset_from_url) and match the slot's media type. Spotlight layout slots (feature.hero, feature.row.{stp_id}.media, guide.hero, guide.step.{stp_id}.media, usecase.hero, usecase.row.{stp_id}.media; the stp_id is copied from the page's rows/steps) accept an IMAGE or a VIDEO asset: videos are click-to-play with controls (play, volume, fullscreen). Pass sidePageSlug to target a side page. Set clear:true (or assetId:null) to empty the slot. Synchronous — the change applies immediately, no polling. Main-LP changes create a new draft version.",
    {
      slug: z.string().describe("Landing page slug"),
      slotKey: z.string().describe("Dotted slot key, e.g. 'hero.backgroundVideo' or 'cta.image' (from list_asset_slots)"),
      assetId: z.string().nullable().optional().describe("Asset ID for a single (non-array) slot. Pass null to clear the slot."),
      assetIds: z.array(z.string()).nullable().optional().describe("Asset IDs for an array slot. Pass an empty array (or null) to clear the slot."),
      sidePageSlug: z.string().optional().describe("Side page slug — target this side page's slot instead of the main LP's"),
      pageKey: z.string().optional().describe("Page key within the LP (defaults to 'main'; ignored when sidePageSlug is set)"),
      clear: z.boolean().optional().describe("Set true to empty the slot"),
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
    [
      "Read the translation group a landing page belongs to — the set of language variants of the same page, linked by a shared group id.",
      "Returns { slug, languageCode, pathPrefix, translationGroupId, isTranslationSource, variants: [...] }. `variants` lists the OTHER language variants in the group (empty if this page has no translations yet). `pathPrefix` is null for the brand's default language (served at the domain root) and /{languageCode} for every other language.",
      "Use before create_landing_page_translation to check whether a variant in the target language already exists.",
    ].join(" "),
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
    [
      "Create a new language variant of a landing page, linked into a shared translation group with the source page.",
      "This only creates an empty DRAFT page row (correct slug suffix and /{languageCode} path prefix) — it does NOT translate any content. Use the `pullFromSourceUrl` in the response as the next step: an AI-edit call with `pullFromSource: true` that reads the source page's current content, translates it, and applies it as a normal vibe edit (see the landing-page ai-edit tools).",
      "Fails with 400 if `:slug` is already a translation (not the group's source) — a variant must always be created from the group's actual source page. Fails with 409 if a variant in this language already exists in the group (check get_landing_page_translations first).",
    ].join(" "),
    {
      slug: z.string().describe("Source landing page slug — the page to create a language variant of"),
      language: z
        .enum(SUPPORTED_LANGUAGE_CODES)
        .describe(
          `Language of the new variant, as a BCP-47 code. One of: ${LANGUAGE_CODE_LIST_TEXT}. Must differ from the source page's own language.`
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
    [
      "Translate a landing page's SIDE pages (pricing, comparison pages, ...) into a language. `slug` is the SOURCE landing page.",
      "The landing page must already have a variant in the target language (run create_landing_page_translation first). Translated side pages keep the SAME slug and live under the variant (e.g. /cs/pricing).",
      "Pass exactly one of `sidePageSlugs` or `all`. Translations are created as DRAFTS unless `publish: true` (which publishes only pages whose source is published). Existing translations are skipped (listed in `skipped`) unless `overwrite: true`, which writes a new draft version and deletes nothing. Costs 25 credits per translated page (skipped and failed pages are not charged).",
      "Runs as a background operation: returns { operationId, variantSlug, language, queued, skipped } — poll operationId with get_job. Language tags (hreflang) between the two versions appear automatically once both are published. Use get_side_page_translations to see status.",
    ].join(" "),
    {
      slug: z.string().describe("SOURCE landing page slug"),
      language: z
        .enum(SUPPORTED_LANGUAGE_CODES)
        .describe(`Target language, as a BCP-47 code. One of: ${LANGUAGE_CODE_LIST_TEXT}.`),
      sidePageSlugs: z.array(z.string()).optional().describe("Side-page slugs to translate. Mutually exclusive with `all`."),
      all: z.boolean().optional().describe("Translate every side page. Mutually exclusive with `sidePageSlugs`."),
      overwrite: z.boolean().optional().describe("Re-translate pages that already have a translation (writes a new draft version)."),
      publish: z.boolean().optional().describe("Publish translated pages whose source is published. Default false (drafts)."),
    },
    async ({ slug, ...body }) => {
      const data = await api.post<unknown>(apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/translations`, body);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Side-page translation status ──────────────────────────────────────────
  server.tool(
    "get_side_page_translations",
    [
      "Show side-page translation status for a landing page in one language.",
      "Returns { variantSlug, items: [{ slug, name, type, sourcePublished, translated, translatedPublished }] }. `variantSlug` is null if the landing page has no variant in that language yet (use create_landing_page_translation first).",
    ].join(" "),
    {
      slug: z.string().describe("SOURCE landing page slug"),
      language: z
        .enum(SUPPORTED_LANGUAGE_CODES)
        .describe(`Target language, as a BCP-47 code. One of: ${LANGUAGE_CODE_LIST_TEXT}.`),
    },
    async ({ slug, language }) => {
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/translations?language=${language}`
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );
}
