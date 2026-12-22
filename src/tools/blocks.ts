/**
 * Custom side-page block tools (feature 105 — Custom Side Pages / Block Model).
 *
 * Wraps five agent-v1 routes built concurrently by a sibling agent (D2) —
 * they may not exist yet on the server at the time this file is written:
 *
 *   GET    /api/agent/v1/brands/{brandId}/block-types
 *   POST   /api/agent/v1/landing-pages/{slug}/side-pages/{sideKey}/blocks
 *   PATCH  /api/agent/v1/landing-pages/{slug}/side-pages/{sideKey}/blocks/{blockId}
 *   DELETE /api/agent/v1/landing-pages/{slug}/side-pages/{sideKey}/blocks/{blockId}
 *   PUT    /api/agent/v1/landing-pages/{slug}/side-pages/{sideKey}/blocks/order
 *
 * These are thin wrappers over PostKing's `src/services/blocks/blockCrud.ts`
 * (addBlock/editBlock/deleteBlock/reorderBlocks — read directly from the
 * PostKing working tree while building this file, since D2's route files
 * didn't exist yet). Request bodies below mirror that service's input
 * shapes field-for-field (`type`, `props`, `position`, `orderedBlockIds`),
 * since D2's routes are documented as "thin wrappers ... no business logic
 * in route files" and are expected to pass the request body straight
 * through. **This is the one part of this file that cannot be verified
 * against a live server — see the module-level caveat in the D3 report.**
 *
 * A custom side page's content is `overrides.blocks[]`, an ordered array of
 * `{ id: "blk_xxxxxxxx", type, props }` (`02-block-contract.md` §1/§8).
 * Three tiers of `type`:
 *   - Tier 1: one of the 12 existing Uland sections (hero, showcase, videos,
 *     howItWorks, features, categoryExplorer, replacesStack, comparisonMatrix,
 *     cta, faq, pricing, roiCalculator) — `props` matches that section's
 *     existing content shape.
 *   - Tier 2: a DB-seeded `BlockType` key (e.g. "servicesGrid") — `props`
 *     must match that type's JSON Schema (see `list_block_types`).
 *   - Tier 3: the literal type `"html"` — `props` is `{ html: "<section
 *     class=\"blk-section\">...</section>" }`, sanitized server-side
 *     (`02-block-contract.md` §5). The sanitizer REJECTS invalid markup
 *     with a reason (never silently strips) — retry with the reason folded
 *     into the next attempt.
 *
 * Every write (add/edit/delete/reorder) is a full-snapshot version create,
 * fenced by an optimistic-concurrency check on the server
 * (`BlockConcurrentModificationError` → HTTP 409 expected). All four write
 * tools here catch a 409 and return an actionable retry instruction instead
 * of throwing a raw envelope — see `concurrentModificationResult` below.
 *
 * Security note (inherited from the sanitizer review): validation `reason`
 * strings returned by the server may embed attacker-influenced substrings
 * (e.g. a snippet of rejected HTML). This file never builds HTML from them —
 * every response here is `JSON.stringify`'d plain text — and no tool in
 * this file should ever be changed to render one as markup.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api, ApiError } from "../client.js";
import { requireBrandId } from "../state.js";
import { detailParam, projectList, pick, type Projector } from "../detail.js";
import { toUrlSegment } from "../sidePageSlug.js";
import { jsonValue } from "../jsonValue.js";
import { apiPath } from "../apiPath.js";

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

/**
 * Arbitrary JSON value for block props fields. Mirrors `jsonValueSchema` in
 * `lp.ts` (`set_landing_page_section`/`set_side_page_section`) — deliberately
 * NOT `z.any()`, which renders as an untyped `{}` JSON-schema node that some
 * MCP clients pre-stringify (corrupting arrays/objects on the wire).
 */
const jsonValueSchema: z.ZodType<unknown> = jsonValue;

/** Same defensive unwrap as `lp.ts`'s `coerceJsonValue` — some agent
 * runtimes stringify object/array tool args before sending. If `value` is a
 * string that looks like (and parses as) JSON, unwrap it once. */
function coerceJsonValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

// ── Shared error handling for block writes ──────────────────────────────────

/**
 * Every block write goes through the server's optimistic-concurrency fence
 * (`expectedCurrentVersionId` in `createSidePageVersion`) and throws a 409 on
 * conflict when two writers touch the same side page between read and write —
 * a real risk for MCP/agent clients issuing several block edits back to back.
 * Surface it as plain-text guidance, not a raw envelope dump.
 */
