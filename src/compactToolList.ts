/**
 * Shrinks the `tools/list` result every agent loads on connect. Runs on the
 * list output only: incoming calls are still validated by the Zod schemas.
 *
 * Mirrored by `mech()` in PostKing's docs/193-mcp-trim/kit/apply.py.
 */

type Json = Record<string, unknown>;

const JSON_VALUE_TYPES = ["string", "number", "boolean", "null", "array", "object"];

/** Top-level params whose meaning the server instructions explain once for every tool. */
const EXPLAINED_IN_INSTRUCTIONS = ["brandId", "detail"];

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** True for the expanded "any JSON value" union from `jsonValue.ts`. */
function isAnyJsonValue(node: Json): boolean {
  if (!Array.isArray(node.anyOf)) return false;
  const types = new Set(node.anyOf.filter(isObject).map((branch) => branch.type));
  return JSON_VALUE_TYPES.every((t) => types.has(t));
}

/**
 * True for keywords the JSON-schema converter adds that tell a caller nothing:
 * the safe-integer bounds of every `.int()`, the string-keys rule of every
 * record, the long regex beside `format: "date-time"`, and empty descriptions.
 */
function isConverterNoise(node: Json, key: string, value: unknown): boolean {
  switch (key) {
    case "maximum":
      return value === Number.MAX_SAFE_INTEGER;
    case "minimum":
      return value === Number.MIN_SAFE_INTEGER;
    case "propertyNames":
      return isObject(value) && value.type === "string" && Object.keys(value).length === 1;
    case "pattern":
      return node.format === "date-time";
    case "description":
      return value === "";
    default:
      return false;
  }
}

/** A union of same-typed literals (`days: 7 | 28 | 90`) written as one `enum`. */
function literalUnionAsEnum(node: Json): Json {
  const { anyOf, ...rest } = node;
  if (!Array.isArray(anyOf) || anyOf.length === 0) return node;
  const type = isObject(anyOf[0]) ? anyOf[0].type : undefined;
  const isLiteral = (b: unknown): b is Json => isObject(b) && Object.keys(b).length === 2 && b.type === type && "const" in b;
  if (typeof type !== "string" || !anyOf.every(isLiteral)) return node;
  return { type, enum: anyOf.map((b) => (b as Json).const), ...rest };
}

function compactNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(compactNode);
  if (!isObject(node)) return node;
  if (isAnyJsonValue(node)) return "description" in node ? { description: node.description } : {};
  const out: Json = {};
  for (const [key, value] of Object.entries(literalUnionAsEnum(node))) {
    if (key === "$schema") continue;
    if (key === "additionalProperties" && value === false) continue;
    if (isConverterNoise(node, key, value)) continue;
    out[key] = compactNode(value);
  }
  // A passthrough object (named properties, any other key allowed) says so with `true`.
  const extra = out.additionalProperties;
  if (isObject(out.properties) && isObject(extra) && Object.keys(extra).length === 0) out.additionalProperties = true;
  return out;
}

/** Compact one tool's JSON input schema without mutating it. */
export function compactInputSchema<T>(schema: T): T {
  const out = compactNode(schema);
  if (isObject(out) && isObject(out.properties)) {
    for (const name of EXPLAINED_IN_INSTRUCTIONS) {
      const prop = out.properties[name];
      if (isObject(prop)) delete prop.description;
    }
  }
  return out as T;
}

/** Compact every tool in a `tools/list` result. */
export function compactToolList<R extends { tools: { inputSchema: unknown }[] }>(result: R): R {
  return { ...result, tools: result.tools.map((t) => ({ ...t, inputSchema: compactInputSchema(t.inputSchema) })) };
}
