/** Input-schema pieces that several tools share. */
import { z } from "zod";

const DATE = z.regexes.date.source.slice(1, -1);
/** Hours and minutes, with optional seconds and fraction. */
const TIME = "([01]\\d|2[0-3]):[0-5]\\d(:[0-5]\\d(\\.\\d+)?)?";
/** A numeric offset, with or without the colon. */
const OFFSET = "[+-]([01]\\d|2[0-3]):?[0-5]\\d";

/**
 * ISO 8601 date and time ending in `Z`, or with `offset` also a numeric offset.
 * Seconds are optional (`2026-06-01T09:00Z`), which `z.iso.datetime()` alone refuses.
 */
export function isoDateTime({ offset = false }: { offset?: boolean } = {}) {
  const zone = offset ? `(Z|${OFFSET})` : "Z";
  return z.stringFormat("date-time", new RegExp(`^${DATE}T${TIME}${zone}$`));
}

/** Issue codes that leave the value's type in doubt, so that branch explains nothing. */
const isOtherType = (issue: z.core.$ZodIssue) =>
  issue.code === "invalid_value" ||
  issue.code === "invalid_union" ||
  (issue.code === "invalid_type" && issue.expected !== "int");

/**
 * `error` for a `z.union` of different shapes. When the value has the type of one
 * branch and breaks a limit in it, say which limit instead of "Invalid input".
 */
export const unionError: z.core.$ZodErrorMap = (issue) => {
  if (issue.code !== "invalid_union") return undefined;
  const branch = (issue.errors as z.core.$ZodIssue[][]).find((issues) => !issues.some(isOtherType));
  return branch?.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ");
};
