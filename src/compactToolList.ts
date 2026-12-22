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

function compactNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(compactNode);
  if (!isObject(node)) return node;
  if (isAnyJsonValue(node)) return "description" in node ? { description: node.description } : {};
  const out: Json = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "$schema") continue;
    if (key === "additionalProperties" && value === false) continue;
    out[key] = compactNode(value);
  }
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
