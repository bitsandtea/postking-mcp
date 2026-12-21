/**
 * Session bookkeeping for the hosted HTTP transport: per-user and global caps
 * with idle expiry.
 *
 * Rules:
 *  - A session idle longer than `idleMs` (and with no request in flight) is
 *    expired.
 *  - At the per-user cap, the user may reclaim only THEIR OWN least-recently
 *    used session, and only once it has been idle for `reclaimIdleMs`;
 *    otherwise the new session is refused.
 *  - At the global cap new sessions are refused. Nobody's live session is ever
 *    evicted to make room for another user.
 */
export interface SessionLimits {
  perUser: number;
  global: number;
  /** Sessions with no request for this long are expired. */
  idleMs: number;
  /** At the per-user cap, the user's own sessions idle this long may be reclaimed. */
  reclaimIdleMs: number;
}

export const DEFAULT_SESSION_LIMITS: SessionLimits = {
  perUser: 25,
  global: 1000,
  idleMs: 30 * 60 * 1000,
  reclaimIdleMs: 5 * 60 * 1000,
};

export interface TrackedSession {
  userId: string | null;
  lastActivity: number;
  /** Requests currently being handled; a session with any is never expired. */
  inFlight: number;
}

export type Admission<T> =
  | { ok: true; evicted: T[] }
  | { ok: false; reason: "user_limit" | "global_limit"; message: string; evicted: T[] };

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

  /**
   * Decides whether `userId` may open a new session. Synchronous so two
   * concurrent requests cannot both pass the check. Returned `evicted`
   * sessions (idle ones, plus at most one of the user's own) are already
   * removed from the table; the caller closes them.
   */
  admit(userId: string | null, now = Date.now()): Admission<T> {
    const evicted = this.expireIdle(now);

    if (this.map.size >= this.limits.global) {
      return {
        ok: false,
        reason: "global_limit",
        message: "The server has reached its session limit. Try again in a few minutes.",
        evicted,
      };
    }

    if (this.countForUser(userId) >= this.limits.perUser) {
      let oldestId: string | undefined;
      let oldest: T | undefined;
      for (const [id, e] of this.map) {
        if (e.userId !== userId || e.inFlight > 0) continue;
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
          reason: "user_limit",
          message: `You already have ${this.limits.perUser} open sessions. Close an unused MCP connection or wait a few minutes, then retry.`,
          evicted,
        };
      }
    }
    return { ok: true, evicted };
  }
}
