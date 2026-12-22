import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../client.js";
import { config } from "../config.js";
import { etaFor } from "../etas.js";
import { requireBrandId } from "../state.js";
import { detailParam, project, projectList, type Projector } from "../detail.js";
import { apiPath, apiQuery, pollApiPath, type ApiPath } from "../apiPath.js";

const opProjector: Projector<Record<string, unknown>> = {
  short: (op) => ({ id: op.id, kind: op.kind, state: op.state }),
  medium: (op) => ({
    id: op.id,
    kind: op.kind,
    state: op.state,
    scopeId: op.scopeId,
    progress: op.progress,
    startedAt: op.startedAt,
    finishedAt: op.finishedAt,
  }),
};

/**
 * Non-Operation pollUrls (LP generate/ai-edit status, side-page status) return
 * the legacy shape `{ operationId, status, progress?, error?, result? }` —
 * possibly nested under `operationStatus` (side-page status). Lift that into
 * the Operation shape (`state`, `errors`) so done/summary/projectors work.
 * Rows that already carry `state` pass through untouched.
 */
const LEGACY_STATUS_TO_STATE: Record<string, string> = {
  pending: "pending",
  processing: "running",
  running: "running",
  completed: "completed",
  completed_with_errors: "partially_failed",
  partially_failed: "partially_failed",
  failed: "failed",
  cancelled: "cancelled",
};

export function normalizeJobShape(raw: Record<string, unknown>): Record<string, unknown> {
  let d = raw;
  let nested = d.operationStatus;
  if (typeof nested === "string") {
    try { nested = JSON.parse(nested); } catch { nested = null; }
  }
  if (d.state === undefined && d.status === undefined && nested !== null && typeof nested === "object") {
    d = { ...(nested as Record<string, unknown>), operationId: d.operationId };
  }
  if (d.state !== undefined || typeof d.status !== "string") return d;
  const out: Record<string, unknown> = { ...d, state: LEGACY_STATUS_TO_STATE[d.status] ?? d.status };
  if (out.errors === undefined && typeof d.error === "string" && d.error) out.errors = [d.error];
  if (out.id === undefined && typeof d.operationId === "string") out.id = d.operationId;
  return out;
}

export function derivedJobFields(d: Record<string, unknown>): { done: boolean; summary: string } {
  const DONE_STATES = new Set(["completed", "failed", "partially_failed", "cancelled"]);
  const state = String(d.state ?? "");
  const done = DONE_STATES.has(state);
  let summary: string;
  if (state === "completed") {
    summary = "completed";
  } else if (state === "failed" || state === "partially_failed") {
    const errors = Array.isArray(d.errors) ? d.errors : [];
    const firstMsg = errors.length > 0
      ? (typeof errors[0] === "string" ? errors[0] : (errors[0] as Record<string, unknown>)?.message ?? "unknown error")
      : "unknown error";
    summary = `${state}: ${firstMsg}`;
  } else if (state === "cancelled") {
    summary = "cancelled";
  } else if (state === "running") {
    const pct = typeof d.progress === "number" ? `${d.progress}%` : "…";
    summary = `running — ${pct}`;
  } else {
    summary = state || "pending";
  }
  return { done, summary };
}

const jobProjector: Projector<Record<string, unknown>> = {
  short: (d) => ({ id: d.id, kind: d.kind, state: d.state, progress: d.progress, ...derivedJobFields(d) }),
  medium: (d) => {
    const rawResult = d.result;
    let resultRef: Record<string, unknown> | null = null;
    if (rawResult !== null && typeof rawResult === "object") {
      const r = rawResult as Record<string, unknown>;
      const ref: Record<string, unknown> = {};
      if ("slug" in r) ref.slug = r.slug;
      if ("articleId" in r) ref.articleId = r.articleId;
      if ("sidePageId" in r) ref.sidePageId = r.sidePageId;
      if ("operationId" in r) ref.operationId = r.operationId;
      if ("previewUrl" in r) ref.previewUrl = r.previewUrl;
      if ("liveUrl" in r) ref.liveUrl = r.liveUrl;
      resultRef = Object.keys(ref).length > 0 ? ref : null;
    }
    return {
      id: d.id,
      kind: d.kind,
      state: d.state,
      progress: d.progress,
      startedAt: d.startedAt,
      finishedAt: d.finishedAt,
      resultRef,
      ...derivedJobFields(d),
    };
  },
};

