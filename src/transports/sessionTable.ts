/**
 * Session bookkeeping for the hosted HTTP transport: per-client, per-user and
 * global caps with idle expiry. A "client" is one OAuth client or API key.
 *
 * Rules:
 *  - A session idle longer than `idleMs` (and with no request in flight) is
 *    expired.
 *  - At the per-client or per-user cap, a client may reclaim only ITS OWN
 *    least-recently used session, and only once it has been idle for
 *    `reclaimIdleMs`; otherwise the new session is refused. The per-client cap
 *    is lower, so one credential cannot fill the user's slots.
 *  - At the global cap new sessions are refused. Nobody's live session is ever
 *    evicted to make room for another user.
 */
export interface SessionLimits {
  perUser: number;
  perClient: number;
  global: number;
  /** Sessions with no request for this long are expired. */
  idleMs: number;
  /** At the per-user cap, the user's own sessions idle this long may be reclaimed. */
  reclaimIdleMs: number;
}

export const DEFAULT_SESSION_LIMITS: SessionLimits = {
  perUser: 25,
  perClient: 20,
  // A session holds about 6.5 MB, so this is roughly 1.6 GB of heap.
  global: 250,
  idleMs: 30 * 60 * 1000,
  reclaimIdleMs: 5 * 60 * 1000,
};

/** Default limits, with the global cap adjustable to the host's memory. */
export function sessionLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): SessionLimits {
  const n = Number(env.POSTKING_MCP_MAX_SESSIONS);
  return Number.isInteger(n) && n > 0 ? { ...DEFAULT_SESSION_LIMITS, global: n } : DEFAULT_SESSION_LIMITS;
}

export interface TrackedSession {
  userId: string | null;
  clientKey?: string | null;
  lastActivity: number;
  /** Requests currently being handled; a session with any is never expired. */
  inFlight: number;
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

  /**
   * Decides whether `userId` may open a new session. Synchronous so two
   * concurrent requests cannot both pass the check. Returned `evicted`
   * sessions (idle ones, plus at most one of the user's own) are already
   * removed from the table; the caller closes them.
   */
  admit(userId: string | null, now = Date.now(), clientKey: string | null = null): Admission<T> {
    const evicted = this.expireIdle(now);

    if (this.map.size >= this.limits.global) {
      return {
        ok: false,
        reason: "global_limit",
        message: "The server has reached its session limit. Try again in a few minutes.",
        evicted,
      };
    }

    const atClientLimit = this.countForClient(userId, clientKey) >= this.limits.perClient;
    if (atClientLimit || this.countForUser(userId) >= this.limits.perUser) {
      let oldestId: string | undefined;
      let oldest: T | undefined;
      for (const [id, e] of this.map) {
        if (e.userId !== userId || (e.clientKey ?? null) !== clientKey || e.inFlight > 0) continue;
        if (!oldest || e.lastActivity < oldest.lastActivity) {
          oldest = e;
          oldestId = id;
        }
      }
      if (oldest && oldestId !== undefined && now - oldest.lastActivity >= this.limits.reclaimIdleMs) {
        this.map.delete(oldestId);
        evicted.push(oldest);
      } else {
        return {
          ok: false,
          reason: atClientLimit ? "client_limit" : "user_limit",
          message: `You already have ${atClientLimit ? this.limits.perClient : this.limits.perUser} open sessions. Close an unused MCP connection or wait a few minutes, then retry.`,
          evicted,
        };
      }
    }
    return { ok: true, evicted };
  }
}
