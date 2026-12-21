/**
 * Which local files `upload_asset` may read (stdio transport only).
 *
 * The tool reads a path chosen by the model, so it must not become a way to
 * exfiltrate arbitrary files. A path is allowed only when, after resolving
 * symlinks, it is a regular file that
 *   - sits inside an allowed folder: the working directory, the home
 *     Desktop / Downloads / Pictures / Movies / Documents folders, or any
 *     folder listed in POSTKING_UPLOAD_DIRS;
 *   - has no hidden (dot) folder/file name below that folder (.ssh, .aws, .env, ...);
 *   - is a media/document type the PostKing asset API accepts, and
 *   - does not look like a credentials file.
 */
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, extname, isAbsolute, relative, resolve, sep } from "node:path";

/** Extensions the asset API accepts (images, video, documents, lottie json, zip). */
export const ALLOWED_UPLOAD_EXTENSIONS: ReadonlySet<string> = new Set([
  ".jpg", ".jpeg", ".png", ".webp", ".svg", ".avif", ".gif", ".ico",
  ".mp4", ".webm", ".mov", ".avi", ".m4v",
  ".pdf", ".doc", ".docx", ".txt",
  ".json", ".zip",
]);

const DEFAULT_HOME_FOLDERS = ["Desktop", "Downloads", "Pictures", "Movies", "Documents"];
const CREDENTIAL_NAME = /credential|secret|passw|token|private[-_ ]?key|service[-_ ]?account|id_(rsa|dsa|ecdsa|ed25519)|\.env|\.pem$|\.key$|\.p12$|\.pfx$|keystore|kdbx/i;

export interface UploadPathOptions {
  cwd?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
}

export type UploadPathResult = { ok: true; realPath: string } | { ok: false; message: string };

function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~" + sep)) return resolve(home, p.slice(2));
  return p;
}

function allowFolderHelp(): string {
  return "Allowed: the working directory of the MCP server and ~/Desktop, ~/Downloads, ~/Pictures, ~/Movies, ~/Documents. To allow another folder, set POSTKING_UPLOAD_DIRS in the MCP server's environment to a " +
    (delimiter === ":" ? "colon" : "semicolon") +
    "-separated list of folders (for example POSTKING_UPLOAD_DIRS=/path/to/folder) and restart the server.";
}

async function realOrNull(p: string): Promise<string | null> {
  try {
    return await realpath(p);
  } catch {
    return null;
  }
}

/** Real paths of every folder uploads may come from. */
export async function allowedUploadRoots(opts: UploadPathOptions = {}): Promise<string[]> {
  const cwd = opts.cwd ?? process.cwd();
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const candidates: string[] = [];

  const realCwd = await realOrNull(cwd);
  const realHome = await realOrNull(home);
  // A server started from "/" or from the home folder must not make everything below it fair game.
  if (realCwd && realCwd !== realHome && resolve(realCwd, "..") !== realCwd) candidates.push(realCwd);

  for (const name of DEFAULT_HOME_FOLDERS) candidates.push(resolve(home, name));
  for (const raw of (env.POSTKING_UPLOAD_DIRS ?? "").split(delimiter)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const abs = resolve(cwd, expandHome(trimmed, home));
    candidates.push(abs);
  }

  const roots: string[] = [];
  for (const c of candidates) {
    const real = await realOrNull(c);
    if (real && resolve(real, "..") !== real && !roots.includes(real)) roots.push(real);
  }
  return roots;
}

function insideRoot(root: string, file: string): string | null {
  const rel = relative(root, file);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel;
}

/** Resolves `filePath` and decides whether upload_asset may read it. */
export async function resolveUploadPath(filePath: string, opts: UploadPathOptions = {}): Promise<UploadPathResult> {
  const cwd = opts.cwd ?? process.cwd();
  const real = await realOrNull(resolve(cwd, expandHome(filePath, opts.home ?? homedir())));
  if (!real) return { ok: false, message: `Could not read file at ${filePath}: no such file.` };

  const roots = await allowedUploadRoots(opts);
  let rel: string | null = null;
  for (const root of roots) {
    rel = insideRoot(root, real);
    if (rel !== null) break;
  }
  if (rel === null) {
    return { ok: false, message: `Refusing to read ${filePath}: it is outside the folders this server may upload from. ${allowFolderHelp()}` };
  }

  const segments = rel.split(sep);
  if (segments.some((s) => s.startsWith("."))) {
    return { ok: false, message: `Refusing to read ${filePath}: hidden files and folders (names starting with ".") are never uploaded. Copy the file to a normal folder first.` };
  }
  const base = segments[segments.length - 1];
  if (CREDENTIAL_NAME.test(base)) {
    return { ok: false, message: `Refusing to read ${filePath}: the file name looks like a credentials or key file. Rename it if it is really a media file.` };
  }
  const ext = extname(base).toLowerCase();
  if (!ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      message: `Refusing to read ${filePath}: ${ext || "files without an extension"} is not a type PostKing accepts. Allowed: ${[...ALLOWED_UPLOAD_EXTENSIONS].join(" ")}.`,
    };
  }
  const info = await stat(real).catch(() => null);
  if (!info || !info.isFile()) return { ok: false, message: `Refusing to read ${filePath}: it is not a regular file.` };
  return { ok: true, realPath: real };
}
