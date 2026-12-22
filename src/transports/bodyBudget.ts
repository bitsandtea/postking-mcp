/**
 * Bounds the request bodies held in memory across all requests of the hosted
 * server. A body is charged from the moment its bytes are expected until the
 * response is done. Requests over a limit are refused, never queued.
 */
import { BodyError } from "./body.js";

export interface BodyBudgetLimits {
  totalBytes: number;
  perUserBytes: number;
  /** A body above this size also takes a large slot. */
  largeBytes: number;
  totalLarge: number;
  perUserLarge: number;
}

const MiB = 1024 * 1024;

export const DEFAULT_BODY_BUDGET: BodyBudgetLimits = {
  totalBytes: 96 * MiB,
  perUserBytes: 40 * MiB,
  largeBytes: MiB,
  totalLarge: 6,
  perUserLarge: 2,
};

/** Raises the byte budgets when a larger per-request cap is configured, so one such body still fits. */
export function budgetForBodyLimit(maxBody: number): BodyBudgetLimits {
  return {
    ...DEFAULT_BODY_BUDGET,
    totalBytes: Math.max(DEFAULT_BODY_BUDGET.totalBytes, 2 * maxBody),
    perUserBytes: Math.max(DEFAULT_BODY_BUDGET.perUserBytes, maxBody),
  };
}

export interface BodyLease {
  /** Charges the body up to `bytes` in total; throws BodyError (429 or 503) over a limit. */
  grow(bytes: number): void;
  release(): void;
}

interface Usage {
  bytes: number;
  large: number;
}

const userBusy = () => new BodyError(429, -32000, "Too many large requests at once. Wait for one to finish, then retry.");
const serverBusy = () => new BodyError(503, -32000, "The server is busy with other uploads. Retry in a few seconds.");

export class BodyBudget {
  private readonly total: Usage = { bytes: 0, large: 0 };
  private readonly users = new Map<string, Usage>();

  constructor(private readonly limits: BodyBudgetLimits = DEFAULT_BODY_BUDGET) {}

  get heldBytes(): number {
    return this.total.bytes;
  }

  open(userKey: string): BodyLease {
    let bytes = 0;
    let large = 0;
    return {
      grow: (next) => {
        if (next <= bytes) return;
        const delta = next - bytes;
        const slot = large === 0 && next > this.limits.largeBytes ? 1 : 0;
        const user = this.users.get(userKey) ?? { bytes: 0, large: 0 };
        if (user.large + slot > this.limits.perUserLarge || user.bytes + delta > this.limits.perUserBytes) throw userBusy();
        if (this.total.large + slot > this.limits.totalLarge || this.total.bytes + delta > this.limits.totalBytes) throw serverBusy();
        user.bytes += delta;
        user.large += slot;
        this.users.set(userKey, user);
        this.total.bytes += delta;
        this.total.large += slot;
        bytes = next;
        large += slot;
      },
      release: () => {
        const user = this.users.get(userKey);
        if (user) {
          user.bytes -= bytes;
          user.large -= large;
          if (user.bytes <= 0 && user.large <= 0) this.users.delete(userKey);
        }
        this.total.bytes -= bytes;
        this.total.large -= large;
        bytes = 0;
        large = 0;
      },
    };
  }
}
