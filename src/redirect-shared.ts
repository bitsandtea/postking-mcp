import { z } from "zod";
import { apiPath, apiQuery, apiRaw, type ApiPath } from "./apiPath.js";

/** Shared zod pieces + response formatting for feature 163 (redirects + indexing control). */

export const REL_TOKENS = ["nofollow", "sponsored", "ugc"] as const;

export const robotsParam = z
  .enum(["index,follow", "noindex,follow", "index,nofollow", "noindex,nofollow"])
  .describe(
    "Search-engine robots directive for this page (meta robots; noindex pages are also dropped from the sitemap and llms.txt)."
  );

export const linkRelParam = z
  .array(
    z
      .object({
        href: z.string().optional().describe("Exact link URL (normalized) to match."),
        domain: z.string().optional().describe("Host to match, including its subdomains."),
        rel: z.array(z.enum(REL_TOKENS)).describe("Exact set of nofollow/sponsored/ugc tokens for matching links ([] clears them). Other rel tokens (noopener, noreferrer) are preserved."),
      })
      .strict()
  )
  .describe("Per-link rel rules for links in the article body; each rule needs exactly one of href or domain. Replaces the whole list ([] clears). Applied at serve time, so it survives refresh/enrich.");

export const ctaRelParam = z
  .array(z.enum(REL_TOKENS))
  .describe("rel tokens for this CTA's link (nofollow/sponsored/ugc). [] clears.");

const REDIRECT_TO_COMMON =
  "Omit to auto-create a 301 from the old URL to the suggested closest page (only if the page was live); \"none\" keeps a plain 404; \"gone\" returns 410; or pass a URL / /path for a 301 to that target.";

/** Description for redirectTo on unpublish/delete calls. */
export function redirectToDescription(what: string): string {
  return `What happens to the old URL when ${what}. ${REDIRECT_TO_COMMON}`;
}

export const redirectToParam = (what: string) => z.string().optional().describe(redirectToDescription(what));

export interface RedirectInfo {
  id?: string;
  source?: string;
  target?: string | null;
  status?: number;
  origin?: string;
  suggested?: boolean;
}

/** Pull the `redirect` object out of an API response, if any. */
export function extractRedirect(data: unknown): RedirectInfo | null {
  const r = (data as { redirect?: unknown } | null | undefined)?.redirect;
  return r && typeof r === "object" ? (r as RedirectInfo) : null;
}

/** One-line human summary of a redirect row, for tool output text. */
export function describeRedirect(r: RedirectInfo): string {
  const target = r.status === 410 ? "(gone)" : r.target ?? "?";
  const tag = [r.origin, r.suggested ? "suggested" : null].filter(Boolean).join(", ");
  return `${r.status ?? 301} ${r.source ?? "?"} -> ${target}${tag ? ` [${tag}]` : ""} (id ${r.id ?? "?"})`;
}

/** Text appended to a tool's output after unpublish/delete/slug change. */
export function redirectNote(data: unknown): string {
  const r = extractRedirect(data);
  return r
    ? `Redirect: ${describeRedirect(r)}. Remove with redirect_delete if unwanted.`
    : "Redirect: none (old URL returns 404 unless slug history applies).";
}

/** Append `?redirectTo=` to a DELETE path when set. */
export function withRedirectTo(path: ApiPath, redirectTo?: string): ApiPath {
  return redirectTo ? apiPath`${apiRaw(path)}${apiQuery(new URLSearchParams({ redirectTo }))}` : path;
}

/** Surface a top-level `warnings` string/array from an API response, if present. */
export function warningsNote(data: unknown): string {
  const w = (data as { warnings?: unknown; warning?: unknown } | null | undefined);
  const list = Array.isArray(w?.warnings) ? w.warnings : w?.warnings ? [w.warnings] : w?.warning ? [w.warning] : [];
  return list.length ? ` Warnings: ${list.map(String).join("; ")}` : "";
}
