/**
 * Bounded request-body reader for the hosted HTTP transport.
 *
 * The body is capped while it streams (never buffered past the limit), and a
 * declared Content-Length over the limit is refused before reading a byte.
 *
 * Limit: 16 MiB. The largest legitimate single request is `upload_asset` with
 * `fileBase64` for a 10 MB image (the API's own cap): 10 MiB as base64 is
 * ~14.0 MB of JSON, and pasted HTML for import_landing_page_html /
 * import_side_page_html is far smaller. Chunked uploads send ~16 KB per
 * request; bundle and CSV/URL imports send URL manifests only (<100 KB).
 * Override with POSTKING_MCP_MAX_BODY_BYTES.
 *
 * A body is charged to the shared budget only for bytes that have arrived, and
 * it must keep arriving: a silent or too slow upload is refused with 408.
 */
import type http from "node:http";
import type { BodyLease } from "./bodyBudget.js";
import { GrowingBuffer } from "../growingBuffer.js";

export const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;
/** JSON-RPC batches are not used by MCP clients in practice; cap them anyway. */
export const MAX_BATCH_LENGTH = 20;

export interface BodyDeadlines {
  /** Longest silence between two chunks. */
  idleMs: number;
  /** Longest time for the whole body. */
  totalMs: number;
}

/** 16 MiB in 120 s needs about 1.1 Mbit/s; slower clients can use the chunked upload tools. */
export const DEFAULT_BODY_DEADLINES: BodyDeadlines = { idleMs: 20_000, totalMs: 120_000 };

export function maxBodyBytes(): number {
  const n = Number(process.env.POSTKING_MCP_MAX_BODY_BYTES);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_BODY_BYTES;
}

export class BodyError extends Error {
  constructor(
    readonly status: number,
    readonly rpcCode: number,
    message: string
  ) {
    super(message);
    this.name = "BodyError";
  }
}

function tooLarge(limit: number): BodyError {
  return new BodyError(413, -32600, `Request body too large (limit ${limit} bytes)`);
}

/** Refuses a request whose declared Content-Length is already over the limit. */
export function assertContentLength(req: http.IncomingMessage, limit = maxBodyBytes()): void {
  const raw = req.headers["content-length"];
  if (raw === undefined) return;
  const declared = Number(raw);
  if (!Number.isFinite(declared) || declared < 0) throw new BodyError(400, -32600, "Invalid Content-Length");
  if (declared > limit) throw tooLarge(limit);
}

/** Rejects a JSON-RPC batch with more than MAX_BATCH_LENGTH messages. */
export function assertBatchSize(parsed: unknown): void {
  if (Array.isArray(parsed) && parsed.length > MAX_BATCH_LENGTH) {
    throw new BodyError(400, -32600, `JSON-RPC batch too large (max ${MAX_BATCH_LENGTH} messages)`);
  }
}

/**
 * Reads and parses a JSON body, counting actual bytes as they arrive. On
 * overflow the stream is paused (not drained) and a 413 BodyError is thrown;
 * the caller answers, closes the connection, and drops the socket.
 */
export function readJsonBody(
  req: http.IncomingMessage,
  limit = maxBodyBytes(),
  lease?: BodyLease,
  deadlines: BodyDeadlines = DEFAULT_BODY_DEADLINES
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    try {
      assertContentLength(req, limit);
    } catch (err) {
      reject(err);
      return;
    }
    const collected = new GrowingBuffer(limit);
    let settled = false;

    const tooSlow = () => fail(new BodyError(408, -32600, "Request body was not received in time. Retry, or send it in smaller parts."));
    const totalTimer = setTimeout(tooSlow, deadlines.totalMs);
    let idleTimer = setTimeout(tooSlow, deadlines.idleMs);

    const cleanup = () => {
      clearTimeout(totalTimer);
      clearTimeout(idleTimer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      req.pause();
      reject(err);
    };
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      const total = collected.length + buf.length;
      if (total > limit) {
        fail(tooLarge(limit));
        return;
      }
      try {
        lease?.grow(total);
      } catch (err) {
        fail(err as Error);
        return;
      }
      collected.append(buf);
      clearTimeout(idleTimer);
      idleTimer = setTimeout(tooSlow, deadlines.idleMs);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!collected.length) return resolve(undefined);
      try {
        const parsed: unknown = JSON.parse(collected.bytes().toString("utf8"));
        assertBatchSize(parsed);
        resolve(parsed);
      } catch (err) {
        reject(err instanceof BodyError ? err : new BodyError(400, -32700, "Parse error: body is not valid JSON"));
      }
    };
    const onError = (err: Error) => fail(err);
    const onAborted = () => fail(new BodyError(400, -32600, "Request aborted"));

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

/** Sends the JSON-RPC style error for a BodyError and closes the connection. */
export function sendBodyError(res: http.ServerResponse, req: http.IncomingMessage, err: BodyError): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(err.status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    connection: "close",
    ...(err.status === 429 || err.status === 503 ? { "retry-after": "5" } : {}),
  });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: err.rpcCode, message: err.message }, id: null }));
  // Stop an oversized upload instead of letting the client keep sending.
  res.once("finish", () => req.socket.destroy());
}
