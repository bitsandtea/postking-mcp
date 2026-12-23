// In-process state for the MCP server.
// Active brand is keyed by user ID plus the connected client (OAuth client or
// API key), so it survives session re-initialization and token refreshes while
// one credential can never change another's selection.
// Falls back to session ID, then "stdio", when no user ID is available
// (stdio transport never runs introspection, so it always uses "stdio").

import { getClientContext, getSessionId, getUserId } from "./config.js";

/** Brand ids are short URL-safe tokens; anything else is never kept in memory. */
export const MAX_BRAND_ID_LENGTH = 128;
export const BRAND_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export function isBrandId(id: string): boolean {
  return id.length <= MAX_BRAND_ID_LENGTH && BRAND_ID_PATTERN.test(id);
}

/** A user's selections past this replace that user's own oldest one. */
export const MAX_SELECTIONS_PER_USER = 50;
/** In all. When full, no one's selection is dropped to make room for another user. */
export const MAX_SELECTIONS_TOTAL = 50_000;

/** Owner (user, or session without one) → client → brand, oldest selection first. */
const activeBrandIds = new Map<string, Map<string, string>>();
let selections = 0;

/** Resolve the state key: user + client > session ID > "stdio". */
function resolveStateKey(): { owner: string; client: string } {
  const userId = getUserId();
  if (userId) return { owner: JSON.stringify([userId]), client: getClientContext()?.clientKey ?? "" };
  return { owner: getSessionId() ?? "stdio", client: "" };
}

/** Whether the current token may use `id`. Always true without an allow-list. */
export async function isBrandAllowed(id: string): Promise<boolean> {
  const client = getClientContext();
  if (!client?.allowedBrandIds || client.allowedBrandIds.includes(id)) return true;
  const fresh = await client.refreshAllowedBrandIds();
  return !fresh || fresh.includes(id);
}

export function getActiveBrandId(): string | null {
  const { owner, client } = resolveStateKey();
  return activeBrandIds.get(owner)?.get(client) ?? null;
}

/** Remembers the selection. False when `id` is not a brand id, or there is no room for a new user. */
export function setActiveBrandId(id: string): boolean {
  if (!isBrandId(id)) return false;
  const { owner, client } = resolveStateKey();
  const mine = activeBrandIds.get(owner) ?? new Map<string, string>();
  // Re-inserting moves the entry to the newest end.
  if (mine.delete(client)) selections--;
  if (mine.size >= MAX_SELECTIONS_PER_USER || (selections >= MAX_SELECTIONS_TOTAL && mine.size > 0)) {
    mine.delete(mine.keys().next().value as string);
    selections--;
  }
  if (selections >= MAX_SELECTIONS_TOTAL) return false;
  mine.set(client, id);
  activeBrandIds.set(owner, mine);
  selections++;
  return true;
}

export function requireBrandId(explicit?: string): string {
  const id = explicit ?? getActiveBrandId();
  if (!id) {
    throw new Error(
      "No brand selected. Call list_brands to see your brands, then set_active_brand to choose one."
    );
  }
  return id;
}

/**
 * Remove state keyed by this exact session ID — the legacy/fallback path
 * (stdio, or an HTTP request that ran with no user ID). Never deletes a
 * user-keyed entry: a user's active-brand selection must survive individual
 * session closes so it's still there after the client silently re-inits.
 */
export function deleteSessionState(sessionId: string): void {
  selections -= activeBrandIds.get(sessionId)?.size ?? 0;
  activeBrandIds.delete(sessionId);
}
