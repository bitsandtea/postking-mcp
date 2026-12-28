import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { jsonObject } from "../../jsonValue.js";
import { api, ApiError } from "../../client.js";
import { requireBrandId } from "../../state.js";
import { detailParam, truncate, projectList, type Projector } from "../../detail.js";
import { SUPPORTED_LANGUAGE_CODES } from "../../languages.js";
import { apiPath, apiQuery } from "../../apiPath.js";

/**
 * SEO / GEO flow — cluster generation, review, and manual cluster creation.
 *
 * Steps 4–5 of the canonical flow (see prompts.ts `seo_end_to_end` for the source
 * of truth): cluster → approve. See src/tools/seo/index.ts for the full flow doc
 * comment.
 */

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

interface CompactCluster {
  id: string;
  name: string;
  pillarKeyword: string | null;
  status: string;
  briefGenerationStatus: string | null;
  briefCount: number;
  keywordCount: number;
  topKeywords: string[];
  firstBriefId: string | null;
  description: string | null;
  productFit: string | null;
  relevanceScore: number | null;
  /** Real search demand: tag proven_demand | covered | new, observed impressions, best position/page. */
  demand?: {
    tag: string;
    impressions: number;
    bestPosition: number | null;
    bestPage: string | null;
    queryCount: number;
    topQueries: { query: string; impressions: number; position: number }[];
  };
}

function projectCluster(c: Record<string, unknown>): CompactCluster {
  const keywordsMeta = Array.isArray(c.keywordsMeta) ? c.keywordsMeta : [];
  const keywords = Array.isArray(c.keywords) ? c.keywords : [];
  const keywordCount = keywordsMeta.length > 0 ? keywordsMeta.length : keywords.length;
  const topKeywords = (keywords as unknown[]).slice(0, 8).filter((k): k is string => typeof k === "string");
  const clusterMeta = c.clusterMeta != null && typeof c.clusterMeta === "object" ? (c.clusterMeta as Record<string, unknown>) : null;
  const demand = c.demand != null && typeof c.demand === "object" ? (c.demand as Record<string, unknown>) : null;
  return {
    id: String(c.id ?? ""),
    name: String(c.name ?? ""),
    pillarKeyword: c.pillarKeyword != null ? String(c.pillarKeyword) : null,
    status: String(c.status ?? ""),
    briefGenerationStatus: c.briefGenerationStatus != null ? String(c.briefGenerationStatus) : null,
    briefCount: typeof c.briefCount === "number" ? c.briefCount : 0,
    keywordCount,
    topKeywords,
    firstBriefId: c.firstBriefId != null ? String(c.firstBriefId) : null,
    description: truncate(c.description, 200),
    productFit: clusterMeta != null && typeof clusterMeta.productFit === "string" ? clusterMeta.productFit : null,
    ...(demand && typeof demand.tag === "string"
      ? {
          demand: {
            tag: demand.tag,
            impressions: typeof demand.impressions === "number" ? demand.impressions : 0,
            bestPosition: typeof demand.bestPosition === "number" ? demand.bestPosition : null,
            bestPage: typeof demand.bestPage === "string" ? demand.bestPage : null,
            queryCount: typeof demand.queryCount === "number" ? demand.queryCount : 0,
            topQueries: Array.isArray(demand.topQueries) ? (demand.topQueries as { query: string; impressions: number; position: number }[]).slice(0, 5) : [],
          },
        }
      : {}),
    relevanceScore: clusterMeta != null && typeof clusterMeta.relevanceScore === "number" ? clusterMeta.relevanceScore : null,
  };
}

const clusterProj: Projector<Record<string, unknown>> = {
  short: (c) => ({ id: String(c.id ?? ""), name: String(c.name ?? ""), status: String(c.status ?? "") }),
  medium: projectCluster,
};

