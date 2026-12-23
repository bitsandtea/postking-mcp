import { describe, expect, it } from "vitest";
import { createServer } from "../src/server.js";

/** The SDK's private argument check, run on every real call. */
interface Validator {
  _registeredTools: Record<string, unknown>;
  validateToolInput(tool: unknown, args: unknown, name: string): Promise<Record<string, unknown>>;
}
const server = createServer() as unknown as Validator;
const check = (tool: string, args: unknown) => server.validateToolInput(server._registeredTools[tool], args, tool);

describe("date and time params", () => {
  const post = (scheduledAt: string) => check("schedule_blog_article", { articleId: "a", scheduledAt });
  const created = (createdFrom: string) => check("list_posts", { createdFrom });

  it.each(["2027-03-11T09:00:00Z", "2027-03-11T09:00Z", "2027-03-11T09:00:00.123456Z"])("accepts %s", async (at) => {
    await expect(post(at)).resolves.toMatchObject({ scheduledAt: at });
  });

  it.each(["2027-03-11T09:00:00+02:00", "2027-03-11T09:00:00-0500", "2027-03-11T09:00+02:00"])(
    "takes the offset in %s only where offsets are allowed",
    async (at) => {
      await expect(created(at)).resolves.toMatchObject({ createdFrom: at });
      await expect(post(at)).rejects.toThrow("Invalid date-time at scheduledAt");
    }
  );

  it.each(["2027-03-11T09:00:00", "2027-03-11", "2027-02-30T09:00:00Z", "2027-03-11T24:00:00Z", "2027-03-11T09:00:00+24:00"])(
    "refuses %s",
    async (at) => {
      await expect(created(at)).rejects.toThrow("Invalid date-time at createdFrom");
    }
  );
});

describe("argument errors on params that take more than one shape", () => {
  it.each([
    ["generate_text", { mode: "generate", length: 19 }, /expected number to be >=20 at length/],
    ["seo_auto_assign_cta", { blogIds: [] }, /expected array to have >=1 items at blogIds/],
    ["seo_set_market_settings", { markets: [] }, /expected array to have >=1 items at markets/],
    ["blog_cta_update", { articleId: "a", ctaId: "a", anchor: { type: "after_h2", index: 1.5 } }, /index: .*expected int.* at anchor/],
  ])("%s names the limit that was broken", async (tool, args, message) => {
    await expect(check(tool, args)).rejects.toThrow(message);
  });

  it("names a missing param", async () => {
    await expect(check("set_active_brand", {})).rejects.toThrow("expected string, received undefined at brandId");
  });
});

describe("unknown keys", () => {
  it("are dropped from a plain object, kept by a passthrough one and refused by a strict one", async () => {
    await expect(check("get_job", { pollUrl: "a", extra: 1 })).resolves.not.toHaveProperty("extra");
    const rules = await check("set_social_media_rules", { platform: "linkedin", rules: { content: { extra: "kept" } } });
    expect(rules.rules).toEqual({ content: { extra: "kept" } });
    await expect(check("blog_cta_update", { articleId: "a", ctaId: "a", anchor: { type: "end", extra: 1 } })).rejects.toThrow(
      "extra"
    );
  });
});
