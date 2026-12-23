/**
 * What `upload_asset` accepts beyond the folder and name rules in localFile.ts,
 * and the base64 check for chunked uploads.
 *
 * The stored file is readable by anyone who has its address, so:
 *  - documents, text, JSON and zip files are read from disk only inside a folder
 *    the person listed in POSTKING_UPLOAD_DIRS;
 *  - media content must be what its extension says;
 *  - a claimed file name or mime type must agree with the real file.
 */
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, extname, isAbsolute, relative, resolve, sep } from "node:path";

export const PUBLIC_FILE_NOTE = "The stored file is public: anyone with its address can read it.";

/** Linear: looks for one character outside the base64 (and base64url) alphabet and line breaks. */
export function isBase64Text(value: string): boolean {
  return !/[^A-Za-z0-9+/=_\- \t\r\n]/.test(value);
}

type Kind = "image" | "video" | "document";

const EXTENSIONS: Record<string, { kind: Kind; mimes: string[] }> = {
  ".jpg": { kind: "image", mimes: ["image/jpeg", "image/jpg"] },
  ".jpeg": { kind: "image", mimes: ["image/jpeg", "image/jpg"] },
  ".png": { kind: "image", mimes: ["image/png"] },
  ".webp": { kind: "image", mimes: ["image/webp"] },
  ".gif": { kind: "image", mimes: ["image/gif"] },
  ".avif": { kind: "image", mimes: ["image/avif"] },
  ".svg": { kind: "image", mimes: ["image/svg+xml"] },
  ".ico": { kind: "image", mimes: ["image/x-icon", "image/vnd.microsoft.icon"] },
  ".mp4": { kind: "video", mimes: ["video/mp4"] },
  ".m4v": { kind: "video", mimes: ["video/x-m4v", "video/mp4"] },
  ".mov": { kind: "video", mimes: ["video/quicktime", "video/mp4"] },
  ".webm": { kind: "video", mimes: ["video/webm"] },
  ".avi": { kind: "video", mimes: ["video/x-msvideo"] },
  ".pdf": { kind: "document", mimes: ["application/pdf"] },
  ".doc": { kind: "document", mimes: ["application/msword"] },
  ".docx": { kind: "document", mimes: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"] },
  ".txt": { kind: "document", mimes: ["text/plain"] },
  ".json": { kind: "document", mimes: ["application/json"] },
  ".zip": { kind: "document", mimes: ["application/zip", "application/x-zip-compressed"] },
};

async function inNamedFolder(realFile: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  for (const raw of (env.POSTKING_UPLOAD_DIRS ?? "").split(delimiter)) {
    const named = raw.trim();
    if (!named) continue;
    const root = await realpath(resolve(named.replace(/^~(?=$|\/|\\)/, homedir()))).catch(() => null);
    if (!root) continue;
    const rel = relative(root, realFile);
    if (rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return true;
  }
  return false;
}

/** Why this file may not be uploaded, judged before it is read; null when it may. */
export async function localFileRefusal(
  realFile: string,
  claimed: { fileName?: string; mimeType?: string },
  env: NodeJS.ProcessEnv = process.env
): Promise<string | null> {
  const ext = extname(realFile).toLowerCase();
  const real = EXTENSIONS[ext];
  if (!real) return `Refusing to upload: ${ext || "a file without an extension"} is not a type PostKing accepts.`;

  if (real.kind === "document" && !(await inNamedFolder(realFile, env))) {
    return (
      `Refusing to upload a ${ext} file from this folder. ${PUBLIC_FILE_NOTE} Documents, text, JSON and zip files are only read ` +
      "from folders the user names in POSTKING_UPLOAD_DIRS. Ask the user to add the folder to that setting of the MCP server and restart it."
    );
  }
  const claimedExt = extname(claimed.fileName ?? "").toLowerCase();
  if (claimedExt) {
    const named = EXTENSIONS[claimedExt];
    // Media may be renamed within its kind; a document keeps its own extension.
    const agrees = named?.kind === real.kind && (real.kind !== "document" || claimedExt === ext);
    if (!agrees) return `Refusing to upload: fileName says ${claimedExt} but the file is ${ext}.`;
  }
  const mime = claimed.mimeType?.split(";")[0].trim().toLowerCase();
  if (mime) {
    const allowed =
      real.kind === "document"
        ? real.mimes
        : Object.values(EXTENSIONS).filter((e) => e.kind === real.kind).flatMap((e) => e.mimes);
    if (!allowed.includes(mime)) return `Refusing to upload: mimeType ${mime} does not match the ${ext} file.`;
  }
  return null;
}

const ascii = (bytes: Buffer, start: number, end: number) => bytes.toString("latin1", start, end);
const hex = (bytes: Buffer, end: number) => bytes.toString("hex", 0, end);

/** The mime type the leading bytes show, for media. */
function sniff(bytes: Buffer): string | null {
  if (hex(bytes, 3) === "ffd8ff") return "image/jpeg";
  if (hex(bytes, 8) === "89504e470d0a1a0a") return "image/png";
  if (ascii(bytes, 0, 4) === "GIF8") return "image/gif";
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return "image/webp";
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "AVI ") return "video/x-msvideo";
  if (hex(bytes, 4) === "00000100") return "image/x-icon";
  if (hex(bytes, 4) === "1a45dfa3") return "video/webm";
  if (ascii(bytes, 4, 8) === "ftyp") return /^avi[fs]/.test(ascii(bytes, 8, 12)) ? "image/avif" : "video/mp4";
  if (["moov", "mdat", "wide", "free", "skip"].includes(ascii(bytes, 4, 8))) return "video/quicktime";
  const head = bytes.toString("utf8", 0, 65536).replace(/^\uFEFF/, "").trimStart();
  if (head.startsWith("<") && head.includes("<svg")) return "image/svg+xml";
  return null;
}

/** Why the bytes are not what the file (and the claimed mime type) says; null when they are. */
export function contentRefusal(realFile: string, bytes: Buffer, mimeType?: string): string | null {
  const ext = extname(realFile).toLowerCase();
  const real = EXTENSIONS[ext];
  if (!real || real.kind === "document") return null;
  const found = sniff(bytes);
  const kind = found?.split("/")[0];
  // An SVG is text, so it only passes under its own extension and mime type.
  const svg = (value: string | undefined) => value?.split(";")[0].trim().toLowerCase() === "image/svg+xml";
  const svgAgrees = (found === "image/svg+xml") === (ext === ".svg") && (mimeType === undefined || svg(mimeType) === (ext === ".svg"));
  if (kind !== real.kind || !svgAgrees) {
    return `Refusing to upload: the content of this ${ext} file is not a valid ${real.kind} of that type.`;
  }
  return null;
}
