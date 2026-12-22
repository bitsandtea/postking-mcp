import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ApiError, api } from "../client.js";
import { requireBrandId } from "../state.js";
import { brandDashboardUrl } from "../links.js";
import { apiPath } from "../apiPath.js";

/**
 * Deep AI Dive (AI visibility probe) — the WRITE side. `search_ai_visibility`
 * (search-performance.ts) reads the results; these tools start a run, poll it,
 * and manage which topics a run asks about. All proxy
 * `/api/agent/v1/brands/{id}/search-performance/ai-visibility/{run,run-status,topics}`,
 * which wrap the dashboard routes — tier gate, monthly limit and spawn logic
 * stay server-side.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });

/** Refusal tokens the run route puts at the start of a 409 message. */
const RUN_REFUSAL_HINTS: Record<string, string> = {
  running:
    "A probe run, or the background question drafting started by ai_visibility_topic_include, is still in progress for this brand. Poll ai_visibility_run_status until it settles, then call ai_visibility_run again.",
  no_config:
    "No probe config exists yet (no topics/questions have been saved). Set up the Deep AI Dive once in the dashboard (Search performance > AI mentions), then run again.",
  monthly_limit: "This brand already used its one manual Deep AI Dive run for this calendar month. It resets next month.",
};

export function registerAiVisibilityProbeTools(server: McpServer) {
  // ── ai_visibility_run ────────────────────────────────────────────────
  server.tool(
    "ai_visibility_run",
    "Start a Deep AI Dive run: asks the enabled AI answer engines (ChatGPT, Perplexity, Google AI Overview, Claude) the saved questions for the brand's saved topics and scores mentions/citations vs competitors. Costs real money and charges credits: only call when the user clearly wants a fresh run. One manual run per calendar month per brand, one at a time; PRO or Enterprise. Needs one-time setup in the dashboard. Runs topics with selected=true (see ai_visibility_topics_list). A topic from ai_visibility_topic_add is excluded until ai_visibility_topic_include finishes drafting (response warns). Async: returns { started:true, runsStarted }; poll ai_visibility_run_status (a few minutes), then read with search_ai_visibility. Refusals are not errors: { started:false, refusal, message } = tier_upgrade_required, running, no_config or monthly_limit.",
    { brandId: brandOpt },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      try {
        const notIncluded = await customTopicsNotInRun(id);
        const data = await api.post<Record<string, unknown>>(apiPath`/api/agent/v1/brands/${id}/search-performance/ai-visibility/run`);
        return json({
          started: true,
          runsStarted: data?.runsStarted ?? null,
          ...(notIncluded.length > 0
            ? {
                warning: `These custom topics are in the menu but NOT in this run (call ai_visibility_topic_include, wait for it, then run again): ${notIncluded.join(", ")}.`,
                topicsNotInRun: notIncluded,
              }
            : {}),
          next: "Poll ai_visibility_run_status; read results with search_ai_visibility once completed.",
          dashboardUrl: brandDashboardUrl(id, "search_performance"),
        });
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          const token = Object.keys(RUN_REFUSAL_HINTS).find((t) => err.message.startsWith(`${t}:`)) ?? "refused";
          return json({ started: false, refusal: token, message: RUN_REFUSAL_HINTS[token] ?? err.message });
        }
        if (err instanceof ApiError && err.status === 403) {
          return json({
            started: false,
            refusal: "tier_upgrade_required",
            message: `${err.message} Upgrade to a Starter (PRO) or Growth (ENTERPRISE) plan to run it.`,
          });
        }
        throw err;
      }
    }
  );

  // ── ai_visibility_run_status ─────────────────────────────────────────
  server.tool(
    "ai_visibility_run_status",
    "Status of the brand's Deep AI Dive run. Free. operationStatus.status: pending | processing | completed | failed. A failed status with error starting 'No check' means idle (nothing running), not broken; other errors are real failures. Poll every 15-30s; runs usually take a few minutes and fail after 3 hours. When completed, read results with search_ai_visibility.",
    { brandId: brandOpt },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<{ operationStatus?: { status?: string; error?: string } }>(apiPath`/api/agent/v1/brands/${id}/search-performance/ai-visibility/run-status`);
      const st = data?.operationStatus;
      const idle = st?.status === "failed" && typeof st.error === "string" && st.error.startsWith("No check");
      return json({ ...data, idle, dashboardUrl: brandDashboardUrl(id, "search_performance") });
    }
  );

  // ── ai_visibility_topics_list ────────────────────────────────────────
  server.tool(
    "ai_visibility_topics_list",
    "List the brand's Deep AI Dive topics (offerings AI engines are asked about). Free, read-only; never derives new topics. Returns topics[] (id, label, description, selected; selected = will be asked next run), questionsPerTopic, runs, marketKeys, inProgress (run or topic drafting now) and lastError. Custom ids start 'custom-'. Ids feed ai_visibility_topic_include / _remove. Added topics stay selected=false until ai_visibility_topic_include drafts their questions; after calling it, poll here until selected=true.",
    { brandId: brandOpt },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<{ topics?: TopicsDto }>(apiPath`/api/agent/v1/brands/${id}/search-performance/ai-visibility/topics`);
      const busy = await busyState(id);
      return json({ ...shapeTopics(data?.topics, id), ...busy });
    }
  );

  // ── ai_visibility_topic_add ──────────────────────────────────────────
  server.tool(
    "ai_visibility_topic_add",
    `Add a custom topic (free-text offering, e.g. "Pet insurance for senior dogs") to the Deep AI Dive topic menu. Requires Starter (PRO)+. Free, instant; starts no run and drafts no questions. Max 10 custom topics per brand. Adds with selected=false, so the next run won't ask about it until you call ai_visibility_topic_include (add all topics first, then include them in one call).`,
    {
      label: z.string().min(2).max(80).describe("Topic/offering name."),
      description: z.string().max(200).optional().describe("One line on what counts as on-topic. Defaults to label."),
      brandId: brandOpt,
    },
    async ({ label, description, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<{ topics?: TopicsDto; addedTopicId?: string }>(apiPath`/api/agent/v1/brands/${id}/search-performance/ai-visibility/topics`, {
        label,
        ...(description ? { description } : {}),
      });
      return json({
        added: true,
        addedTopicId: data?.addedTopicId ?? null,
        note: "Added to the topic menu only (selected=false). Call ai_visibility_topic_include with addedTopicId to put it into the next run.",
        ...shapeTopics(data?.topics, id),
      });
    }
  );

  // ── ai_visibility_topic_include ──────────────────────────────────────
  server.tool(
    "ai_visibility_topic_include",
    "Add topics to the NEXT Deep AI Dive run: drafts questions for only these topics and appends them to the saved config. Existing topics, questions (incl. edits) and markets are untouched. Does not start a run. Costs platform LLM spend. Async: returns questionsPending:true and drafts in background (a minute or more); a run is refused as 'running' meanwhile. Poll ai_visibility_topics_list until the ids show selected=true (ai_visibility_run_status shows an error if drafting failed), then call ai_visibility_run. To add several topics: ai_visibility_topic_add each, then ONE include with all ids (a second call while drafting is refused). Requires Starter (PRO)+ and a saved config. Refusals: { included:false, refusal } = tier_upgrade_required, running, no_config (set up Deep AI Dive once in dashboard) or unknown_topic.",
    {
      topicIds: z.array(z.string().min(1)).min(1).max(10).describe("From ai_visibility_topics_list, or addedTopicId from ai_visibility_topic_add."),
      brandId: brandOpt,
    },
    async ({ topicIds, brandId }) => {
      const id = requireBrandId(brandId);
      try {
        const data = await api.post<{ started?: string[]; alreadyIncluded?: string[]; questionsPending?: boolean }>(
          apiPath`/api/agent/v1/brands/${id}/search-performance/ai-visibility/topics/include`,
          { topicIds }
        );
        return json({
          included: true,
          started: data?.started ?? [],
          alreadyIncluded: data?.alreadyIncluded ?? [],
          questionsPending: data?.questionsPending ?? false,
          next: data?.questionsPending
            ? "Poll ai_visibility_topics_list until these ids show selected=true, then call ai_visibility_run."
            : "Nothing to draft; these topics are already in the next run.",
        });
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          const token = ["no_config", "running"].find((t) => err.message.startsWith(`${t}:`)) ?? "refused";
          return json({ included: false, refusal: token, message: err.message });
        }
        if (err instanceof ApiError && err.status === 404) return json({ included: false, refusal: "unknown_topic", message: err.message });
        if (err instanceof ApiError && err.status === 403) {
          return json({ included: false, refusal: "tier_upgrade_required", message: `${err.message} Upgrade to a Starter (PRO) or Growth (ENTERPRISE) plan.` });
        }
        throw err;
      }
    }
  );

  // ── ai_visibility_topic_remove ───────────────────────────────────────
  server.tool(
    "ai_visibility_topic_remove",
    "Remove a topic from FUTURE Deep AI Dive runs. Past results, answers and citations are kept. Free, instant, starts no run. A custom topic ('custom-…') is also deleted from the menu; a derived one stays listed (selected=false) and can be re-selected in the dashboard. Returns { removed: false, message } if a run is in progress, it's the only selected topic, or topicId is unknown.",
    {
      topicId: z.string().min(1).describe("From ai_visibility_topics_list, e.g. 'custom-pet-insurance'."),
      brandId: brandOpt,
    },
    async ({ topicId, brandId }) => {
      const id = requireBrandId(brandId);
      try {
        const data = await api.delete<{ topics?: TopicsDto; removedFromRuns?: boolean; removedFromMenu?: boolean }>(
          apiPath`/api/agent/v1/brands/${id}/search-performance/ai-visibility/topics/${topicId}`
        );
        return json({
          removed: true,
          removedFromRuns: data?.removedFromRuns ?? false,
          removedFromMenu: data?.removedFromMenu ?? false,
          ...shapeTopics(data?.topics, id),
        });
      } catch (err) {
        if (err instanceof ApiError && (err.status === 409 || err.status === 404)) {
          return json({ removed: false, message: err.message });
        }
        throw err;
      }
    }
  );
}

