import { config, oauthConfig, getResponseCharge, getTokenWithSource, notLoggedInMessage } from "./config.js";
import { PendingEmailConfirmation, isPendingAccepted } from "./pendingConfirmation.js";
import { deleteToken } from "./auth.js";
import { apiFetch } from "./apiFetch.js";
import { log } from "./log.js";
import { insufficientCreditsCostLine } from "./credits-message.js";
import { assertSafeApiPath, type ApiPath } from "./apiPath.js";

export interface AgentCreditPack {
  sku: string;
  priceUsd: number;
  credits: number;
}

export interface AgentErrorEnvelope {
  code?: string;
  message?: string;
  /**
   * Machine-readable sub-reason for the error, e.g. "key_invalid" for a
   * revoked/expired/malformed API key on a 401. Optional because older
   * server versions don't emit it — callers should fall back to matching
   * on `message` when absent.
   */
  reason?: string;
  docsUrl?: string;
  retryable?: boolean;
  checkoutUrl?: string;
  packs?: AgentCreditPack[];
  topupEndpoint?: string;
  subscribeEndpoint?: string;
  /**
   * Free-form machine-readable payload attached to specific error codes, e.g.
   * `{ baseVersionId, currentVersionId }` on a `STALE_SESSION` 409.
   */
  details?: Record<string, unknown>;
}

/**
 * Rich API error that preserves the full agent error envelope returned by
 * `/api/agent/v1/*` (see docs/43-agentic/02-imp-plan.md §0.1). Mirrors the
 * shape used by `postking-cli/src/client.ts`.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly reason?: string;
  readonly docsUrl?: string;
  readonly retryable?: boolean;
  readonly checkoutUrl?: string;
  readonly packs?: AgentCreditPack[];
  readonly topupEndpoint?: string;
  readonly subscribeEndpoint?: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, message: string, envelope?: AgentErrorEnvelope) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = envelope?.code;
    this.reason = envelope?.reason;
    this.docsUrl = envelope?.docsUrl;
    this.retryable = envelope?.retryable;
    this.checkoutUrl = envelope?.checkoutUrl;
    this.packs = envelope?.packs;
    this.topupEndpoint = envelope?.topupEndpoint;
    this.subscribeEndpoint = envelope?.subscribeEndpoint;
    this.details = envelope?.details;
  }
}

/** Resolved auth token + its source (file/env/oauth) — shared by JSON and multipart requests. */
function requireToken(): { token: string; source: string } {
  const tokenResult = getTokenWithSource();
  if (!tokenResult) {
    throw new Error(notLoggedInMessage());
  }
  return tokenResult;
}

async function doFetch(
  method: string,
  path: string,
  headers: Record<string, string>,
  body: BodyInit | undefined,
  start: number
): Promise<Response> {
  // Last line of defence for every request (JSON and multipart): the path must stay under the allowed API prefixes.
  assertSafeApiPath(path);
  const url = `${config.apiUrl}${path}`;
  try {
    return await apiFetch(url, { method, headers, ...(body !== undefined ? { body } : {}) });
  } catch (err) {
    const ms = Date.now() - start;
    const cause = err instanceof Error
      ? `${err.message}${err.cause ? ` (cause: ${String(err.cause)})` : ""}`
      : String(err);
    log("api", "✗ " + method + " " + path + " network error (" + ms + "ms)", { error: cause });
    throw new Error(`Cannot reach PostKing at ${url}: ${cause}`);
  }
}

/** Well above the largest real answer, a raw-HTML landing page export of a few MB. */
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/** Reads and parses a JSON answer, counting the bytes as they arrive. */
export async function readJson(res: Response, limit = MAX_RESPONSE_BYTES): Promise<unknown> {
  if (!res.body) return res.json();
  const charge = getResponseCharge();
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        throw new ApiError(413, "PostKing's answer is too large to return here. Ask for fewer items or a shorter detail level.");
      }
      charge?.(value.byteLength);
      parts.push(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
  return JSON.parse(new TextDecoder().decode(Buffer.concat(parts)));
}

