/**
 * Session bookkeeping for the hosted HTTP transport: per-client, per-user and
 * global caps with idle expiry. A "client" is one OAuth client or API key.
 *
 * Rules:
 *  - A session idle longer than `idleMs` (and with no request in flight) is
 *    expired.
 *  - A session with a call in flight is never expired or reclaimed. One that
 *    only has a stream open counts as idle for reclaiming, and goes last.
 *  - At the per-client or per-user cap, a client reclaims ITS OWN least
 *    recently used idle session (idle for at least `reclaimIdleMs`); only when
 *    all are busy is the new session refused. The per-client cap is lower, so
 *    one credential cannot fill the user's slots.
 *  - The last `reserve` slots of the global cap are for users who hold no
 *    session. A user with sessions replaces one of their own there. At the
 *    global cap, a user with none takes an idle slot from whoever holds the
 *    most (never someone's only session).
 */
export interface SessionLimits {
  perUser: number;
  perClient: number;
  global: number;
  /** Part of `global` kept for users who hold no session. */
  reserve?: number;
  /** Sessions with no request for this long are expired. */
  idleMs: number;
  /** A user's own session must be unused this long before it is reclaimed. */
  reclaimIdleMs: number;
}

export const DEFAULT_SESSION_LIMITS: SessionLimits = {
  perUser: 25,
  perClient: 20,
  // A session holds about 6.5 MB, so this is roughly 1.6 GB of heap.
  global: 250,
  reserve: 25,
  idleMs: 30 * 60 * 1000,
  // Clients that reconnect leave sessions behind; they replace those instead of being refused.
  reclaimIdleMs: 0,
};

/** Default limits, with the global cap adjustable to the host's memory. */
export function sessionLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): SessionLimits {
  const n = Number(env.POSTKING_MCP_MAX_SESSIONS);
  return Number.isInteger(n) && n > 0
    ? { ...DEFAULT_SESSION_LIMITS, global: n, reserve: Math.min(DEFAULT_SESSION_LIMITS.reserve ?? 0, Math.floor(n / 10)) }
    : DEFAULT_SESSION_LIMITS;
}

export interface TrackedSession {
  userId: string | null;
  clientKey?: string | null;
  lastActivity: number;
  /** Requests currently being handled; a session with any is never expired. */
  inFlight: number;
  /** Those of them that are calls, not open streams. All count as calls when absent. */
  calls?: number;
}

export type Admission<T> =
  | { ok: true; evicted: T[] }
  | { ok: false; reason: "client_limit" | "user_limit" | "global_limit"; message: string; evicted: T[] };

export class SessionTable<T extends TrackedSession> {
  private readonly map = new Map<string, T>();

  constructor(private readonly limits: SessionLimits = DEFAULT_SESSION_LIMITS) {}

  get size(): number {
    return this.map.size;
  }
  get(id: string): T | undefined {
    return this.map.get(id);
  }
  set(id: string, entry: T): void {
    this.map.set(id, entry);
  }
  delete(id: string): boolean {
    return this.map.delete(id);
  }
  countForUser(userId: string | null): number {
    let n = 0;
    for (const e of this.map.values()) if (e.userId === userId) n++;
    return n;
  }

  /** Removes and returns every idle-expired session (caller closes them). */
  expireIdle(now = Date.now()): T[] {
    const expired: T[] = [];
    for (const [id, e] of this.map) {
      if (e.inFlight === 0 && now - e.lastActivity > this.limits.idleMs) {
        this.map.delete(id);
        expired.push(e);
      }
    }
    return expired;
  }

  countForClient(userId: string | null, clientKey: string | null): number {
    let n = 0;
    for (const e of this.map.values()) if (e.userId === userId && (e.clientKey ?? null) === clientKey) n++;
    return n;
  }

  /** The session to give up among those `matches` accepts: no call running, streamless first, then least recent. */
  private idlest(matches: (e: T) => boolean, now: number, minIdleMs: number): [string, T] | undefined {
    let found: [string, T] | undefined;
    for (const [id, e] of this.map) {
      if ((e.calls ?? e.inFlight) > 0 || now - e.lastActivity < minIdleMs || !matches(e)) continue;
      const best = found?.[1];
      const streamless = e.inFlight === 0;
      if (!best || (streamless === (best.inFlight === 0) ? e.lastActivity < best.lastActivity : streamless)) {
        found = [id, e];
      }
    }
    return found;
  }

  /** An idle session of whoever holds the most, never of someone holding only one. */
  private fromHeaviest(now: number): [string, T] | undefined {
    const counts = new Map<string | null, number>();
    for (const e of this.map.values()) counts.set(e.userId, (counts.get(e.userId) ?? 0) + 1);
    for (const [userId, count] of [...counts].sort((a, b) => b[1] - a[1])) {
      if (count < 2) return undefined;
      const found = this.idlest((e) => e.userId === userId, now, 0);
      if (found) return found;
    }
    return undefined;
  }

  /**
   * Decides whether `userId` may open a new session. Synchronous so two
   * concurrent requests cannot both pass the check. Returned `evicted`
   * sessions (expired ones, plus at most one reclaimed) are already removed
   * from the table; the caller closes them.
   */
  admit(userId: string | null, now = Date.now(), clientKey: string | null = null): Admission<T> {
    const evicted = this.expireIdle(now);
    const own = (e: T) => e.userId === userId && (e.clientKey ?? null) === clientKey;
    const give = ([id, session]: [string, T]): Admission<T> => {
      this.map.delete(id);
      evicted.push(session);
      return { ok: true, evicted };
    };

    const atClientLimit = this.countForClient(userId, clientKey) >= this.limits.perClient;
    if (atClientLimit || this.countForUser(userId) >= this.limits.perUser) {
      const victim = this.idlest(own, now, this.limits.reclaimIdleMs);
      if (victim) return give(victim);
      return {
        ok: false,
        reason: atClientLimit ? "client_limit" : "user_limit",
        message: `You already have ${atClientLimit ? this.limits.perClient : this.limits.perUser} open sessions. Close an unused MCP connection or wait a few minutes, then retry.`,
        evicted,
      };
    }

    const holdsNone = this.countForUser(userId) === 0;
    const ceiling = this.limits.global - (holdsNone ? 0 : (this.limits.reserve ?? 0));
    if (this.map.size >= ceiling) {
      const victim = holdsNone ? this.fromHeaviest(now) : this.idlest(own, now, this.limits.reclaimIdleMs);
      if (victim) return give(victim);
      return {
        ok: false,
        reason: "global_limit",
        message: "The server has reached its session limit. Try again in a few minutes.",
        evicted,
      };
    }
    return { ok: true, evicted };
  }
}
