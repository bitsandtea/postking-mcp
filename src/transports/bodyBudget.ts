/**
 * Bounds the request bodies held in memory across all requests of the hosted
 * server. A body is charged for the bytes that arrived until the response is
 * done. Requests over a limit are refused, never queued.
 */
import { BodyError } from "./body.js";

export interface BodyBudgetLimits {
  totalBytes: number;
  perUserBytes: number;
  /** A body above this size also takes a large slot. */
  largeBytes: number;
  totalLarge: number;
  perUserLarge: number;
  /** Bodies up to this size are ordinary calls. They are charged to a reserve of their own. */
  smallBytes: number;
  /** The part of totalBytes that only ordinary calls use, so larger bodies cannot crowd them out. */
  smallReserveBytes: number;
  /** One user's share of that reserve. */
  perUserSmallBytes: number;
}

const MiB = 1024 * 1024;

export const DEFAULT_BODY_BUDGET: BodyBudgetLimits = {
  totalBytes: 96 * MiB,
  perUserBytes: 32 * MiB,
  largeBytes: MiB,
  totalLarge: 6,
  perUserLarge: 2,
  smallBytes: 64 * 1024,
  smallReserveBytes: 16 * MiB,
  perUserSmallBytes: MiB,
};

/** Answers from PostKing held in memory until the client has taken them. One request may add up several. */
export const ANSWER_BUDGET: BodyBudgetLimits = {
  totalBytes: 208 * MiB,
  perUserBytes: 64 * MiB,
  largeBytes: MiB,
  totalLarge: 24,
  perUserLarge: 8,
  smallBytes: 64 * 1024,
  smallReserveBytes: 16 * MiB,
  perUserSmallBytes: 2 * MiB,
};

/** Raises the byte budgets when a larger per-request cap is configured, so one such body still fits. */
export function budgetForBodyLimit(maxBody: number): BodyBudgetLimits {
  return {
    ...DEFAULT_BODY_BUDGET,
    totalBytes: Math.max(DEFAULT_BODY_BUDGET.totalBytes, 2 * maxBody + DEFAULT_BODY_BUDGET.smallReserveBytes),
    perUserBytes: Math.max(DEFAULT_BODY_BUDGET.perUserBytes, maxBody),
  };
}

export interface BodyLease {
  /** Charges the body up to `bytes` in total; throws BodyError (429 or 503) over a limit. */
  grow(bytes: number): void;
  release(): void;
}

interface Usage {
  small: number;
  bytes: number;
  large: number;
}

const userBusy = () => new BodyError(429, -32000, "Too many requests at once. Wait for one to finish, then retry.");
const serverBusy = () => new BodyError(503, -32000, "The server is busy with other requests. Retry in a few seconds.");

export class BodyBudget {
  private readonly total: Usage = { small: 0, bytes: 0, large: 0 };
  private readonly users = new Map<string, Usage>();

  constructor(private readonly limits: BodyBudgetLimits = DEFAULT_BODY_BUDGET) {}

  get heldBytes(): number {
    return this.total.small + this.total.bytes;
  }

  /** What a body of `size` bytes is charged: the reserve while it is small, the shared part once it is not. */
  private chargeFor(size: number): Usage {
    if (size <= this.limits.smallBytes) return { small: size, bytes: 0, large: 0 };
    return { small: 0, bytes: size, large: size > this.limits.largeBytes ? 1 : 0 };
  }

  open(userKey: string): BodyLease {
    const { limits, total } = this;
    let held: Usage = { small: 0, bytes: 0, large: 0 };

    const move = (next: Usage) => {
      const user = this.users.get(userKey) ?? { small: 0, bytes: 0, large: 0 };
      for (const usage of [user, total]) {
        usage.small += next.small - held.small;
        usage.bytes += next.bytes - held.bytes;
        usage.large += next.large - held.large;
      }
      if (user.small + user.bytes + user.large > 0) this.users.set(userKey, user);
      else this.users.delete(userKey);
      held = next;
    };

    return {
      grow: (size) => {
        if (size <= held.small + held.bytes) return;
        const next = this.chargeFor(size);
        const user = this.users.get(userKey) ?? { small: 0, bytes: 0, large: 0 };
        const over = (usage: Usage, small: number, bytes: number, large: number) =>
          (next.small > 0 && usage.small - held.small + next.small > small) ||
          (next.bytes > 0 && usage.bytes - held.bytes + next.bytes > bytes) ||
          (next.large > held.large && usage.large + 1 > large);
        if (over(user, limits.perUserSmallBytes, limits.perUserBytes, limits.perUserLarge)) throw userBusy();
        // Every account can always send one ordinary call, however many others are busy.
        const firstSmall = next.bytes === 0 && user.small === held.small;
        if (firstSmall) return move(next);
        if (over(total, limits.smallReserveBytes, limits.totalBytes - limits.smallReserveBytes, limits.totalLarge)) throw serverBusy();
        move(next);
      },
      release: () => move({ small: 0, bytes: 0, large: 0 }),
    };
  }
}