function isConcurrentModification(err: unknown): err is ApiError {
  return err instanceof ApiError && err.status === 409;
}

function concurrentModificationResult(sideKey: string) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          error: "concurrent_modification",
          message:
            `Side page "${sideKey}" was modified by another write between your last read and this call. ` +
            "Call view_side_page again to re-fetch the current blocks, then retry this edit against the fresh state. " +
            "Do not blindly retry the same call — another writer's change may need to be accounted for.",
        }),
      },
    ],
  };
}

// ── Interfaces ───────────────────────────────────────────────────────────────

interface BlockTypeCatalogEntry {
  key?: string;
  tier?: 1 | 2;
  version?: number;
  brandId?: string | null;
  name?: string;
  description?: string;
  category?: string;
  jsonSchema?: Record<string, unknown>;
  /** Present only for Tier 2 entries. */
  template?: string;
  [k: string]: unknown;
}

const blockTypeProj: Projector<BlockTypeCatalogEntry> = {
  short: (r) => pick(r, ["key", "tier", "name", "category"]),
  medium: (r) => ({
    ...pick(r, ["key", "tier", "version", "name", "category", "description"]),
    hasTemplate: typeof r.template === "string",
  }),
};

// ── Tool registration ─────────────────────────────────────────────────────────

export function registerBlockTools(server: McpServer) {
  // ── List block types (discovery) ──────────────────────────────────────────
  server.tool(
    "list_block_types",
    "List block types add_block accepts on custom side pages. Call before composing a page; new types appear without notice. detail: short (default) = key, tier, name, category; medium adds version, description, hasTemplate; full adds jsonSchema (and template), needed to see the props shape for add_block/edit_block. Type \"html\" is not listed but always available: props {html: \"<section class=\\\"blk-section\\\">...</section>\"}, sanitized to the blk-* CSS classes and a strict tag/attribute allowlist.",
    {
      brandId: brandOpt,
      detail: detailParam("short"),
    },
    async ({ brandId, detail }) => {
      const id = requireBrandId(brandId);
      const raw = await api.get<Record<string, unknown>>(
        apiPath`/api/agent/v1/brands/${id}/block-types`
      );
      const entries: BlockTypeCatalogEntry[] = Array.isArray(raw["blockTypes"])
        ? (raw["blockTypes"] as BlockTypeCatalogEntry[])
        : Array.isArray(raw["catalog"])
        ? (raw["catalog"] as BlockTypeCatalogEntry[])
        : Array.isArray(raw)
        ? (raw as unknown as BlockTypeCatalogEntry[])
        : [];
      const text = JSON.stringify({
        count: entries.length,
        detail,
        blockTypes: projectList(detail, entries, blockTypeProj),
      });
      return { content: [{ type: "text" as const, text }] };
    }
  );

  // ── Add block ──────────────────────────────────────────────────────────────
  server.tool(
    "add_block",
    `Add one block to a custom (type:"custom") side page. Call list_block_types(detail='full') first: props must match the type's schema exactly or are rejected. Returns the new block id. Creates a draft version; a published page stays draft until set_side_page_state({published:true}). html blocks: only blk-* CSS classes from the block contract; no Tailwind, inline CSS, <script>, <style> or <img>.`,
    {
      slug: z.string().describe("Parent landing page slug."),
      sideKey: z
        .string()
        .describe(
          "Key from list_side_pages; nested keys like features/feature-1 as-is."
        ),
      type: z
        .string()
        .min(1)
        .describe(`Key from list_block_types, or "html" (sanitized HTML block).`),
      props: z
        .record(z.string(), jsonValueSchema)
        .describe(
          `Per the type's schema. For html: {html: "<section class=...>...</section>"}.`
        ),
      position: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("0-based insert index; omit to append. Out of range is clamped."),
    },
    async ({ slug, sideKey, type, props, position }) => {
      const body: Record<string, unknown> = { type, props: coerceJsonValue(props) };
      if (position !== undefined) body.position = position;
      try {
        const data = await api.post<Record<string, unknown>>(
          apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/${toUrlSegment(sideKey)}/blocks`,
          body
        );
        return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        if (isConcurrentModification(err)) return concurrentModificationResult(sideKey);
        throw err;
      }
    }
  );

  // ── Edit block ─────────────────────────────────────────────────────────────
  server.tool(
    "edit_block",
    "Edit a block on a custom side page. props REPLACES the whole props object (full schema, see list_block_types detail='full'); to change one field, read it with view_side_page(detail='full') under overrides.blocks, merge, send all. Changing type revalidates, so pass matching props too. Creates a draft version; a published page stays draft until set_side_page_state({published:true}).",
    {
      slug: z.string().describe("Parent landing page slug."),
      sideKey: z
        .string()
        .describe(
          "Key from list_side_pages; nested keys like features/feature-1 as-is."
        ),
      blockId: z.string().describe("blk_xxxxxxxx from view_side_page overrides.blocks."),
      type: z
        .string()
        .min(1)
        .optional()
        .describe("New block type; pass matching props."),
      props: z
        .record(z.string(), jsonValueSchema)
        .optional()
        .describe("Full replacement object, not a patch."),
    },
    async ({ slug, sideKey, blockId, type, props }) => {
      if (type === undefined && props === undefined) {
        throw new Error("Pass at least one of `type` or `props`.");
      }
      const body: Record<string, unknown> = {};
      if (type !== undefined) body.type = type;
      if (props !== undefined) body.props = coerceJsonValue(props);
      try {
        const data = await api.patch<Record<string, unknown>>(
          apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/${toUrlSegment(sideKey)}/blocks/${blockId}`,
          body
        );
        return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        if (isConcurrentModification(err)) return concurrentModificationResult(sideKey);
        if (err instanceof ApiError && err.status === 404) {
          throw new Error(
            `Block "${blockId}" not found on side page "${sideKey}". Call view_side_page(detail='full') to see current block ids under overrides.blocks.`
          );
        }
        throw err;
      }
    }
  );

  // ── Delete block ───────────────────────────────────────────────────────────
  server.tool(
    "delete_block",
    "Remove one block from a custom side page. Creates a new draft version, so recoverable via list_side_page_versions and restore_side_page_version.",
    {
      slug: z.string().describe("Parent landing page slug"),
      sideKey: z
        .string()
        .describe(
          "Side page slug from list_side_pages; pass nested ones as-is, e.g. features/feature-1"
        ),
      blockId: z.string().describe("blk_xxxxxxxx from view_side_page overrides.blocks"),
      confirm: z.literal(true),
    },
    async ({ slug, sideKey, blockId }) => {
      try {
        const data = await api.delete<Record<string, unknown>>(
          apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/${toUrlSegment(sideKey)}/blocks/${blockId}`
        );
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                data && Object.keys(data).length > 0
                  ? data
                  : { deleted: true, blockId, sideKey },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        if (isConcurrentModification(err)) return concurrentModificationResult(sideKey);
        if (err instanceof ApiError && err.status === 404) {
          throw new Error(
            `Block "${blockId}" not found on side page "${sideKey}" — it may already be deleted. Call view_side_page(detail='full') to confirm.`
          );
        }
        throw err;
      }
    }
  );

  // ── Reorder blocks ─────────────────────────────────────────────────────────
  server.tool(
    "reorder_blocks",
    "Reorder a custom side page's blocks. blockIds must be exactly the current set (cannot add or remove; use add_block/delete_block), else rejected. Get ids from view_side_page(detail='full') overrides.blocks[].id. Creates a draft version; a published page stays unchanged until set_side_page_state({published:true}).",
    {
      slug: z.string().describe("Parent landing page slug."),
      sideKey: z
        .string()
        .describe(
          `Slug from list_side_pages; nested keys like "features/feature-1" as-is.`
        ),
      blockIds: z
        .array(z.string())
        .min(1)
        .describe("All current block ids in the new order."),
    },
    async ({ slug, sideKey, blockIds }) => {
      try {
        const data = await api.put<Record<string, unknown>>(
          apiPath`/api/agent/v1/landing-pages/${slug}/side-pages/${toUrlSegment(sideKey)}/blocks/order`,
          { orderedBlockIds: blockIds }
        );
        return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        if (isConcurrentModification(err)) return concurrentModificationResult(sideKey);
        if (err instanceof ApiError && (err.status === 400 || err.status === 422)) {
          throw new Error(
            `${err.message} — blockIds must be exactly the page's current block ids (no add/remove), just reordered. Call view_side_page(detail='full') to get the current set.`
          );
        }
        throw err;
      }
    }
  );
}
