import { readFileSync, writeFileSync, mkdirSync, unlinkSync, chmodSync } from "fs";
import { homedir } from "os";
import { join } from "path";

const CREDENTIALS_DIR = join(homedir(), ".postking");
const CREDENTIALS_FILE = join(CREDENTIALS_DIR, "credentials.json");

export const DEFAULT_API_URL = "https://try.postking.app";

interface Credentials {
  token: string;
  /** API the token was issued by. Files written by older versions lack it. */
  apiUrl?: string;
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * The saved token, only when `apiUrl` is the origin that issued it, so a changed
 * API URL never receives it. A file without an origin counts as the default
 * (production) one. A mismatch leaves the file untouched.
 */
export function loadStoredToken(apiUrl: string, dir: string = CREDENTIALS_DIR): string | null {
  try {
    const raw = readFileSync(join(dir, "credentials.json"), "utf-8");
    const creds = JSON.parse(raw) as Credentials;
    const issuer = originOf(creds.apiUrl ?? DEFAULT_API_URL);
    if (!issuer || issuer !== originOf(apiUrl)) return null;
    return creds.token ?? null;
  } catch {
    return null;
  }
}

/**
 * Saves the token owner-only: directory 0700, file 0600. `mode` on mkdir/write
 * only applies to newly created entries, so existing ones (older versions
 * wrote them world-readable) are chmod-ed explicitly.
 */
export function saveToken(token: string, apiUrl: string, dir: string = CREDENTIALS_DIR): void {
  const file = join(dir, "credentials.json");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  writeFileSync(file, JSON.stringify({ token, apiUrl }, null, 2), { encoding: "utf-8", mode: 0o600 });
  chmodSync(file, 0o600);
}

export function deleteToken(): void {
  try {
    unlinkSync(CREDENTIALS_FILE);
  } catch {
    // already gone
  }
}
