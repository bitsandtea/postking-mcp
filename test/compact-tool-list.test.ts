import { describe, expect, it } from "vitest";
import { z } from "zod";
import { compactInputSchema, compactToolList } from "../src/compactToolList.js";
import { buildJsonValue } from "../src/jsonValue.js";
import { createServer } from "../src/server.js";

const anyJson = {
  anyOf: [
    { type: "string" },
    { type: "number" },
    { type: "boolean" },
    { type: "null" },
    { type: "array", items: { type: "string" } },
    { type: "object", additionalProperties: {} },
  ],
};

describe("compactInputSchema", () => {
  it("strips $schema and additionalProperties:false at every level, and nothing else", () => {
    const input = {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      additionalProperties: false,
      required: ["a"],
      properties: {
        a: { type: "array", items: { type: "object", additionalProperties: false, properties: { b: { type: "string", enum: ["x"], default: "x" } } } },
        c: { type: "object", additionalProperties: { type: "number" } },
      },
    };
    expect(compactInputSchema(input)).toEqual({
      type: "object",
      required: ["a"],
      properties: {
        a: { type: "array", items: { type: "object", properties: { b: { type: "string", enum: ["x"], default: "x" } } } },
        c: { type: "object", additionalProperties: { type: "number" } },
      },
    });
  });

  it("collapses the any-JSON-value union, keeping its description", () => {
    const out = compactInputSchema({
      type: "object",
      properties: { value: { ...anyJson, description: "New value" }, map: { type: "object", additionalProperties: anyJson } },
    });
    expect(out.properties).toEqual({ value: { description: "New value" }, map: { type: "object", additionalProperties: {} } });
  });

  it("leaves narrower unions alone", () => {
    const union = { anyOf: [{ type: "string" }, { type: "null" }] };
    expect(compactInputSchema({ type: "object", properties: { u: union } }).properties.u).toEqual(union);
  });

  it("drops brandId/detail descriptions at the top level only", () => {
    const text = { type: "string", description: "text" };
    const out = compactInputSchema({
      type: "object",
      properties: { brandId: text, detail: text, other: { type: "object", properties: { detail: text } } },
    });
    expect(out.properties).toEqual({
      brandId: { type: "string" },
      detail: { type: "string" },
      other: { type: "object", properties: { detail: text } },
    });
  });

  it("does not mutate its input", () => {
    const input = { $schema: "x", type: "object", properties: { brandId: { type: "string", description: "d" } } };
    const copy = structuredClone(input);
    compactToolList({ tools: [{ inputSchema: input }] });
    expect(input).toEqual(copy);
  });
});

describe("served list only", () => {
  it("leaves call validation to the untouched Zod schemas", () => {
    // Same schema the write tools use: collapsed in the list, still checked on a call.
    expect(z.record(z.string(), buildJsonValue()).safeParse({ a: () => 1 }).success).toBe(false);
    const registered = (createServer() as any)._registeredTools;
    expect(registered.set_active_brand.inputSchema.safeParse({}).success).toBe(false);
    expect(registered.get_job.inputSchema.shape.detail.description).toContain("Verbosity");
  });
});
