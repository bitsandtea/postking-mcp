/**
 * Env file loading. Imported first by the entrypoint, before anything reads
 * process.env.
 *
 * Only the hosted HTTP server reads a `.env`, and only the one next to the app.
 * The working directory of a stdio server is whatever folder the user opened,
 * so a file there must never choose the API URL, token or upload folders.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

export function loadHostedEnv(envFile: string, env: NodeJS.ProcessEnv = process.env): void {
  let parsed: Record<string, string>;
  try {
    parsed = dotenv.parse(readFileSync(envFile));
  } catch {
    return; // no file: everything comes from the process environment
  }
  const transport = env.POSTKING_MCP_TRANSPORT ?? parsed.POSTKING_MCP_TRANSPORT;
  if (transport?.toLowerCase() !== "http") return;
  for (const [key, value] of Object.entries(parsed)) {
    env[key] ??= value;
  }
}

// `src/` (tsx) and `dist/` both sit one level below the package root.
loadHostedEnv(fileURLToPath(new URL("../.env", import.meta.url)));
