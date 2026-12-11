import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const RESOURCE = "https://mcp.postking.app/mcp";
const nowSecs = () => Math.floor(Date.now() / 1000);

async function load() {
  vi.resetModules();
  vi.stubEnv("POSTKING_INTERNAL_SECRET", "test-secret");
  vi.stubEnv("POSTKING_RESOURCE_URI", RESOURCE);
  return (await import("../src/oauth/introspect.js")).introspectToken;
}

function stubIntrospection(body: Record<string, unknown>) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("introspectToken", () => {
  beforeEach(() => vi.unstubAllGlobals());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("accepts an api_key without aud or exp", async () => {
    const introspect = await load();
    const fetchMock = stubIntrospection({ active: true, sub: "u1", scope: "write", token_type: "api_key" });
    const r = await introspect("pk_live_a");
    expect(r.sub).toBe("u1");
    expect(r.exp).toBe(Number.POSITIVE_INFINITY);
    // cached: a second call (exp = Infinity) must not re-fetch or be rejected
    await introspect("pk_live_a");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects an api_key whose exp has passed", async () => {
    const introspect = await load();
    stubIntrospection({ active: true, sub: "u1", exp: nowSecs() - 10, token_type: "api_key" });
    await expect(introspect("pk_live_b")).rejects.toMatchObject({ status: 401 });
  });

  it("accepts an api_key with a future exp", async () => {
    const introspect = await load();
    stubIntrospection({ active: true, sub: "u1", exp: nowSecs() + 600, token_type: "api_key" });
    await expect(introspect("pk_live_c")).resolves.toMatchObject({ sub: "u1" });
  });

  it("still rejects an oauth token without aud", async () => {
    const introspect = await load();
    stubIntrospection({ active: true, sub: "u1", exp: nowSecs() + 600, token_type: "oauth" });
    await expect(introspect("oauth_a")).rejects.toMatchObject({ status: 401 });
  });

  it("still rejects an untagged token without aud or exp", async () => {
    const introspect = await load();
    stubIntrospection({ active: true, sub: "u1" });
    await expect(introspect("oauth_b")).rejects.toMatchObject({ status: 401 });
  });

  it("accepts an oauth token with the right aud", async () => {
    const introspect = await load();
    stubIntrospection({ active: true, sub: "u1", exp: nowSecs() + 600, aud: RESOURCE, token_type: "oauth" });
    await expect(introspect("oauth_c")).resolves.toMatchObject({ sub: "u1" });
  });
});