/** Custom topics sitting in the menu that the next run will not ask about. Best effort: a failed read never blocks a run. */
async function customTopicsNotInRun(id: string): Promise<string[]> {
  try {
    const data = await api.get<{ topics?: TopicsDto }>(apiPath`/api/agent/v1/brands/${id}/search-performance/ai-visibility/topics`);
    return shapeTopics(data?.topics, id)
      .topics.filter((t) => t.custom && !t.selected)
      .map((t) => t.id);
  } catch {
    return [];
  }
}

/** Whether a probe run / topic drafting is running, and the last failure reason. Best effort. */
async function busyState(id: string): Promise<{ inProgress?: boolean; lastError?: string }> {
  try {
    const data = await api.get<{ operationStatus?: { status?: string; error?: string } }>(
      apiPath`/api/agent/v1/brands/${id}/search-performance/ai-visibility/run-status`
    );
    const st = data?.operationStatus;
    const inProgress = st?.status === "pending" || st?.status === "processing";
    const realError = st?.status === "failed" && st.error && !st.error.startsWith("No check") ? st.error : undefined;
    return { inProgress, ...(realError ? { lastError: realError } : {}) };
  } catch {
    return {};
  }
}

interface TopicsDto {
  candidates?: { id: string; label: string; description: string }[];
  selectedTopicIds?: string[];
  questionsPerTopic?: number;
  runs?: number;
  marketKeys?: string[];
}

function shapeTopics(topics: TopicsDto | undefined, brandId: string) {
  const selected = new Set(topics?.selectedTopicIds ?? []);
  return {
    topics: (topics?.candidates ?? []).map((c) => ({
      id: c.id,
      label: c.label,
      description: c.description,
      selected: selected.has(c.id),
      custom: c.id.startsWith("custom-"),
    })),
    selectedCount: selected.size,
    questionsPerTopic: topics?.questionsPerTopic ?? null,
    runs: topics?.runs ?? null,
    marketKeys: topics?.marketKeys ?? [],
    dashboardUrl: brandDashboardUrl(brandId, "search_performance"),
  };
}
