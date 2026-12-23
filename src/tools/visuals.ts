import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { z } from "zod";
import { api } from "../client.js";
import { getTransport, getUserId } from "../config.js";
import { isBrandId, requireBrandId } from "../state.js";
import { classifyDirectUpload, oversizeBase64Message, uploadDirect } from "../assetUpload.js";
import { UploadLimitError, UploadRegistry, type UploadEntry } from "../uploadRegistry.js";
import { resolveUploadPath } from "../localFile.js";
import { contentRefusal, isBase64Text, localFileRefusal, PUBLIC_FILE_NOTE } from "../uploadContent.js";
import { detailParam, project, projectList, truncate, type Projector } from "../detail.js";
import { apiPath, apiQuery } from "../apiPath.js";

const brandOpt = z.string().optional().describe("Brand ID (defaults to active brand)");

// ── Chunked upload state ──────────────────────────────────────────────────
// Chunking only needs to survive the LLM→MCP tool_call hop (large base64
// strings get truncated crossing that boundary over the remote/HTTP
// transport). The MCP→PostKing hop is a normal server-to-server request with
// no such limit, so we buffer chunks in memory here, reassemble the full
// base64 string, and make one existing-shape call to PostKing — identical to
// what `upload_asset` already does.
// Caps (per user and global) and idle expiry live in UploadRegistry.

interface PendingUpload extends UploadEntry {
  fileName?: string;
  mimeType?: string;
  name?: string;
  description?: string;
  tags?: string[];
  brandId?: string;
  expectedSize?: number;
  expectedSha256?: string;
  /** Characters of the stored file details; counted in totalBufferedBytes. */
  metaChars: number;
  /** True while upload_asset_finish is running: no second finish, chunk or abort until it returns. */
  finishing?: boolean;
}

const uploads = new UploadRegistry<PendingUpload>();
uploads.startSweeper();

/** Uploads belong to the authenticated user (HTTP) or to the local user (stdio). */
function uploadOwner(): string {
  return getUserId() ?? "local";
}

const uploadedAsset = (a: Record<string, unknown>) => ({
  content: [{ type: "text" as const, text: JSON.stringify({ ...slimAsset(a), note: PUBLIC_FILE_NOTE }, null, 2) }],
});

const refuse = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

const beingFinished = () => refuse("This upload is already being finished. Wait for that call to return.");

const unknownUpload = (uploadId: string) => ({
  content: [{ type: "text" as const, text: `Unknown or expired uploadId ${uploadId}. Call upload_asset_begin first.` }],
});

// Checks decoded file bytes against known image magic numbers. Returns a
// human-readable mismatch message if `mimeType` is a known image type and the
// leading bytes don't match, or `null` if they match / mimeType is absent or
// unrecognized (non-image uploads skip this check entirely).
function imageMagicMismatch(buffer: Buffer, mimeType?: string): string | null {
  if (!mimeType) return null;
  const mismatch = `leading bytes do not match ${mimeType} magic number`;
  switch (mimeType) {
    case "image/jpeg":
    case "image/jpg":
      if (buffer.length < 3 || buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) return mismatch;
      return null;
    case "image/png":
      if (
        buffer.length < 8 ||
        buffer[0] !== 0x89 ||
        buffer[1] !== 0x50 ||
        buffer[2] !== 0x4e ||
        buffer[3] !== 0x47 ||
        buffer[4] !== 0x0d ||
        buffer[5] !== 0x0a ||
        buffer[6] !== 0x1a ||
        buffer[7] !== 0x0a
      )
        return mismatch;
      return null;
    case "image/gif":
      if (buffer.length < 3 || buffer[0] !== 0x47 || buffer[1] !== 0x49 || buffer[2] !== 0x46) return mismatch;
      return null;
    case "image/webp":
      if (
        buffer.length < 12 ||
        buffer[0] !== 0x52 ||
        buffer[1] !== 0x49 ||
        buffer[2] !== 0x46 ||
        buffer[3] !== 0x46 ||
        buffer[8] !== 0x57 ||
        buffer[9] !== 0x45 ||
        buffer[10] !== 0x42 ||
        buffer[11] !== 0x50
      )
        return mismatch;
      return null;
    default:
      return null;
  }
}

