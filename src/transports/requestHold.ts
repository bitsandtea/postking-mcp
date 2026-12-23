/**
 * Follows the tool calls one HTTP request started. What the request holds (its
 * body lease, its place in the session's running calls) is given back only once
 * the response has closed AND every handler it dispatched has settled: a client
 * that hangs up or ends its session does not stop a running tool, which still
 * holds the parsed arguments.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export class RequestHold {
  private running = 0;
  private closed = false;
  private settled = false;
  private timer: NodeJS.Timeout | undefined;
  private drainTimer: NodeJS.Timeout | undefined;
  private readonly callbacks: (() => void)[] = [];

  /** After `backstopMs` everything is given back, so a call that never settles cannot keep it for good. */
  constructor(
    backstopMs?: number,
    private readonly onExpire?: () => void,
    /** How long a client may take to read the answer once every call is done. */
    private readonly drainMs?: number
  ) {
    if (backstopMs !== undefined) this.timer = this.expireAfter(backstopMs);
  }

  private expireAfter(ms: number): NodeJS.Timeout {
    const timer = setTimeout(() => {
      this.settle();
      this.onExpire?.();
    }, ms);
    timer.unref?.();
    return timer;
  }

  get isSettled(): boolean {
    return this.settled;
  }

  onSettled(callback: () => void): void {
    if (this.settled) callback();
    else this.callbacks.push(callback);
  }

  begin(): void {
    clearTimeout(this.drainTimer);
    this.running++;
  }

  end(): void {
    this.running--;
    if (this.running === 0 && !this.closed && !this.settled && this.drainMs !== undefined) {
      this.drainTimer = this.expireAfter(this.drainMs);
    }
    this.check();
  }

  responseClosed(): void {
    this.closed = true;
    this.check();
  }

  private check(): void {
    if (this.closed && this.running === 0) this.settle();
  }

  private settle(): void {
    if (this.settled) return;
    this.settled = true;
    // The response of an expired hold may still be open; its timer is done either way.
    clearTimeout(this.timer);
    clearTimeout(this.drainTimer);
    for (const callback of this.callbacks.splice(0)) callback();
  }
}

const holds = new AsyncLocalStorage<RequestHold>();

export function runWithHold<T>(hold: RequestHold, fn: () => T): T {
  return holds.run(hold, fn);
}

type Handler = (...args: unknown[]) => unknown;

/**
 * Counts every request handler of `server` against the hold of the HTTP request
 * that dispatched it. Call once, after all tools are registered.
 */
export function trackCalls(server: McpServer): void {
  // The SDK has no hook around dispatch; an aborted call sends nothing, so only the handler shows when it ends.
  const handlers = (server.server as unknown as { _requestHandlers?: unknown })._requestHandlers;
  if (!(handlers instanceof Map)) throw new Error("Cannot track tool calls with this version of the MCP library");
  for (const [method, handler] of handlers as Map<string, Handler>) {
    handlers.set(method, async (...args: unknown[]) => {
      const hold = holds.getStore();
      hold?.begin();
      try {
        return await handler(...args);
      } finally {
        hold?.end();
      }
    });
  }
}
