import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { requireBrandId } from "../state.js";
import { detailParam, project, type Projector } from "../detail.js";
import { brandDashboardUrl } from "../links.js";
import { languageParam } from "../languages.js";
import { apiPath } from "../apiPath.js";

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

const DayMediumConfig = z.object({
  medium: z.string().describe("Platform medium: x/twitter | linkedin | instagram | facebook | threads | blog"),
  postsPerDay: z.number().int().min(1).max(5),
  voiceProfileId: z.string().optional().nullable(),
});

const DayConfig = z.object({
  dayOfWeek: z.number().int().min(0).max(6).describe("0=Sunday … 6=Saturday"),
  mediums: z.array(DayMediumConfig),
});

export function registerWeeklyScheduleTools(server: McpServer) {
  // ── Get weekly schedule ───────────────────────────────────────────────────
  server.tool(
    "get_weekly_schedule",
    [
      "Retrieve the current weekly content schedule for the active brand.",
      "Returns enabled status, lead time, timezone, and per-day platform configs.",
      "If no schedule is configured yet, returns suggested defaults.",
      "Includes a viewInBrowser link to open the calendar page in the app.",
    ].join(" "),
    { brandId: brandOpt, detail: detailParam("full") },
    async ({ brandId, detail }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/weekly-schedule`
      );
      const proj: Projector<unknown> = {
        short: (d) => ({ enabled: (d as any).enabled }),
        medium: (d) => ({
          enabled: (d as any).enabled,
          timezone: (d as any).timezone,
          leadTimeDays: (d as any).leadTimeDays,
          activeDays: ((d as any).dayConfigs ?? []).length,
          platforms: [
            ...new Set(
              ((d as any).dayConfigs ?? []).flatMap(
                (dc: any) => dc.mediums?.map((m: any) => m.medium) ?? []
              )
            ),
          ],
        }),
      };
      const viewInBrowser = brandDashboardUrl(id, "weekly_schedule");
      return { content: [{ type: "text" as const, text: JSON.stringify({ ...(project(detail, data, proj) as Record<string, unknown>), viewInBrowser }) }] };
    }
  );

  // ── Set / upsert weekly schedule ──────────────────────────────────────────
  server.tool(
    "set_weekly_schedule",
    [
      "Create or replace the weekly content schedule for the active brand.",
      "dayConfigs: array of { dayOfWeek (0=Sun…6=Sat), mediums: [{ medium, postsPerDay }] }.",
      "Mediums: x/twitter | linkedin | instagram | facebook | threads | blog.",
      "After setting, call enable_weekly_schedule to activate it.",
    ].join(" "),
    {
      enabled: z.boolean().optional().default(true).describe("Whether the schedule is active"),
      leadTimeDays: z
        .number()
        .int()
        .min(1)
        .max(7)
        .optional()
        .default(3)
        .describe("How many days ahead to generate content (1–7)"),
      timezone: z
        .string()
        .optional()
        .default("America/New_York")
        .describe("Timezone for scheduling, e.g. 'Europe/London'"),
      voiceProfileId: z.string().optional().nullable().describe("Default voice profile ID (optional)"),
      dayConfigs: z
        .array(DayConfig)
        .describe("Array of day configs. Omit a day to have no posts that day."),
      brandId: brandOpt,
    },
    async ({ enabled, leadTimeDays, timezone, voiceProfileId, dayConfigs, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.put<unknown>(
        apiPath`/api/agent/v1/brands/${id}/weekly-schedule`,
        { enabled, leadTimeDays, timezone, voiceProfileId, dayConfigs }
      );
      const viewInBrowser = brandDashboardUrl(id, "weekly_schedule");
      return { content: [{ type: "text" as const, text: JSON.stringify({ ...(data as Record<string, unknown>), viewInBrowser }, null, 2) }] };
    }
  );

  // ── Enable schedule ───────────────────────────────────────────────────────
  server.tool(
    "enable_weekly_schedule",
    "Enable the weekly content schedule without changing its configuration. The schedule must already be created with set_weekly_schedule.",
    { brandId: brandOpt },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.patch<unknown>(
        apiPath`/api/agent/v1/brands/${id}/weekly-schedule`,
        { enabled: true }
      );
      const viewInBrowser = brandDashboardUrl(id, "weekly_schedule");
      return { content: [{ type: "text" as const, text: JSON.stringify({ ...(data as Record<string, unknown>), viewInBrowser }, null, 2) }] };
    }
  );

  // ── Disable schedule ──────────────────────────────────────────────────────
  server.tool(
    "disable_weekly_schedule",
    "Pause the weekly content schedule without deleting it. Re-enable later with enable_weekly_schedule.",
    { brandId: brandOpt },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.patch<unknown>(
        apiPath`/api/agent/v1/brands/${id}/weekly-schedule`,
        { enabled: false }
      );
      const viewInBrowser = brandDashboardUrl(id, "weekly_schedule");
      return { content: [{ type: "text" as const, text: JSON.stringify({ ...(data as Record<string, unknown>), viewInBrowser }, null, 2) }] };
    }
  );

  // ── Delete schedule ───────────────────────────────────────────────────────
  server.tool(
    "delete_weekly_schedule",
    "Permanently remove the weekly schedule for the active brand. Pass confirm: true to proceed.",
    {
      confirm: z.literal(true).describe("Must be true to confirm deletion"),
      brandId: brandOpt,
    },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      await api.delete(apiPath`/api/agent/v1/brands/${id}/weekly-schedule`);
      return {
        content: [{ type: "text" as const, text: "Weekly schedule deleted." }],
      };
    }
  );

  // ── Run schedule for a specific day ──────────────────────────────────────
  server.tool(
    "run_weekly_schedule_day",
    [
      "Trigger the smart-week content generation engine for a specific date.",
      "This immediately queues posts for that day's schedule configuration.",
      "Use YYYY-MM-DD format for the date. Returns postsCreated count.",
    ].join(" "),
    {
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format").describe("Date to run, e.g. '2026-05-01'"),
      language: languageParam("Set the brand's standing language with set_brand_content_language instead when every future generation should use it."),
      brandId: brandOpt,
    },
    async ({ date, language, brandId }) => {
      const id = requireBrandId(brandId);
      const targetDate = new Date(date).toISOString();
      const data = await api.post<any>(
        apiPath`/api/agent/v1/brands/${id}/posts/smart-week`,
        {
          targetDate,
          // Omitted when the caller said nothing, so the server can tell
          // "no override" from an explicit "en" (JSON.stringify drops undefined).
          language,
        }
      );
      const viewInBrowser = brandDashboardUrl(id, "weekly_schedule");
      return { content: [{ type: "text" as const, text: JSON.stringify({ ...data, viewInBrowser }, null, 2) }] };
    }
  );
}