function slimAsset(a: Record<string, unknown>) {
  return {
    id: a.id as string | undefined,
    name: (a.name ?? null) as string | null,
    type: (a.type ?? null) as string | null,
    tags: (a.tags ?? []) as string[],
    url: (a.url ?? null) as string | null,
    isActive: (a.isActive ?? true) as boolean,
    description: (a.description ?? null) as string | null,
  };
}

const assetProjector: Projector<Record<string, unknown>> = {
  short: (a) => ({ id: a.id, type: a.type ?? null, name: a.name ?? null }),
  medium: (a) => slimAsset(a),
};

const stockProjector: Projector<Record<string, unknown>> = {
  short: (r) => ({
    url: r.url ?? r.photo_url ?? null,
    thumbnailUrl: r.thumbnailUrl ?? r.thumbnail_url ?? null,
  }),
  medium: (r) => ({
    url: r.url ?? r.photo_url ?? null,
    thumbnailUrl: r.thumbnailUrl ?? r.thumbnail_url ?? null,
    description: truncate(r.description ?? r.alt ?? null, 100),
    credit: r.credit ?? r.photographer ?? null,
  }),
};

export function registerVisualTools(server: McpServer) {
  // ── List assets ───────────────────────────────────────────────────────────
  server.tool(
    "list_assets",
    "List assets in the brand's visual library.",
    {
      type: z.enum(["IMAGE", "DOCUMENT", "VIDEO", "LINK", "LOTTIE"]).optional(),
      types: z.string().optional().describe("Comma-separated, e.g. 'IMAGE,VIDEO'; use instead of type. Values as in type."),
      tags: z.string().optional().describe("Comma-separated"),
      search: z.string().optional().describe("Searches name/description"),
      limit: z.number().int().min(1).max(200).optional().default(50),
      offset: z.number().int().min(0).optional().describe("Items to skip"),
      detail: detailParam("short"),
      brandId: brandOpt,
    },
    async ({ type, types, tags, search, limit, offset, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const params = new URLSearchParams();
      if (type) params.set("type", type);
      if (types) params.set("types", types);
      if (tags) params.set("tags", tags);
      if (search) params.set("search", search);
      if (limit) params.set("limit", String(limit));
      if (offset) params.set("offset", String(offset));
      const qs = apiQuery(params);
      const data = await api.get<any>(apiPath`/api/agent/v1/brands/${id}/assets${qs}`);
      const rawAssets = (data?.assets ?? []) as Record<string, unknown>[];
      const result = { count: rawAssets.length, detail, assets: projectList(detail, rawAssets, assetProjector) };
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  // ── View asset ────────────────────────────────────────────────────────────
  server.tool(
    "view_asset",
    "View one asset's details.",
    {
      assetId: z.string().describe("From list_assets"),
      detail: detailParam("full"),
      brandId: brandOpt,
    },
    async ({ assetId, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<any>(apiPath`/api/agent/v1/brands/${id}/assets/${assetId}`);
      const a = (data?.asset ?? data) as Record<string, unknown>;
      const result = project(detail, a, assetProjector);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  // ── Upload asset (file path or base64) ────────────────────────────────────
  // filePath is read from the disk of the machine running this server. On the
  // hosted HTTP transport that is OUR server, not the caller's computer, so the
  // parameter is neither advertised nor honoured there.
  const hosted = getTransport() === "http";
  server.tool(
    "upload_asset",
    hosted ? [
      "Upload an asset to the brand library from base64-encoded content.",
      "For anything but small images use the chunked flow: upload_asset_begin → upload_asset_chunk (× N) → upload_asset_finish.",
      "Images and other files must be 10MB or smaller; documents (pdf, doc, docx, txt) up to 50MB via the chunked flow.",
      "Returns the new asset ID and URL.",
      PUBLIC_FILE_NOTE,
    ].join(" ") : "Upload an asset to the brand library. Pass exactly one of filePath (preferred; required for video/documents) or fileBase64. Videos (mp4, webm, mov, avi, m4v; max 500MB) and documents (pdf, doc, docx, txt; max 50MB) need filePath. Images and other files max 10MB. If there is no local path and base64 is large and may truncate (remote transport), use upload_asset_begin, upload_asset_chunk, upload_asset_finish. Returns asset ID and URL. Non-media files (pdf, doc, docx, txt, json, zip) are read from disk only in folders the user listed in POSTKING_UPLOAD_DIRS. " + PUBLIC_FILE_NOTE,
    {
      ...(hosted ? {} : { filePath: z.string().optional().describe("Absolute local path.") }),
      fileBase64: z.string().optional().describe(hosted ? "Base64 content of the file." : "Base64 content, when no local path."),
      fileName: z.string().optional().describe(hosted ? "With extension." : "With extension. Derived from filePath if omitted."),
      mimeType: z.string().optional().describe("e.g. image/png"),
      name: z.string().optional().describe("Display name"),
      description: z.string().optional(),
      tags: z.array(z.string()).optional().describe("Tags to apply, e.g. ['logo', 'brand']"),
      brandId: brandOpt,
    },
    async (args) => {
      const { fileBase64, fileName, mimeType, name, description, tags, brandId } = args;
      const filePath = (args as { filePath?: string }).filePath;
      if (filePath && getTransport() === "http") {
        return {
          content: [{ type: "text" as const, text: "filePath is not available on the hosted server. Send fileBase64, or use upload_asset_begin → upload_asset_chunk → upload_asset_finish." }],
          isError: true,
        };
      }
      if (!filePath && !fileBase64) {
        return {
          content: [{ type: "text" as const, text: "Provide exactly one of filePath or fileBase64." }],
        };
      }
      if (filePath && fileBase64) {
        return {
          content: [{ type: "text" as const, text: "Provide only one of filePath or fileBase64, not both." }],
        };
      }

      const id = requireBrandId(brandId);

      let resolvedFileBase64 = "";
      let fileBytes: Buffer | undefined;
      let resolvedFileName: string | undefined = fileName;
      let fileSize: number;
      let sha256: string;

      if (filePath) {
        const allowed = await resolveUploadPath(filePath);
        if (!allowed.ok) {
          return { content: [{ type: "text" as const, text: allowed.message }], isError: true };
        }
        const refusal = await localFileRefusal(allowed.realPath, { fileName, mimeType });
        if (refusal) return refuse(refusal);
        let buffer: Buffer;
        try {
          buffer = await readFile(allowed.realPath);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          return {
            content: [{ type: "text" as const, text: `Could not read file at ${filePath}: ${reason}` }],
          };
        }
        const mismatch = contentRefusal(allowed.realPath, buffer, mimeType);
        if (mismatch) return refuse(mismatch);
        resolvedFileName = resolvedFileName ?? basename(filePath);
        fileSize = buffer.byteLength;
        sha256 = createHash("sha256").update(buffer).digest("hex");
        fileBytes = buffer;
        if (!classifyDirectUpload(resolvedFileName, mimeType)) resolvedFileBase64 = buffer.toString("base64");
      } else {
        const buffer = Buffer.from(fileBase64 as string, "base64");
        const mismatch = imageMagicMismatch(buffer, mimeType);
        if (mismatch) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Decoded data is not a valid ${mimeType} image (leading bytes don't match). The base64 was likely corrupted or double-encoded — re-read/re-encode the file and retry.`,
              },
            ],
          };
        }
        fileSize = buffer.byteLength;
        sha256 = createHash("sha256").update(buffer).digest("hex");
        resolvedFileBase64 = fileBase64 as string;
      }

      const direct = classifyDirectUpload(resolvedFileName, mimeType);
      if (direct) {
        const bytes = filePath ? fileBytes! : Buffer.from(fileBase64 as string, "base64");
        const res = await uploadDirect({
          post: (p, b) => api.post(p, b),
          brandId: id,
          bytes,
          fileName: resolvedFileName ?? "upload",
          name,
          description,
          tags,
          ...direct,
        });
        const r = res as any;
        return uploadedAsset(r?.asset ?? r);
      }
      const tooBig = oversizeBase64Message(fileSize);
      if (tooBig) return { content: [{ type: "text" as const, text: tooBig }] };

      const data = await api.post<any>(apiPath`/api/agent/v1/brands/${id}/assets`, {
        fileBase64: resolvedFileBase64,
        fileName: resolvedFileName,
        name,
        description,
        tags,
        mimeType,
        fileSize,
        sha256,
      });
      return uploadedAsset(data?.asset ?? data);
    }
  );

  // ── Upload asset — chunked flow (begin) ────────────────────────────────────
  server.tool(
    "upload_asset_begin",
    "Start a chunked upload of base64 content, for large files where a single fileBase64 in upload_asset can be truncated. Then call upload_asset_chunk per chunk in order, then upload_asset_finish. uploadId expires after 10 min idle. Limits: 10MB; documents (pdf, doc, docx, txt) about 50MB. " +
      (hosted ? "Videos can't be chunked: use import_asset_from_url with a public URL." : "Videos (up to 500MB) can't be chunked: use upload_asset with filePath."),
    {
      fileName: z.string().max(300).describe("With extension, e.g. logo.png."),
      fileSize: z.number().optional().describe("Decoded byte length. Recommended, detects truncation."),
      sha256: z.string().max(128).optional().describe("Hex digest of the decoded bytes. Recommended, verifies integrity."),
      mimeType: z.string().max(200).optional().describe("e.g. image/png"),
      name: z.string().max(300).optional().describe("Display name"),
      description: z.string().max(4000).optional(),
      tags: z.array(z.string().max(100)).max(50).optional(),
      brandId: brandOpt,
    },
    async ({ fileName, fileSize, sha256, mimeType, name, description, tags, brandId }) => {
      const id = requireBrandId(brandId);
      if (!isBrandId(id)) return refuse("brandId is not a brand id. Use one from list_brands.");
      const metaChars = [fileName, mimeType, name, description, sha256, id, ...(tags ?? [])].reduce(
        (sum, value) => sum + (value?.length ?? 0),
        0
      );
      const uploadId = randomUUID();
      try {
        uploads.add(uploadId, {
          fileName,
          mimeType,
          name,
          description,
          tags,
          brandId: id,
          expectedSize: fileSize,
          expectedSha256: sha256,
          chunks: new Map(),
          owner: uploadOwner(),
          lastActivity: Date.now(),
          totalBufferedBytes: metaChars,
          metaChars,
        });
      } catch (err) {
        if (err instanceof UploadLimitError) return { content: [{ type: "text" as const, text: err.message }], isError: true };
        throw err;
      }
      const recommendedChunkChars = 16000;
      const result = {
        uploadId,
        recommendedChunkChars,
        hint: `Base64-encode the file, split the base64 string into ordered chunks of at most ${recommendedChunkChars} characters each, then call upload_asset_chunk once per chunk with index starting at 0 and increasing contiguously. After the last chunk, call upload_asset_finish with this uploadId.`,
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  // ── Upload asset — chunked flow (chunk) ─────────────────────────────────────
  server.tool(
    "upload_asset_chunk",
    "Send one base64 chunk of a file started with upload_asset_begin. Send in order from index 0, no gaps.",
    {
      uploadId: z.string().describe("From upload_asset_begin"),
      index: z.number().int().min(0),
      fileBase64Chunk: z.string().describe("Slice of the file's full base64 string"),
    },
    async ({ uploadId, index, fileBase64Chunk }) => {
      const entry = uploads.get(uploadId, uploadOwner());
      if (!entry) return unknownUpload(uploadId);
      if (entry.finishing) return beingFinished();
      if (!isBase64Text(fileBase64Chunk)) {
        return refuse("Chunk is not base64. Send only a slice of the file's base64 string, without a data: prefix.");
      }

      try {
        uploads.setChunk(uploadId, entry, index, fileBase64Chunk);
      } catch (err) {
        if (err instanceof UploadLimitError) return { content: [{ type: "text" as const, text: err.message }], isError: true };
        throw err;
      }
      const result = {
        uploadId,
        received: entry.chunks.size,
        bufferedBase64Chars: entry.totalBufferedBytes - entry.metaChars,
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  // ── Upload asset — chunked flow (finish) ────────────────────────────────────
  server.tool(
    "upload_asset_finish",
    "Finish a chunked upload: verifies integrity and adds the asset to the brand library. Returns asset ID and URL.",
    { uploadId: z.string().describe("From upload_asset_begin.") },
    async ({ uploadId }) => {
      const entry = uploads.get(uploadId, uploadOwner());
      if (!entry) return unknownUpload(uploadId);
      if (entry.finishing) return beingFinished();
      entry.finishing = true;
      try {
      const total = entry.chunks.size;
      const missing: number[] = [];
      for (let i = 0; i < total; i++) {
        if (!entry.chunks.has(i)) missing.push(i);
      }
      if (missing.length > 0) {
        return {
          content: [{ type: "text" as const, text: `Chunk sequence has gaps at index ${missing.join(", ")}. Resend the missing chunk(s) via upload_asset_chunk, then call upload_asset_finish again.` }],
        };
      }

      const parts: string[] = [];
      for (let i = 0; i < total; i++) {
        parts.push(entry.chunks.get(i) as string);
      }
      const full = parts.join("");
      const decoded = Buffer.from(full, "base64");

      if (entry.expectedSize !== undefined && decoded.byteLength !== entry.expectedSize) {
        uploads.delete(uploadId);
        return {
          content: [
            {
              type: "text" as const,
              text: `Reassembled file appears truncated or corrupt: expected ${entry.expectedSize} bytes, got ${decoded.byteLength} bytes. The upload has been discarded — start over with upload_asset_begin.`,
            },
          ],
        };
      }

      const fileSize = decoded.byteLength;
      const sha256 = createHash("sha256").update(decoded).digest("hex");

      if (entry.expectedSha256 !== undefined && sha256.toLowerCase() !== entry.expectedSha256.toLowerCase()) {
        uploads.delete(uploadId);
        return {
          content: [
            {
              type: "text" as const,
              text: `Reassembled file appears truncated or corrupt: sha256 mismatch (expected ${entry.expectedSha256}, got ${sha256}). The upload has been discarded — start over with upload_asset_begin.`,
            },
          ],
        };
      }

      const magicMismatch = imageMagicMismatch(decoded, entry.mimeType);
      if (magicMismatch) {
        uploads.delete(uploadId);
        return {
          content: [
            {
              type: "text" as const,
              text: `Decoded data is not a valid ${entry.mimeType} image (leading bytes don't match). The base64 was likely corrupted or double-encoded — the upload has been discarded, start over with upload_asset_begin using a correct encode.`,
            },
          ],
        };
      }

      const direct = classifyDirectUpload(entry.fileName, entry.mimeType);
      if (direct) {
        const res = (await uploadDirect({
          post: (p, b) => api.post(p, b),
          brandId: entry.brandId as string,
          bytes: decoded,
          fileName: entry.fileName ?? "upload",
          name: entry.name,
          description: entry.description,
          tags: entry.tags,
          ...direct,
        })) as any;
        uploads.delete(uploadId);
        return uploadedAsset(res?.asset ?? res);
      }
      const tooBig = oversizeBase64Message(fileSize);
      if (tooBig) {
        uploads.delete(uploadId);
        return { content: [{ type: "text" as const, text: tooBig }] };
      }

      const data = await api.post<any>(apiPath`/api/agent/v1/brands/${entry.brandId as string}/assets`, {
        fileBase64: full,
        fileName: entry.fileName,
        name: entry.name,
        description: entry.description,
        tags: entry.tags,
        mimeType: entry.mimeType,
        fileSize,
        sha256,
      });
      uploads.delete(uploadId);
      return uploadedAsset(data?.asset ?? data);
      } finally {
        // Deleted uploads are gone; an upload kept after a retryable failure can be finished again.
        entry.finishing = false;
      }
    }
  );

  // ── Upload asset — chunked flow (abort) ─────────────────────────────────────
  server.tool(
    "upload_asset_abort",
    "Cancel a chunked asset upload in progress and discard any buffered chunks.",
    { uploadId: z.string().describe("Upload ID returned by upload_asset_begin") },
    async ({ uploadId }) => {
      // Its bytes stay counted until finish returns.
      if (uploads.get(uploadId, uploadOwner())?.finishing) return beingFinished();
      const found = uploads.delete(uploadId, uploadOwner());
      return {
        content: [
          {
            type: "text" as const,
            text: found ? `Upload ${uploadId} aborted and buffered chunks discarded.` : `No in-progress upload found for uploadId ${uploadId}; nothing to abort.`,
          },
        ],
      };
    }
  );

  // ── Import asset from URL ─────────────────────────────────────────────────
  server.tool(
    "import_asset_from_url",
    "Import an image, video or PDF from a public URL into the brand library. Videos can be put in spotlight media slots with assign_asset_to_slot (feature.hero, feature.row.{stp_id}.media, guide.hero, guide.step.{stp_id}.media, usecase.hero, usecase.row.{stp_id}.media).",
    {
      url: z.string().url().describe("Public file URL"),
      name: z.string().optional().describe("Display name"),
      description: z.string().optional(),
      tags: z.array(z.string()).optional(),
      type: z.enum(["IMAGE", "VIDEO", "DOCUMENT", "LINK", "LOTTIE"]).optional().describe("Defaults from the file's content-type."),
      thumbnailUrl: z.string().url().optional().describe("Custom thumbnail"),
      assetType: z.string().optional().describe("Source tag, e.g. 'google-image' for a search_web_images result."),
      brandId: brandOpt,
    },
    async ({ url, name, description, tags, type, thumbnailUrl, assetType, brandId }) => {
      const id = requireBrandId(brandId);
      const resolvedTags = assetType ? Array.from(new Set([...(tags ?? []), assetType])) : tags;
      const data = await api.post<any>(apiPath`/api/agent/v1/brands/${id}/assets`, {
        url,
        name,
        description,
        tags: resolvedTags,
        type,
        thumbnailUrl,
      });
      const a = data?.asset ?? data;
      return { content: [{ type: "text" as const, text: JSON.stringify(slimAsset(a), null, 2) }] };
    }
  );

  // ── Import assets from URL list ────────────────────────────────────────────
  // import_assets_csv is the old name, kept for existing clients on /mcp.
  const importFromUrls = [
    ["import_assets_from_urls", "Batch-import assets into the brand library from a list of public URLs."],
    ["import_assets_csv", "Deprecated: use import_assets_from_urls."],
  ] as const;
  for (const [toolName, toolDescription] of importFromUrls) {
    server.tool(
      toolName,
      toolDescription,
      {
        urls: z.array(z.string().url()).min(1).max(50).describe("Public asset URLs"),
        detail: detailParam("short"),
        brandId: brandOpt,
      },
      async ({ urls, detail, brandId }) => {
        const id = requireBrandId(brandId);
        const data = await api.post<any>(apiPath`/api/agent/v1/brands/${id}/assets/import-urls`, { urls });
        const dataRec = data as Record<string, unknown>;
        const result = {
          imported: dataRec.imported ?? 0,
          errors: dataRec.errors ?? [],
          detail,
          assets: projectList(detail, (dataRec.assets ?? []) as Record<string, unknown>[], assetProjector),
        };
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      }
    );
  }

  // ── Tag asset ─────────────────────────────────────────────────────────────
  // The server's AssetPatchBody (PostKing src/agent/schemas/visuals.ts) only
  // supports a full-replace `tags` array — there is no server-side
  // addTags/removeTags delta endpoint (the dashboard's edit modal works the
  // same way: it PUTs the whole re-parsed tags array). So this tool computes
  // the delta client-side: read the asset's current tags, apply add/remove,
  // then PATCH the resulting full array. Keeping addTags/removeTags as the
  // tool's public params (rather than making callers pass a whole array) is
  // much friendlier for an agent.
  //
  // Race window: between the GET and the PATCH, another writer could change
  // this asset's tags; this PATCH only sends `tags`, so it can't clobber
  // name/description/isActive, but it can still overwrite a concurrent
  // tag change with a stale base (last-write-wins on `tags` only). No lock
  // or version check exists server-side to guard this, and none is added
  // here — same exposure the dashboard's edit modal already has today.
  // A failed/missing read (e.g. the asset doesn't exist, or a network/auth
  // error) throws an ApiError from `api.get`, which propagates as the tool's
  // error result — same as every other tool in this file that reads before
  // acting; no special handling is added.
  server.tool(
    "tag_asset",
    "Add and/or remove tags on an asset.",
    {
      assetId: z.string(),
      addTags: z.array(z.string()).optional(),
      removeTags: z.array(z.string()).optional(),
      brandId: brandOpt,
    },
    async ({ assetId, addTags, removeTags, brandId }) => {
      const id = requireBrandId(brandId);
      if (!addTags?.length && !removeTags?.length) {
        return {
          content: [{ type: "text" as const, text: "Provide at least one of addTags or removeTags." }],
        };
      }
      const existing = await api.get<any>(apiPath`/api/agent/v1/brands/${id}/assets/${assetId}`);
      const existingAsset = existing?.asset ?? existing;
      const currentTags = ((existingAsset?.tags ?? []) as string[]).slice();
      const removeSet = new Set(removeTags ?? []);
      const nextTags = currentTags.filter((t) => !removeSet.has(t));
      for (const t of addTags ?? []) {
        if (!nextTags.includes(t)) nextTags.push(t);
      }
      const data = await api.patch<any>(apiPath`/api/agent/v1/brands/${id}/assets/${assetId}`, { tags: nextTags });
      const a = data?.asset ?? data;
      return { content: [{ type: "text" as const, text: JSON.stringify(slimAsset(a), null, 2) }] };
    }
  );

  // ── Update asset ──────────────────────────────────────────────────────────
  // Covers the AssetPatchBody fields tag_asset deliberately doesn't touch
  // (name, description, isActive) — see the comment above tag_asset. Kept as
  // a separate tool rather than folded into tag_asset, whose name promises
  // tagging only; this one leaves tags untouched (use tag_asset for those).
  server.tool(
    "update_asset",
    "Update an asset's name, description or active status. For tags use tag_asset.",
    {
      assetId: z.string(),
      name: z.string().min(1).optional(),
      description: z.string().optional(),
      isActive: z.boolean().optional().describe("false soft-hides the asset, true reactivates it"),
      brandId: brandOpt,
    },
    async ({ assetId, name, description, isActive, brandId }) => {
      const id = requireBrandId(brandId);
      if (name === undefined && description === undefined && isActive === undefined) {
        return {
          content: [{ type: "text" as const, text: "Provide at least one of name, description, or isActive." }],
        };
      }
      const body: Record<string, unknown> = {};
      if (name !== undefined) body.name = name;
      if (description !== undefined) body.description = description;
      if (isActive !== undefined) body.isActive = isActive;
      const data = await api.patch<any>(apiPath`/api/agent/v1/brands/${id}/assets/${assetId}`, body);
      const a = data?.asset ?? data;
      return { content: [{ type: "text" as const, text: JSON.stringify(slimAsset(a), null, 2) }] };
    }
  );

  // ── Delete asset ──────────────────────────────────────────────────────────
  server.tool(
    "delete_asset",
    "Delete a brand library asset. Soft delete by default (file kept). hard: true also removes the file from storage, cannot be undone. Requires confirm: true.",
    {
      assetId: z.string(),
      confirm: z.literal(true),
      hard: z.boolean().optional(),
      brandId: brandOpt,
    },
    async ({ assetId, hard, brandId }) => {
      const id = requireBrandId(brandId);
      await api.delete(apiPath`/api/agent/v1/brands/${id}/assets/${assetId}${apiQuery(hard ? new URLSearchParams({ hard: "true" }) : undefined)}`);
      return {
        content: [{ type: "text" as const, text: hard ? `Asset ${assetId} deleted and its file removed from storage.` : `Asset ${assetId} removed from library (soft-deleted; file kept).` }],
      };
    }
  );

  // ── List asset tags ───────────────────────────────────────────────────────
  server.tool(
    "list_asset_tags",
    "List all unique tags used across the brand's asset library.",
    { brandId: brandOpt },
    async ({ brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<any>(apiPath`/api/agent/v1/brands/${id}/assets/tags`);
      const tags: string[] = data?.tags ?? [];
      return { content: [{ type: "text" as const, text: JSON.stringify(tags, null, 2) }] };
    }
  );

  // ── Suggest assets for post ───────────────────────────────────────────────
  server.tool(
    "suggest_assets_for_post",
    "Suggest brand library assets matching a post's content or topic.",
    {
      context: z.string().describe("Post content or topic"),
      type: z.enum(["IMAGE", "DOCUMENT", "VIDEO", "LINK", "LOTTIE"]).optional(),
      limit: z.number().int().min(1).max(20).optional().default(5),
      brandId: brandOpt,
    },
    async ({ context, type, limit, brandId }) => {
      const id = requireBrandId(brandId);
      const params = new URLSearchParams({ context });
      if (type) params.set("type", type);
      if (limit) params.set("limit", String(limit));
      const data = await api.get<any>(
        apiPath`/api/agent/v1/brands/${id}/assets/suggestions${apiQuery(params)}`
      );
      const suggestions = (data?.suggestions ?? data?.assets ?? []).map(slimAsset);
      return { content: [{ type: "text" as const, text: JSON.stringify(suggestions, null, 2) }] };
    }
  );

  // ── Search stock images ───────────────────────────────────────────────────
  server.tool(
    "search_stock_images",
    "Search stock photo/video libraries; returns URLs and descriptions. Add a result to the library with import_asset_from_url.",
    {
      query: z.string().describe("e.g. 'startup team meeting'"),
      platform: z.string().optional().describe("Sizes images for this platform, e.g. 'linkedin'"),
      detail: detailParam("short"),
      brandId: brandOpt,
    },
    async ({ query, platform, detail, brandId }) => {
      const id = requireBrandId(brandId);
      const body: Record<string, unknown> = { query };
      if (platform) body.medium = platform;
      const data = await api.post<any>(
        apiPath`/api/agent/v1/brands/${id}/assets/search-stock`,
        body
      );
      const rawResults = (data?.results ?? data?.photos ?? []) as Record<string, unknown>[];
      const result = { count: rawResults.length, detail, results: projectList(detail, rawResults, stockProjector) };
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );
}