/**
 * Hard cap on how long a single `get_job` wait:true call may block, regardless
 * of what the caller passes in maxWaitSeconds. get_job is the designated poller
 * every other tool tells callers to use, so a bounded wait is fine here — but it
 * must never block past the remote gateway's own request timeout either.
 */
const GET_JOB_MAX_WAIT_SECONDS = 30;

const jobsListProjector: Projector<Record<string, unknown>> = {
  short: (j) => ({ id: j.id, kind: j.title ?? null, state: j.status ?? null }),
  medium: (j) => ({
    id: j.id,
    title: j.title,
    status: j.status,
    createdAt: j.createdAt,
    pollUrl: j.pollUrl,
    successRedirectUrl: j.successRedirectUrl ?? null,
  }),
};

export function registerJobTools(server: McpServer) {
  // ── List jobs ─────────────────────────────────────────────────────────────
  server.tool(
    "list_jobs",
    "List recent background jobs for the active brand; status pending = in flight. For a specific operation use get_job with its operationId: this list may omit a just-started one. detail: short = id, kind, state; medium = 6 key fields; full = raw.",
    {
      status: z
        .enum(["pending", "running", "completed", "failed"])
        .optional(),
      limit: z.number().int().min(1).max(100).optional().default(20),
      detail: detailParam("short"),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ status, limit, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const params = new URLSearchParams();
      if (status) params.set("status", status);
      if (limit) params.set("limit", String(limit));
      const qs = apiQuery(params);
      const data = await api.get<any>(apiPath`/api/agent/v1/brands/${id}/jobs${qs}`);
      const rawJobs = (data?.jobs ?? []) as Record<string, unknown>[];
      const result = { count: rawJobs.length, detail, jobs: projectList(detail, rawJobs, jobsListProjector) };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
      };
    }
  );

  // ── List operations ───────────────────────────────────────────────────────
  server.tool(
    "list_operations",
    "List recent async operations for the active brand. For one specific operation use get_job: this list holds only recent ones and may omit a just-started one. detail: short = id, kind, state; medium adds scopeId, progress, timestamps; full includes result.",
    {
      kind: z.string().optional().describe("e.g. seo_keyword_generate, seo_cluster_generate, lp_generate"),
      state: z.string().optional().describe("pending | running | completed | partially_failed | failed | cancelled"),
      limit: z.number().int().min(1).max(100).optional().default(20),
      detail: detailParam("short"),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ kind, state, limit, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const params = new URLSearchParams();
      if (kind) params.set("kind", kind);
      if (state) params.set("state", state);
      if (limit) params.set("limit", String(limit));
      const qs = apiQuery(params);
      const data = await api.get<any>(apiPath`/api/agent/v1/brands/${id}/operations${qs}`);
      const rawOps = (data?.operations ?? (Array.isArray(data) ? data : [])) as Record<string, unknown>[];
      const result = { count: rawOps.length, detail, operations: projectList(detail, rawOps, opProjector) };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
      };
    }
  );

  // ── Get job (generic async poller) ────────────────────────────────────────
  server.tool(
    "get_job",
    "Check or poll ONE background operation (from async generate_*, vibe edit, SEO tools). Use this, not list_operations. Returns state: pending|running|completed|partially_failed|failed|cancelled, plus result and errors. Prefer wait:true; if still running, call again. detail defaults to full (includes result).",
    {
      pollUrl: z
        .string()
        .describe(
          "Bare operationId (with brandId) or the pollUrl returned. Landing-page regenerate / convert-to-sections: pass their exact pollUrl; a bare id is not found."
        ),
      wait: z
        .boolean()
        .optional()
        .describe(
          "Block until done or the window ends."
        ),
      maxWaitSeconds: z
        .number()
        .int()
        .min(5)
        .max(280)
        .optional()
        .describe("With wait=true. Hard cap 30s, whatever you pass."),
      detail: detailParam("full"),
      brandId: z.string().optional().describe("Brand ID — required if pollUrl is a bare operationId"),
    },
    async ({ pollUrl, wait, maxWaitSeconds, detail, brandId }) => {
      // If it looks like a relative path or bare ID, build the URL from brand context.
      // A bare operationId is encoded as one path segment; anything else must be one of the
      // known PostKing poll URLs (relative path or absolute URL), otherwise it is refused.
      let url: ApiPath;
      if (!pollUrl.startsWith("http") && !pollUrl.startsWith("/")) {
        const id = requireBrandId(brandId);
        url = apiPath`/api/agent/v1/brands/${id}/operations/${pollUrl}`;
      } else {
        url = pollApiPath(pollUrl);
      }

      const projectJob = (rawRec: Record<string, unknown>): unknown => {
        const dataRec = normalizeJobShape(rawRec);
        const base = detail === "full"
          ? { ...dataRec, ...derivedJobFields(dataRec) }
          : project(detail, dataRec, jobProjector);
        // Surface an ETA only while the job is still running and the kind is known.
        if (base != null && typeof base === "object") {
          const { done } = derivedJobFields(dataRec);
          const eta = done ? null : etaFor(dataRec.kind as string | null | undefined);
          if (eta) return { ...(base as Record<string, unknown>), eta };
        }
        return base;
      };

      // ── Single-GET (default) ──────────────────────────────────────────────
      if (!wait) {
        const data = await api.get<any>(url);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(projectJob(data as Record<string, unknown>)) }],
        };
      }

      // ── Blocking wait — poll until terminal or the window elapses ──────────
      // Clamp (not just default) so a caller-supplied maxWaitSeconds can never
      // hold the MCP request open past the remote gateway's own timeout.
      const requested = maxWaitSeconds ?? GET_JOB_MAX_WAIT_SECONDS;
      const windowSeconds = Math.min(Math.max(requested, 1), GET_JOB_MAX_WAIT_SECONDS);
      const maxAttempts = Math.ceil((windowSeconds * 1000) / config.pollIntervalMs);
      const startedAt = Date.now();
      let dataRec: Record<string, unknown> = {};
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const data = await api.get<any>(url);
        dataRec = data as Record<string, unknown>;
        if (derivedJobFields(normalizeJobShape(dataRec)).done) {
          return {
            content: [{ type: "text" as const, text: JSON.stringify(projectJob(dataRec)) }],
          };
        }
        if ((Date.now() - startedAt) / 1000 >= windowSeconds) break;
        await new Promise<void>((r) => setTimeout(r, config.pollIntervalMs));
      }

      // Timeout — still running. Return the latest projection + a note (do not throw).
      const elapsed = Math.round((Date.now() - startedAt) / 1000);
      const eta = etaFor(normalizeJobShape(dataRec).kind as string | null | undefined);
      const note = eta
        ? `Still running after ${elapsed}s (this kind usually takes ${eta}). Call get_job again with wait:true to keep waiting.`
        : `Still running after ${elapsed}s. Call get_job again with wait:true to keep waiting.`;
      const latest = projectJob(dataRec);
      const withNote = latest != null && typeof latest === "object"
        ? { ...(latest as Record<string, unknown>), note }
        : { job: latest, note };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(withNote) }],
      };
    }
  );

  // ── Cancel job ────────────────────────────────────────────────────────────
  server.tool(
    "cancel_job",
    "Cancel a pending or running job. Work in flight may still finish server-side, but its result is discarded. Finished jobs can't be cancelled.",
    {
      operationId: z.string().describe("From list_jobs (pollUrl) or get_job"),
      brandId: z.string().optional().describe("Brand ID; defaults to active brand"),
    },
    async ({ operationId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<any>(apiPath`/api/agent/v1/brands/${id}/operations/${operationId}/cancel`, {});
      const dataRec = data as Record<string, unknown>;
      const { done, summary } = derivedJobFields(dataRec);
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ operationId: (dataRec?.id as string | undefined) ?? operationId, state: dataRec?.state, done, summary }) }],
      };
    }
  );
}
