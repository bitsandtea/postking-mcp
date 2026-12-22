// In-process state for the MCP server.
// Active brand is keyed by user ID plus the connected client (OAuth client or
// API key), so it survives session re-initialization and token refreshes while
// one credential can never change another's selection.
// Falls back to session ID, then "stdio", when no user ID is available
// (stdio transport never runs introspection, so it always uses "stdio").

import { getClientContext, getSessionId, getUserId } from "./config.js";

const activeBrandIds = new Map<string, string>();

/** Simple cap so an unbounded stream of distinct keys can't grow forever. */
const MAX_ENTRIES = 5000;

/** Resolve the state key: user + client > session ID > "stdio". */
function resolveStateKey(): string {
  const userId = getUserId();
  if (userId) return JSON.stringify([userId, getClientContext()?.clientKey ?? null]);
  return getSessionId() ?? "stdio";
}

/** Whether the current token may use `id`. Always true without an allow-list. */
export async function isBrandAllowed(id: string): Promise<boolean> {
  const client = getClientContext();
  if (!client?.allowedBrandIds || client.allowedBrandIds.includes(id)) return true;
  const fresh = await client.refreshAllowedBrandIds();
  return !fresh || fresh.includes(id);
}

export function getActiveBrandId(): string | null {
  return activeBrandIds.get(resolveStateKey()) ?? null;
}

export function setActiveBrandId(id: string): void {
  const key = resolveStateKey();
  // Evict the oldest inserted entry before adding a new key past the cap.
  // Re-setting an existing key doesn't grow the map, so skip the check then.
  if (!activeBrandIds.has(key) && activeBrandIds.size >= MAX_ENTRIES) {
    const oldestKey = activeBrandIds.keys().next().value;
    if (oldestKey !== undefined) activeBrandIds.delete(oldestKey);
  }
  activeBrandIds.set(key, id);
}

export function requireBrandId(explicit?: string): string {
  const id = explicit ?? activeBrandIds.get(resolveStateKey());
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
  activeBrandIds.delete(sessionId);
}
