/**
 * How many content reads that can answer with megabytes run at once on the
 * shared server: each one holds the whole answer in memory. Calls over a limit
 * are refused, never queued. The local (stdio) server has no user id and no limit.
 */
import { getUserId } from "./config.js";

export const MAX_EXPORTS_PER_USER = 8;
export const MAX_EXPORTS_TOTAL = 32;

const running = new Map<string, number>();
let total = 0;

function busy(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

export function limitExports<A, R>(handler: (args: A) => Promise<R>) {
  return async (args: A) => {
    const user = getUserId();
    if (user === null) return handler(args);
    const mine = running.get(user) ?? 0;
    if (mine >= MAX_EXPORTS_PER_USER) {
      return busy(`You already have ${mine} exports running. Wait for one to finish, then retry.`);
    }
    if (total >= MAX_EXPORTS_TOTAL) return busy("The server is busy with other exports. Retry in a few seconds.");
    running.set(user, mine + 1);
    total++;
    try {
      return await handler(args);
    } finally {
      total--;
      const left = (running.get(user) ?? 1) - 1;
      if (left > 0) running.set(user, left);
      else running.delete(user);
    }
  };
}
