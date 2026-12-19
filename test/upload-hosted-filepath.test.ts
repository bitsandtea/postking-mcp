import { test } from "node:test";
import assert from "node:assert/strict";
import { getTransport } from "../src/config.js";
import { registerVisualTools } from "../src/tools/visuals.js";

function uploadTool(transport: string) {
  process.env.POSTKING_MCP_TRANSPORT = transport;
  let found: { schema: Record<string, unknown>; handler: (a: unknown) => Promise<{ isError?: boolean; content: { text: string }[] }> } | undefined;
  const server = {
    tool: (name: string, _d: string, schema: never, handler: never) => {
      if (name === "upload_asset") found = { schema, handler };
    },
  };
  registerVisualTools(server as never);
  return found!;
}

for (const mode of ["http", "HTTP"]) {
  test(`hosted (${mode}) upload_asset neither advertises nor reads filePath`, async () => {
    const t = uploadTool(mode);
    assert.equal(getTransport(), "http");
    assert.equal("filePath" in t.schema, false);
    const res = await t.handler({ filePath: "/etc/hosts", brandId: "b1" });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /not available on the hosted server/);
  });
}

test("local stdio upload_asset keeps filePath", () => {
  assert.equal("filePath" in uploadTool("stdio").schema, true);
});
