/**
 * Minimal structured logger. All output goes to process.stderr so it never
 * contaminates the JSON-RPC protocol channel on the stdio transport.
 *
 * Log format: [<ISO-timestamp>] [<scope>] <msg>[ <truncated-json>]\n
 */

export function summarize(value: unknown, max = 600): string {
  let s: string;
  try {
    s = JSON.stringify(value);
  } catch {
    s = String(value);
  }
  if (s.length <= max) return s;
  const over = s.length - max;
  return s.slice(0, max) + `…(+${over})`;
}

// Keys whose values are secrets. "keyword"/"keywords" contain "key" but are ordinary content.
const SENSITIVE_KEY = /key|secret|token|password|passwd|authorization|credential|cookie|bearer/i;
const MAX_REDACT_DEPTH = 8;

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key) && !/keyword/i.test(key);
}

function redactDeep(value: unknown, summarizeLong: boolean, depth: number): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (depth >= MAX_REDACT_DEPTH) return "[truncated]";
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, summarizeLong, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(key)) {
      out[key] = "[redacted]";
    } else if (summarizeLong && typeof v === "string" && v.length > 200) {
      out[key] = /base64/i.test(key) ? `<base64: ${v.length} chars>` : `<string: ${v.length} chars>`;
    } else {
      out[key] = redactDeep(v, summarizeLong, depth + 1);
    }
  }
  return out;
}

/**
 * Copy of `value` that is safe to log: values under sensitive keys (at any
 * depth, in objects and arrays) become "[redacted]" and long strings are
 * summarised. Never mutates the input.
 */
export function redactForLog(value: unknown): unknown {
  return redactDeep(value, true, 0);
}

/** Like redactForLog but keeps long strings (error messages) intact. */
export function redactSecrets(value: unknown): unknown {
  return redactDeep(value, false, 0);
}

export function log(scope: string, msg: string, data?: unknown): void {
  const ts = new Date().toISOString();
  let line = `[${ts}] [${scope}] ${msg}`;
  if (data !== undefined) {
    line += " " + summarize(redactSecrets(data));
  }
  process.stderr.write(line + "\n");
}