async function handleResponse<T>(
  res: Response,
  method: string,
  path: string,
  start: number,
  source: string
): Promise<T> {
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    let envelope: AgentErrorEnvelope | undefined;
    try {
      const json = (await readJson(res)) as
        | { error?: AgentErrorEnvelope | string; message?: string }
        | undefined;
      if (json && typeof json.error === "object" && json.error !== null) {
        envelope = json.error;
        message = envelope.message ?? message;
      } else if (typeof json?.error === "string") {
        message = json.error;
      } else if (typeof json?.message === "string") {
        message = json.message;
      }
    } catch {
      // ignore — non-JSON body
    }

    const ms = Date.now() - start;
    log("api", "✗ " + method + " " + path + " " + res.status + " (" + ms + "ms)", { code: envelope?.code, message });

    if (res.status === 401) {
      // Prefer the explicit machine-readable `reason` the server sends for a
      // revoked/expired/malformed key; fall back to a message-text match for
      // older server versions that don't emit `reason` yet.
      const isInvalidKey =
        envelope?.code === "UNAUTHORIZED" &&
        (envelope.reason === "key_invalid" || /invalid|revoked/i.test(envelope.message ?? ""));

      if (source === "file") {
        if (isInvalidKey) {
          deleteToken();
          throw new ApiError(
            401,
            "Your PostKing session was revoked or expired. Call the login_start tool to sign in again.",
            envelope
          );
        }
        throw new ApiError(
          401,
          `401 Unauthorized on ${method} ${path}` +
            (envelope?.code ? ` [${envelope.code}]` : "") +
            (envelope?.message ? `: ${envelope.message}` : "") +
            " — your saved credential was NOT cleared (this may be a per-route issue, not a bad key).",
          envelope
        );
      }
      throw new ApiError(
        401,
        envelope?.message ??
          (source === "env"
            ? "Invalid POSTKING_API_TOKEN. Check your environment variable."
            : "Not authenticated."),
        envelope
      );
    }
    if (res.status === 402) {
      if (envelope?.code === "INSUFFICIENT_CREDITS") {
        let richMessage: string;
        const costLine = insufficientCreditsCostLine(envelope.details);
        if (envelope.packs && envelope.packs.length > 0) {
          const packLines = envelope.packs
            .map((p) => `  • ${p.sku}: $${p.priceUsd} → ${p.credits} credits`)
            .join("\n");
          richMessage = [
            "Out of credits — credits refill with subscription or can be topped up via billing_topup.",
            "",
            "Available credit packs:",
            packLines,
            "",
            "AGENT INSTRUCTION: Present these packs to the USER and ask which one they want to purchase.",
            "Do NOT choose a pack on the user's behalf.",
            "Only AFTER the user explicitly picks a pack, call billing_topup with that packSku to get a Stripe checkout link.",
            "Hand the checkout link to the user — they must complete payment in their browser.",
            "Alternatively, show subscription options via billing_list_tiers / billing_subscribe.",
          ].join("\n");
        } else {
          richMessage = [
            "Out of credits — credits refill with subscription or can be topped up via billing_topup.",
            "",
            "AGENT INSTRUCTION: Call billing_list_packs to retrieve available credit packs,",
            "then present them to the USER and ask which one they want to purchase.",
            "Do NOT choose a pack on the user's behalf.",
            "Only AFTER the user explicitly picks a pack, call billing_topup with that packSku to get a Stripe checkout link.",
            "Alternatively, show subscription options via billing_list_tiers / billing_subscribe.",
          ].join("\n");
        }
        throw new ApiError(402, costLine ? `${costLine}\n\n${richMessage}` : richMessage, envelope);
      }
      if (
        envelope?.code === "TRIAL_EXPIRED" ||
        envelope?.code === "SUBSCRIPTION_REQUIRED"
      ) {
        const richMessage = envelope.checkoutUrl
          ? [
              message,
              "",
              "AGENT INSTRUCTION: Share this upgrade link with the user so they can complete payment in their browser:",
              envelope.checkoutUrl,
            ].join("\n")
          : message;
        throw new ApiError(402, richMessage, envelope);
      }
      throw new ApiError(402, `Insufficient credits: ${message}`, envelope);
    }
    if (res.status === 403) {
      throw new ApiError(403, `Access denied: ${message}`, envelope);
    }
    if (res.status === 404) {
      throw new ApiError(404, `Not found: ${message}`, envelope);
    }
    throw new ApiError(res.status, message, envelope);
  }

  const ms = Date.now() - start;
  log("api", "← " + method + " " + path + " " + res.status + " (" + ms + "ms)");

  if (res.status === 204) return {} as T;
  const data = await readJson(res);
  if (res.status === 202 && isPendingAccepted(data)) {
    // Email-confirmed delete: nothing deleted yet. Surfaced as a normal tool
    // result by the wrapper in server.ts, never as an error.
    throw new PendingEmailConfirmation(data);
  }
  return data as T;
}

