import { readFileSync, writeFileSync, mkdirSync, unlinkSync, chmodSync } from "fs";
import { homedir } from "os";
import { join } from "path";

const CREDENTIALS_DIR = join(homedir(), ".postking");
const CREDENTIALS_FILE = join(CREDENTIALS_DIR, "credentials.json");

interface Credentials {
  token: string;
}

export function loadStoredToken(): string | null {
  try {
    const raw = readFileSync(CREDENTIALS_FILE, "utf-8");
    const creds = JSON.parse(raw) as Credentials;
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
export function saveToken(token: string, dir: string = CREDENTIALS_DIR): void {
  const file = join(dir, "credentials.json");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  writeFileSync(file, JSON.stringify({ token }, null, 2), { encoding: "utf-8", mode: 0o600 });
  chmodSync(file, 0o600);
}

export function deleteToken(): void {
  try {
    unlinkSync(CREDENTIALS_FILE);
  } catch {
    // already gone
  }
}