export function registerSeoClusterTools(server: McpServer) {
  // ── 4. Generate clusters (async) ──────────────────────────────────────────
  server.tool(
    "seo_generate_clusters",
    "SEO flow step 4: group keywords into topic clusters (writes cluster rows). 5 credits, 15 above 500 keywords. Async, ~1-2 min: returns operationId; poll get_job until completed (or failed/partially_failed/cancelled). Then seo_list_clusters, then seo_generate_roadmap. To cluster only some keywords pass keywordIds and/or seedKeywords; others stay unclustered. With neither, the whole unclustered pool is clustered; if large, returns { dryRun, unclusteredCount, bySource } and needs confirmBrandWide:true.",
    {
      keywordIds: z
        .array(z.string().min(1))
        .min(1)
        .max(500)
        .optional()
        .describe(
          "Keyword ids (from seo_list_keyword_ids / seo_list_keywords). Combines with seedKeywords."
        ),
      seedKeywords: z
        .array(z.string().min(1))
        .min(1)
        .max(50)
        .optional()
        .describe(
          "Seed phrases used in seo_generate_keywords; matches unclustered keywords containing them (best effort; use ids for exact scope)."
        ),
      confirmBrandWide: z
        .boolean()
        .optional()
        .describe(
          "Needed for a large unscoped run. Ignored if scoped."
        ),
      languageCode: z
        .string()
        .optional()
        .describe(
          "e.g. 'en', 'cs'. Default: first SEO market language. Clusters are stamped with it, so get it right."
        ),
      brandId: brandOpt,
    },
    async ({ keywordIds, seedKeywords, confirmBrandWide, languageCode, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (keywordIds !== undefined) body.keywordIds = keywordIds;
      if (seedKeywords !== undefined) body.seedKeywords = seedKeywords;
      if (confirmBrandWide !== undefined) body.confirmBrandWide = confirmBrandWide;
      if (languageCode !== undefined) body.languageCode = languageCode;
      try {
        const data = await api.post<unknown>(
          apiPath`/api/agent/v1/brands/${id}/seo/clusters/generate`,
          body
        );
        return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        // Unscoped call against a large unclustered pool: the server sends
        // back a dry-run summary instead of running (see tool description).
        // Surface it as a normal result, not a thrown error — the agent
        // should read it and decide whether to re-call with a scope or
        // confirmBrandWide: true.
        if (err instanceof ApiError && err.details?.dryRun === true) {
          return {
            content: [{
              type: "text" as const,
              text: JSON.stringify({
                dryRun: true,
                unclusteredCount: err.details.unclusteredCount,
                bySource: err.details.bySource,
                message: err.message,
              }, null, 2),
            }],
          };
        }
        throw err;
      }
    }
  );

  // ── Create a manual cluster (no pipeline, no LLM) ─────────────────────────
  server.tool(
    "seo_create_cluster",
    "Manually create a named SEO cluster (no auto-clustering). Starts empty and already approved; add its first brief with seo_create_custom_brief using the returned id as clusterId. Names are unique per brand (cluster_name_taken error; pick another or reuse via seo_list_clusters).",
    {
      name: z.string().trim().min(1).max(200).describe("Unique per brand."),
      pillarKeyword: z.string().trim().min(1).optional(),
      description: z.string().trim().min(1).max(2000).optional(),
      languageCode: z
        .string()
        .optional()
        .describe(
          "e.g. en, cs. Omit for the brand's first SEO market language. A wrong value creates a mis-stamped cluster."
        ),
      brandId: brandOpt,
    },
    async ({ name, pillarKeyword, description, languageCode, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = { name };
      if (pillarKeyword !== undefined) body.pillarKeyword = pillarKeyword;
      if (description !== undefined) body.description = description;
      if (languageCode !== undefined) body.languageCode = languageCode;
      try {
        const data = await api.post<Record<string, unknown>>(
          apiPath`/api/agent/v1/brands/${id}/seo/clusters`,
          body
        );
        const cluster = data.cluster != null && typeof data.cluster === "object"
          ? (data.cluster as Record<string, unknown>)
          : data;
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              id: String(cluster.id ?? ""),
              name: String(cluster.name ?? ""),
              pillarKeyword: cluster.pillarKeyword != null ? String(cluster.pillarKeyword) : null,
              origin: cluster.origin != null ? String(cluster.origin) : "manual",
            }),
          }],
        };
      } catch (err) {
        if (err instanceof ApiError && err.status === 409 && /cluster_name_taken/.test(err.message ?? "")) {
          return {
            content: [{
              type: "text" as const,
              text: JSON.stringify({
                error: "cluster_name_taken",
                message: `A cluster named "${name}" already exists for this brand. Pick a different name, or call seo_list_clusters to find the existing one and add briefs to it with seo_create_custom_brief.`,
              }),
            }],
          };
        }
        throw err;
      }
    }
  );

  // ── Edit a cluster (housekeeping) ─────────────────────────────────────────
  server.tool(
    "seo_edit_cluster",
    `Edit an SEO cluster (not part of the main flow). Supply at least one field. Membership is set only through keywordsMeta, which REPLACES the whole array: to add or remove a keyword, get current keywordsMeta (seo_list_clusters detail=full), modify it and send it all back. Missing entries are removed. e.g. {"clusterId":"kwc_123","name":"New name"}.`,
    {
      clusterId: z.string().min(1).describe("From seo_list_clusters."),
      name: z.string().trim().min(1).max(200).optional(),
      pillarKeyword: z.string().trim().nullable().optional().describe("null clears."),
      description: z.string().trim().nullable().optional().describe("null clears."),
      keywordsMeta: z
        .array(jsonObject)
        .optional()
        .describe(
          "Full member list: [{keyword, id, volume, kd, intent, relevance, priority, excluded?}]. id from seo_list_keywords / seo_list_keyword_ids."
        ),
      contentMix: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("{blog, tool, comparison, landing} fractions summing to 1.0."),
      briefAssignments: z
        .array(jsonObject)
        .optional()
        .describe("[{keyword, type, ...}], type: hub|blog|comparison|tool|landing|skip. No duplicate keywords."),
      brandId: brandOpt,
    },
    async ({ clusterId, name, pillarKeyword, description, keywordsMeta, contentMix, briefAssignments, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = {};
      if (name !== undefined) body.name = name;
      if (pillarKeyword !== undefined) body.pillarKeyword = pillarKeyword;
      if (description !== undefined) body.description = description;
      if (keywordsMeta !== undefined) body.keywordsMeta = keywordsMeta;
      if (contentMix !== undefined) body.contentMix = contentMix;
      if (briefAssignments !== undefined) body.briefAssignments = briefAssignments;
      const data = await api.patch<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/clusters/${clusterId}`,
        body
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Merge two clusters (housekeeping) ─────────────────────────────────────
  server.tool(
    "seo_merge_clusters",
    "Merge one cluster into another: moves keywords, roadmap items (with briefs) and linked blog articles to the target, then deletes the source. Cannot be undone. For near-duplicate clusters (seo_list_clusters or rescan report). The target's name, description, keywordsMeta and contentMix are unchanged; use seo_edit_cluster if keywordsMeta should include the moved keywords.",
    {
      clusterId: z.string().min(1).describe("Target (survives), from seo_list_clusters"),
      sourceClusterId: z.string().min(1).describe("Source (deleted)"),
      brandId: brandOpt,
    },
    async ({ clusterId, sourceClusterId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/clusters/${clusterId}/merge`,
        { sourceClusterId }
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── Hard-delete a cluster (housekeeping, destructive) ─────────────────────
  server.tool(
    "seo_delete_cluster",
    "Hard-delete a cluster. NOT UNDOABLE. Cascades: deletes every roadmap item under it and its brief. Blog articles and keywords are kept but unlinked from the cluster. Prefer seo_reject_cluster to just remove it from the pipeline (reversible via seo_restore_cluster).",
    {
      clusterId: z.string().min(1).describe("From seo_list_clusters"),
      confirm: z.literal(true).describe("Confirms the cascading delete."),
      brandId: brandOpt,
    },
    async ({ clusterId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.delete<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/clusters/${clusterId}`
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── 5. List clusters ──────────────────────────────────────────────────────
  server.tool(
    "seo_list_clusters",
    "SEO step 5: list clusters to pick which to approve before brief/roadmap generation. detail=medium adds pillarKeyword, briefCount, keywordCount, topKeywords, firstBriefId, relevance and demand; full gives raw objects including keywordsMeta. demand (if search data connected): prefer proven_demand, skip covered (already top 3); new = no data.",
    {
      detail: detailParam("short"),
      status: z.string().optional().describe("CSV: pending_review, approved, rejected."),
      productFit: z.enum(["core", "adjacent", "out_of_scope"]).optional(),
      archetype: z.enum(["competitor"]).optional(),
      origin: z.string().optional().describe("CSV: pipeline, manual."),
      q: z.string().optional().describe("Search name, description, pillarKeyword."),
      language: z
        .enum(SUPPORTED_LANGUAGE_CODES)
        .optional()
        .describe(
          "Filter by content language. Omit for all."
        ),
      brandId: brandOpt,
    },
    async ({ detail, status, productFit, archetype, origin, q, language, brandId }) => {
      const id = requireBrandId(brandId);
      const params = new URLSearchParams();
      if (status !== undefined) params.set("status", status);
      if (productFit !== undefined) params.set("productFit", productFit);
      if (archetype !== undefined) params.set("archetype", archetype);
      if (origin !== undefined) params.set("origin", origin);
      if (q !== undefined) params.set("q", q);
      if (language !== undefined) params.set("language", language);
      const qs = params.toString();
      const data = await api.get<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/clusters${apiQuery(qs)}`
      );
      const raw = data != null && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const rawClusters = Array.isArray(raw.clusters) ? raw.clusters : [];
      const rows = rawClusters.filter((c): c is Record<string, unknown> => c != null && typeof c === "object");
      const clusters = projectList(detail, rows, clusterProj);
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({ count: rows.length, detail, clusters }),
        }],
      };
    }
  );

  // ── 5b. Bulk approve clusters (recommended path) ──────────────────────────
  server.tool(
    "seo_bulk_approve_clusters",
    "Step 5b: approve several clusters in one call (recommended for moving multiple forward). Each approval starts async brief generation, about 2-5 min per cluster. Returns operations [{clusterId, operationId}] and operationIds; poll get_job until state is completed, failed, partially_failed or cancelled.",
    {
      clusterIds: z
        .array(z.string().min(1))
        .min(1)
        .describe("From seo_list_clusters."),
      brandId: brandOpt,
    },
    async ({ clusterIds, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/clusters/bulk-approve`,
        { clusterIds }
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── 5c. Approve a single cluster ──────────────────────────────────────────
  server.tool(
    "seo_approve_cluster",
    "Approve one cluster; only approved clusters get briefs. Use after seo_generate_clusters and seo_list_clusters, before seo_generate_roadmap or brief review. Starts async brief generation (about 2-5 min): poll get_job with the returned operationId until state is completed, failed, partially_failed or cancelled.",
    {
      clusterId: z.string().min(1).describe("From seo_list_clusters"),
      brandId: brandOpt,
    },
    async ({ clusterId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/clusters/${clusterId}/approve`,
        {}
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── 5d. Reject single cluster ─────────────────────────────────────────────
  server.tool(
    "seo_reject_cluster",
    "Reject a single cluster — marks it rejected and detaches its scored keywords. Use when a generated cluster isn't relevant.",
    {
      clusterId: z.string().min(1).describe("Cluster ID from seo_list_clusters"),
      brandId: brandOpt,
    },
    async ({ clusterId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/clusters/${clusterId}/reject`,
        {}
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── 5e. Bulk reject clusters ──────────────────────────────────────────────
  server.tool(
    "seo_bulk_reject_clusters",
    "Reject multiple clusters in one call.",
    {
      clusterIds: z
        .array(z.string().min(1))
        .min(1)
        .describe("From seo_list_clusters."),
      brandId: brandOpt,
    },
    async ({ clusterIds, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/clusters/bulk-reject`,
        { clusterIds }
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── 5f. Unapprove a cluster ───────────────────────────────────────────────
  server.tool(
    "seo_unapprove_cluster",
    "Revert an approved cluster to pending_review. Fails once briefs have been generated for it.",
    {
      clusterId: z.string().min(1),
      brandId: brandOpt,
    },
    async ({ clusterId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/clusters/${clusterId}/unapprove`,
        {}
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );

  // ── 5g. Restore a rejected cluster ────────────────────────────────────────
  server.tool(
    "seo_restore_cluster",
    "Restore a rejected cluster back to pending_review so it can be approved again.",
    {
      clusterId: z.string().min(1).describe("Cluster ID to restore"),
      brandId: brandOpt,
    },
    async ({ clusterId, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<unknown>(
        apiPath`/api/agent/v1/brands/${id}/seo/clusters/${clusterId}/restore`,
        {}
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    }
  );
}