/** Per-request options; `headers` are merged over the defaults (e.g. `Idempotency-Key`). */
export interface RequestOptions {
  headers?: Record<string, string>;
}

/** True for a dropped/unreachable connection (no HTTP answer), the only failure safe to retry blindly with the same idempotency key. */
export function isNetworkError(err: unknown): boolean {
  return err instanceof Error && !(err instanceof ApiError) && err.message.startsWith("Cannot reach PostKing");
}

async function request<T>(
  method: string,
  path: ApiPath,
  body?: unknown,
  opts?: RequestOptions
): Promise<T> {
  assertSafeApiPath(path);
  const { token, source } = requireToken();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
    ...(opts?.headers ?? {}),
  };
  if (oauthConfig.internalSecret) {
    headers["x-internal-secret"] = oauthConfig.internalSecret;
  }

  const start = Date.now();
  log("api", "→ " + method + " " + path, { source });

  const res = await doFetch(method, path, headers, body !== undefined ? JSON.stringify(body) : undefined, start);
  return handleResponse<T>(res, method, path, start, source);
}

/**
 * Same auth/error handling as `request`, but sends a `multipart/form-data`
 * body (native `FormData`) instead of JSON — used for
 * `import_landing_page_bundle`'s forward-to-agent-v1 call. Deliberately does
 * NOT set a `Content-Type` header: the platform `fetch` implementation
 * (undici, on Node >=18) sets the correct `multipart/form-data; boundary=...`
 * header itself when the body is a `FormData` instance.
 */
async function requestMultipart<T>(
  method: string,
  path: ApiPath,
  form: FormData
): Promise<T> {
  assertSafeApiPath(path);
  const { token, source } = requireToken();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  if (oauthConfig.internalSecret) {
    headers["x-internal-secret"] = oauthConfig.internalSecret;
  }

  const start = Date.now();
  log("api", "→ " + method + " " + path, { source });

  const res = await doFetch(method, path, headers, form, start);
  return handleResponse<T>(res, method, path, start, source);
}

export const api = {
  get: <T>(path: ApiPath) => request<T>("GET", path),
  post: <T>(path: ApiPath, body?: unknown, opts?: RequestOptions) => request<T>("POST", path, body, opts),
  put: <T>(path: ApiPath, body?: unknown) => request<T>("PUT", path, body),
  patch: <T>(path: ApiPath, body?: unknown) => request<T>("PATCH", path, body),
  delete: <T>(path: ApiPath) => request<T>("DELETE", path),
  postMultipart: <T>(path: ApiPath, form: FormData) => requestMultipart<T>("POST", path, form),
};
