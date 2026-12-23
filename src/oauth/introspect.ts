/**
 * Token introspection cache + validation for the OAuth Resource Server.
 * See docs/06-hermes-hackathon/08-oauth-native-mcp.md §5.3
 *
 * Tokens are validated via a POST to the PostKing API's introspection endpoint.
 * Results are cached by SHA-256 hash of the raw token — the raw token is never
 * stored in memory or logged.
 */
import { createHash } from "node:crypto";
import { config, oauthConfig } from "../config.js";
import { apiFetch } from "../apiFetch.js";

export interface IntrospectionResult {
  sub: string;
  scope: string;
  brand_id: string | null;
  brand_ids?: string[];
  client_id: string | null;
  token_type: "oauth" | "api_key";
  /** Unix seconds; Infinity for API keys with no expiry. */
  exp: number;
}

export interface CacheEntry {
  result: IntrospectionResult;
  cachedAt: number;
  /** OAuth audience, checked per request; absent for API keys, which have none. */
  audience?: string[];
}

interface IntrospectionResponse {
  active: boolean;
  sub?: string;
  scope?: string;
  brand_id?: string | null;
  brand_ids?: string[];
  client_id?: string | null;
  exp?: number;
  aud?: string | string[];
  token_type?: "oauth" | "api_key";
}

const CACHE_TTL_MS = 45_000;

/** A hanging answer must not hold every request of a client open. */
const INTROSPECT_TIMEOUT_MS = 10_000;

/** Upper bound on cached introspections; a cache miss only costs one introspection call. */
export const MAX_CACHE_ENTRIES = 5000;

const cache = new Map<string, CacheEntry>();

/** Inserts into the cache, dropping expired entries and then the oldest ones past the bound. */
export function cacheSet(hash: string, entry: CacheEntry, max = MAX_CACHE_ENTRIES): void {
  cache.delete(hash); // re-insert so a refreshed entry counts as newest
  if (cache.size >= max) {
    for (const [k, v] of cache) {
      if (isExpired(v)) cache.delete(k);
    }
  }
  while (cache.size >= max) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(hash, entry);
}

/** Test hooks. */
export function _cacheSizeForTest(): number {
  return cache.size;
}
export function _clearCacheForTest(): void {
  cache.clear();
}

/**
 * Stable identity of the connected client: OAuth tokens rotate on refresh, so
 * they go by client id (a new sign-in replaces that client's earlier grant);
 * an API key is its own identity.
 */
export function clientKeyOf(token: string, info: IntrospectionResult): string {
  return info.token_type === "oauth" && info.client_id ? `client:${info.client_id}` : `token:${tokenHash(token)}`;
}

/** The token's brand allow-list, or null when unrestricted. Mirrors the API's own rule. */
export function allowedBrandIdsOf(info: IntrospectionResult): string[] | null {
  if (info.brand_ids?.length) return info.brand_ids;
  return info.brand_id ? [info.brand_id] : null;
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function isExpired(entry: CacheEntry): boolean {
  return Date.now() - entry.cachedAt > CACHE_TTL_MS;
}

/** `audience` undefined means an API key, which is not audience-bound. */
function assertAudience(audience: string[] | undefined, resource: string): void {
  if (audience && !audience.includes(resource)) {
    throw Object.assign(new Error(`Token audience does not include this resource (${resource})`), { status: 401 });
  }
}

/**
 * Introspect a bearer token against the PostKing API.
 *
 * Throws with a `status` property on the error for structured HTTP responses:
 * - 401: token missing, inactive, expired, or wrong audience
 * - 403: insufficient scope (caller checks scope; this fn does not check scope)
 *
 * Returns the introspection result on success.
 * `fresh` skips the cache, for when a just-granted brand must be visible.
 */
export async function introspectToken(
  token: string,
  opts: { fresh?: boolean; resource?: string } = {}
): Promise<IntrospectionResult> {
  const resource = opts.resource ?? oauthConfig.resourceUri;
  const hash = tokenHash(token);

  const cached = opts.fresh ? undefined : cache.get(hash);
  if (cached && !isExpired(cached)) {
    // Even on a cache hit, reject if the token's actual exp has passed —
    // the cache TTL (45s) may outlive a short-lived token.
    const nowSecs = Math.floor(Date.now() / 1000);
    if (cached.result.exp < nowSecs) {
      cache.delete(hash);
      // Fall through to fresh introspection below.
    } else {
      // The same token may be presented on another path: check the audience every time.
      assertAudience(cached.audience, resource);
      return cached.result;
    }
  }

  const secret = oauthConfig.internalSecret;
  if (!secret) {
    throw Object.assign(
      new Error("POSTKING_INTERNAL_SECRET is not configured — cannot introspect tokens"),
      { status: 500 }
    );
  }

  const url = `${config.apiUrl}/api/oauth/introspect`;
  let res: Response;
  try {
    res = await apiFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-secret": secret,
      },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(INTROSPECT_TIMEOUT_MS),
    });
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    throw Object.assign(
      new Error(`Cannot reach introspection endpoint: ${cause}`),
      { status: 503 }
    );
  }

  if (!res.ok) {
    throw Object.assign(
      new Error(`Introspection endpoint returned HTTP ${res.status}`),
      // PostKing answers a bad token with 200 and active: false. Any other failure (busy, being
      // deployed, wrong secret) says nothing about the token: the client must not sign in again.
      { status: res.status === 400 ? 401 : 503 }
    );
  }

  const data = (await res.json().catch(() => null)) as IntrospectionResponse | null;
  if (typeof data?.active !== "boolean") {
    throw Object.assign(new Error("Introspection endpoint gave no usable answer"), { status: 503 });
  }

  if (!data.active) {
    throw Object.assign(new Error("Token is not active"), { status: 401 });
  }

  // Regular API keys (pk_live_*) have no audience and an optional expiry.
  // Anything not explicitly tagged "api_key" is treated as OAuth (fail closed).
  const isApiKey = data.token_type === "api_key";

  // Check expiry against wall clock
  const nowSecs = Math.floor(Date.now() / 1000);
  if (data.exp !== undefined && data.exp < nowSecs) {
    throw Object.assign(new Error("Token has expired"), { status: 401 });
  }
  if (data.exp === undefined && !isApiKey) {
    throw Object.assign(new Error("Token has no expiry"), { status: 401 });
  }

  // Audience check — fail CLOSED (RFC 8707): absent aud is a rejection, not a pass.
  // API keys are not audience-bound; they are validated server-side per request.
  const audience = isApiKey ? undefined : Array.isArray(data.aud) ? data.aud : data.aud ? [data.aud] : [];
  assertAudience(audience, resource);

  const result: IntrospectionResult = {
    sub: data.sub ?? "",
    scope: data.scope ?? "",
    brand_id: data.brand_id ?? null,
    brand_ids: data.brand_ids,
    client_id: data.client_id ?? null,
    token_type: isApiKey ? "api_key" : "oauth",
    exp: data.exp ?? Number.POSITIVE_INFINITY,
  };

  cacheSet(hash, { result, cachedAt: Date.now(), audience });
  return result;
}
