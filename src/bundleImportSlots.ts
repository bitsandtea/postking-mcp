/**
 * Who may run a bundle import on this (shared) server, and when.
 *
 * Each running import may buffer the whole bundle, so there is one per user and
 * a few in all. A slot is only taken for a brand the caller can reach. A user
 * whose import held its slot for long, failed or not, or whose imports time out
 * or keep failing, has to wait before the next one.
 * Calls over a limit are refused, never queued.
 */
import { api } from "./client.js";
import { apiPath } from "./apiPath.js";
import { getClientContext, getUserId } from "./config.js";
import { getActiveBrandId } from "./state.js";

export const MAX_IMPORTS_TOTAL = 3;
/** Ordinary failures that carry no wait; the next one does. */
export const FREE_FAILURES = 2;
const MINUTE = 60_000;
export const FIRST_WAIT_MS = 2 * MINUTE;
export const MAX_WAIT_MS = 15 * MINUTE;
/** An import that held its slot longer than this is followed by a wait of `WAIT_PER_HELD` times as long. */
export const FREE_HOLD_MS = MINUTE;
export const WAIT_PER_HELD = 3;
/** A user's failures are forgotten after this long without a new one. */
const FORGET_AFTER_MS = 60 * MINUTE;
const MAX_HISTORIES = 10_000;

export type ImportOutcome = "succeeded" | "timedOut";

interface History {
  failures: number;
  waits: number;
  blockedUntil: number;
  lastFailure: number;
}

const running = new Set<string>();
const histories = new Map<string, History>();

function refusalFor(user: string, now: number): string | null {
  const history = histories.get(user);
  if (history && history.blockedUntil > now) {
    const minutes = Math.ceil((history.blockedUntil - now) / MINUTE);
    return `Your recent bundle imports took long, failed or timed out. Check that every file URL answers quickly, then retry in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
  }
  if (running.has(user)) return "A bundle import is already running for your account. Wait for it to finish, then retry.";
  if (running.size >= MAX_IMPORTS_TOTAL) return "The server is busy with other bundle imports. Retry in a few minutes.";
  return null;
}

/** Notes how an import ended and how long the user has to wait before the next one. */
function recordOutcome(user: string, outcome: ImportOutcome | null, heldMs: number, now: number): void {
  let history = histories.get(user);
  if (!history || now - history.lastFailure > FORGET_AFTER_MS) history = { failures: 0, waits: 0, blockedUntil: 0, lastFailure: 0 };
  let wait = heldMs > FREE_HOLD_MS ? heldMs * WAIT_PER_HELD : 0;
  if (outcome === "succeeded") {
    history.failures = 0;
    history.waits = 0;
  } else {
    history.lastFailure = now;
    history.failures++;
    if (outcome === "timedOut" || history.failures > FREE_FAILURES) {
      wait = Math.max(wait, FIRST_WAIT_MS * 2 ** history.waits);
      history.waits++;
    }
  }
  if (wait > 0) history.blockedUntil = now + Math.min(wait, MAX_WAIT_MS);
  histories.delete(user);
  if (histories.size >= MAX_HISTORIES) histories.delete(histories.keys().next().value as string);
  histories.set(user, history);
}

const answer = (error: string, message: string) => ({
  content: [{ type: "text" as const, text: JSON.stringify({ error, message }) }],
});

/** The brand to import into, if this caller can reach it (or can reach exactly one and named none). */
async function reachableBrand(requested: string | undefined): Promise<string | null> {
  const data = await api.get<{ brands?: { id: string }[] }>(apiPath`/api/agent/v1/brands`);
  const ids = (data.brands ?? []).map((brand) => brand.id);
  if (requested !== undefined) return ids.includes(requested) ? requested : null;
  return ids.length === 1 ? ids[0] : null;
}

/**
 * Wraps the import tool's handler with the limits above. The handler calls
 * `report("succeeded")` or `report("timedOut")`; anything else is a failure.
 */
export function limitBundleImports<A extends { brandId?: string }, R>(
  handler: (args: A, report: (outcome: ImportOutcome) => void) => Promise<R>
) {
  return async (args: A) => {
    const user = getUserId() ?? getClientContext()?.clientKey ?? "local";
    const early = refusalFor(user, Date.now());
    if (early) return answer("bundle_import_busy", early);

    const brandId = await reachableBrand(args.brandId ?? getActiveBrandId() ?? undefined);
    if (brandId === null) {
      return answer("brand_not_accessible", "Pass the brandId of a brand this connection can access (see list_brands).");
    }

    // Checked again: other calls may have taken slots while the brand was looked up.
    const late = refusalFor(user, Date.now());
    if (late) return answer("bundle_import_busy", late);
    running.add(user);
    const startedAt = Date.now();
    let outcome = null as ImportOutcome | null;
    try {
      return await handler({ ...args, brandId }, (reported) => {
        outcome = reported;
      });
    } finally {
      running.delete(user);
      const now = Date.now();
      recordOutcome(user, outcome, now - startedAt, now);
    }
  };
}
