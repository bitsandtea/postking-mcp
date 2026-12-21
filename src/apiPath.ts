/**
 * Request-path safety for every call to the PostKing API.
 *
 * Two layers:
 *  1. `apiPath` — a tagged template. Every interpolated value is
 *     `encodeURIComponent`-ed as ONE path segment (or query value), so an id
 *     such as `x/../../other?y=1` can never add segments, dot-segments or
 *     query parameters. Pre-built query strings go through `apiQuery`, and an
 *     already-built `apiPath` result is re-embedded with `apiRaw`.
 *  2. `assertSafeApiPath` — run by `client.ts` on EVERY request as the last
 *     line of defence: no `.`/`..` segment after repeated percent-decoding,
 *     no backslash, no `#`, and the path must stay under an allowed prefix.
 */

declare const apiPathBrand: unique symbol;

/** A request path built through `apiPath`. A plain `string` is not accepted by `api.*`. */
export type ApiPath = string & { readonly [apiPathBrand]: true };

/** A fragment (query string or an earlier `apiPath` result) that must not be encoded again. */
export class RawApi {
  constructor(readonly value: string) {}
  toString(): string {
    return this.value;
  }
}

/** Allowed request-path prefixes: the agent API, plus the exact other endpoints the tools really use. */
export const ALLOWED_API_PREFIXES: readonly string[] = ["/api/agent/v1/"];
export const ALLOWED_API_EXACT: readonly string[] = ["/api/voice-profiles", "/api/voice-profiles/warm-up"];

function pathnameAllowed(pathname: string): boolean {
  return ALLOWED_API_EXACT.includes(pathname) || ALLOWED_API_PREFIXES.some((p) => pathname.startsWith(p));
}

function refuse(path: string, why: string): never {
  throw new Error(`Refusing unsafe PostKing API path (${why}): ${path.slice(0, 120)}`);
}

function checkDecoded(path: string, pathname: string): void {
  if (pathname.includes("\\")) refuse(path, "backslash");
  for (const seg of pathname.split("/")) {
    if (seg === "." || seg === "..") refuse(path, "dot segment");
  }
}

/**
 * Throws unless `path` is a safe request path for the PostKing API. Returns
 * the path unchanged so callers can use it inline.
 */
export function assertSafeApiPath(path: string): string {
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) refuse(String(path), "must start with a single /");
  if (/[\u0000-\u0020\u007f]/.test(path)) refuse(path, "control character or whitespace");
  if (path.includes("\\")) refuse(path, "backslash");
  if (path.includes("#")) refuse(path, "fragment");

  const qi = path.indexOf("?");
  const pathname = qi === -1 ? path : path.slice(0, qi);
  if (pathname.slice(1).includes("//")) refuse(path, "empty path segment");
  if (!pathnameAllowed(pathname)) refuse(path, "outside the allowed API prefixes");

  // Decode repeatedly so %2e%2e, %252e%252e and mixed encodings are all seen as the dot segments they become.
  let current = pathname;
  for (let i = 0; i < 6; i++) {
    checkDecoded(path, current);
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      refuse(path, "malformed percent-encoding");
    }
    if (next === current) break;
    if (i === 5) refuse(path, "excessive percent-encoding");
    current = next;
  }

  // What the HTTP client will actually send must still be under an allowed prefix on our own origin.
  const parsed = new URL(path, "http://pk.invalid");
  if (parsed.origin !== "http://pk.invalid" || !pathnameAllowed(parsed.pathname)) refuse(path, "normalizes outside the allowed API prefixes");
  return path;
}

type ApiValue = string | number | boolean | RawApi;

function encodeValue(v: ApiValue, path: string): string {
  if (v instanceof RawApi) return v.value;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) refuse(path, "non-finite number in path");
    return String(v);
  }
  if (typeof v === "boolean") return String(v);
  if (typeof v !== "string" || v === "") refuse(path, "empty or non-string id in path");
  if (v === "." || v === "..") refuse(path, "dot segment in id");
  return encodeURIComponent(v);
}

/**
 * Tagged template for API paths. Each `${value}` is percent-encoded as a
 * single segment/query value; use `apiQuery()` / `apiRaw()` for fragments.
 */
export function apiPath(strings: TemplateStringsArray, ...values: ApiValue[]): ApiPath {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) {
    out += encodeValue(values[i], out) + strings[i + 1];
  }
  return out as ApiPath;
}

/** Re-embeds an earlier `apiPath` result inside another `apiPath` without encoding it again. */
export function apiRaw(path: ApiPath): RawApi {
  return new RawApi(path);
}

// What URLSearchParams.toString() can produce, plus "," for hand-joined enum lists. No "#", "/", "\", "?", spaces.
const SAFE_QUERY = /^[A-Za-z0-9*\-._~+%=&,]*$/;

/**
 * `?a=b&c=d` from URLSearchParams (or its `.toString()`), or "" when empty.
 * A string input must already be percent-encoded query text.
 */
export function apiQuery(input: URLSearchParams | string | null | undefined): RawApi {
  const s = input == null ? "" : input.toString();
  if (!SAFE_QUERY.test(s)) refuse(s, "query string is not percent-encoded");
  return new RawApi(s ? `?${s}` : "");
}

// Poll URLs the PostKing API hands back (list_jobs/generate responses). Anything else is refused by get_job.
const POLL_PATHS: readonly RegExp[] = [
  /^\/api\/agent\/v1\/brands\/[^/]+\/operations\/[^/]+$/,
  /^\/api\/agent\/v1\/brands\/[^/]+\/blogs\/[^/]+\/status$/,
  /^\/api\/agent\/v1\/brands\/[^/]+\/search-performance\/ai-visibility\/run-status$/,
  /^\/api\/agent\/v1\/landing-pages\/[^/]+\/generate\/status\/[^/]+$/,
  /^\/api\/agent\/v1\/landing-pages\/[^/]+\/ai-edit\/status\/[^/]+$/,
  /^\/api\/agent\/v1\/landing-pages\/[^/]+\/side-pages\/generate\/status\/[^/]+$/,
];

/**
 * Validates a poll URL (relative path or absolute URL) returned by the API and
 * returns the path+query to request. Only the known poll endpoints are accepted.
 */
export function pollApiPath(pollUrl: string): ApiPath {
  let pathAndQuery = pollUrl;
  if (/^https?:\/\//i.test(pollUrl)) {
    try {
      const u = new URL(pollUrl);
      pathAndQuery = u.pathname + u.search;
    } catch {
      refuse(pollUrl, "invalid poll URL");
    }
  }
  assertSafeApiPath(pathAndQuery);
  const qi = pathAndQuery.indexOf("?");
  const pathname = qi === -1 ? pathAndQuery : pathAndQuery.slice(0, qi);
  if (!POLL_PATHS.some((re) => re.test(pathname))) refuse(pollUrl, "not a PostKing poll URL");
  return pathAndQuery as ApiPath;
}
