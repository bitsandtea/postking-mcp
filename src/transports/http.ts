/**
 * Streamable HTTP transport (per the MCP spec) for hosted deployments.
 *
 * OAuth RS behavior (RFC 9728 + RFC 6750):
 *  - GET /.well-known/oauth-protected-resource   → resource metadata document
 *  - GET /.well-known/oauth-protected-resource/mcp → same document (alias)
 *  - POST /mcp with no / invalid bearer           → 401 + WWW-Authenticate
 *  - POST /mcp with valid bearer                  → introspect, then handle
 *  - /mcp/lite behaves like /mcp but lists fewer tools (see ../lite.ts); its
 *    metadata document is also served under /.well-known/oauth-protected-resource/mcp/lite
 *
 *  - /chatgpt is its own resource (see ../chatgpt.ts): same OAuth handling, tokens
 *    must carry its audience, metadata at /.well-known/oauth-protected-resource/chatgpt
 *
 * Every request binds the validated bearer and the MCP session ID into
 * AsyncLocalStorage so tools can read them without touching process.env.
 *
 * GET /.well-known/mcp/server-card.json → static tool listing so scanners
 * that can't complete the OAuth dance (e.g. Smithery) can still index the
 * server. Generated once by driving the real McpServer through an in-memory
 * client, so it can never drift from the actual registered tools.
 */
import http from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createServer } from "../server.js";
import {
  runWithToken,
  runWithSession,
  runWithUserId,
  runWithClient,
  oauthConfig,
  chatgptResourceUri,
  type ClientContext,
} from "../config.js";
import { introspectToken, clientKeyOf, allowedBrandIdsOf } from "../oauth/introspect.js";
import { deleteSessionState } from "../state.js";
import { BodyError, assertContentLength, maxBodyBytes, readJsonBody, sendBodyError } from "./body.js";
import { BodyBudget, budgetForBodyLimit, type BodyBudgetLimits } from "./bodyBudget.js";
import { SessionTable, sessionLimitsFromEnv, type TrackedSession } from "./sessionTable.js";

const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "../../package.json");
const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version: string };

let serverCardPromise: Promise<string> | undefined;

async function buildServerCard(): Promise<string> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "postking-mcp-server-card-generator", version: pkg.version });
  const server = createServer();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  const { tools } = await client.listTools();
  await client.close();
  await server.close();

  return JSON.stringify({
    serverInfo: { name: "postking", version: pkg.version },
    authentication: { required: true, schemes: ["oauth2"] },
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
    resources: [],
    prompts: [],
  });
}

interface SessionEntry extends TrackedSession {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  /** Path the session was opened on; its id is not valid on the other paths. */
  path: string;
  token: string;
  sessionId: string;
  /** Introspected user the session was opened by; other users may not reuse it. */
  userId: string | null;
}

/** A session may only be used by the user who opened it. */
export function sessionBelongsToUser(entry: { userId: string | null }, userId: string | null): boolean {
  return entry.userId !== null && entry.userId === userId;
}

const METADATA_PATHS = new Set([
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-protected-resource/mcp/lite",
  "/.well-known/oauth-protected-resource/chatgpt",
]);

const MCP_PATHS = new Set(["/mcp", "/mcp/lite", "/chatgpt"]);

const sessions = new SessionTable<SessionEntry>(sessionLimitsFromEnv());

/** How long a body stays charged when the client hangs up while its call is still running. */
const ABANDONED_BODY_HOLD_MS = 60_000;
/** Longer than any tool call runs. */
const MAX_BODY_HOLD_MS = 15 * 60_000;

function closeEvicted(entries: SessionEntry[]): void {
  for (const e of entries) {
    e.server.close().catch(() => {});
  }
}

function extractBearer(req: http.IncomingMessage): string | null {
  const header = req.headers["authorization"];
  if (!header || Array.isArray(header)) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : null;
}

/**
 * Derive the resource base URL (without /mcp suffix) for use in
 * WWW-Authenticate challenges and the well-known document.
 */
function resourceBaseUrl(): string {
  const uri = oauthConfig.resourceUri;
  return uri.endsWith("/mcp") ? uri.slice(0, -4) : uri;
}

function sendUnauthorized(res: http.ServerResponse, chatgpt: boolean): void {
  const base = resourceBaseUrl();
  const suffix = chatgpt ? "/chatgpt" : "";
  res.writeHead(401, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource${suffix}"`,
  });
  res.end(JSON.stringify({ error: "unauthorized", error_description: "Bearer token required" }));
}

/**
 * Per the MCP Streamable HTTP spec, a request that carries an `mcp-session-id`
 * the server no longer recognizes (e.g. after a redeploy wiped the in-memory
 * session map) must get a 404. The client is then required to transparently
 * start a new session (send InitializeRequest again) rather than surface a
 * broken-connector error to the user.
 */
function sendSessionNotFound(res: http.ServerResponse): void {
  res.writeHead(404, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
  });
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Session not found" },
      id: null,
    })
  );
}

function sendResourceMetadata(res: http.ServerResponse, resource: string): void {
  const body = JSON.stringify({
    resource,
    authorization_servers: [oauthConfig.asIssuer],
    scopes_supported: ["read", "write"],
    bearer_methods_supported: ["header"],
  });
  res.writeHead(200, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    "cache-control": "public, max-age=3600",
  });
  res.end(body);
}

export interface HttpTransportOptions {
  port: number;
  healthPath?: string;
  bodyBudget?: BodyBudgetLimits;
}

export async function runHttp(opts: HttpTransportOptions): Promise<http.Server> {
  const { port, healthPath = "/health" } = opts;
  const bodies = new BodyBudget(opts.bodyBudget ?? budgetForBodyLimit(maxBodyBytes()));

  const httpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://localhost:${port}`);

      // ── Health check ────────────────────────────────────────────────────────
      if (url.pathname === healthPath) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          status: "ok",
          service: "postking-mcp",
          transport: "http",
          timestamp: new Date().toISOString(),
        }));
        return;
      }

      // ── OpenAI Apps domain verification ─────────────────────────────────────
      // Plain-text token only, no auth. The token is public by design (OpenAI
      // fetches it from this URL); the env var overrides it if the dashboard
      // ever issues a new one.
      if (req.method === "GET" && url.pathname === "/.well-known/openai-apps-challenge") {
        const challenge =
          process.env.OPENAI_APPS_CHALLENGE?.trim() || "w0CJ-rUmxBp3yvbkBKSTxJNI7Zz_TojVez0dsZKg7MA";
        if (!challenge) {
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          res.end("not configured");
          return;
        }
        res.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "access-control-allow-origin": "*",
          "cache-control": "no-store",
        });
        res.end(challenge);
        return;
      }

      // ── Static server card (SEP-1649) for scanners that can't do OAuth ──────
      if (req.method === "GET" && url.pathname === "/.well-known/mcp/server-card.json") {
        if (!serverCardPromise) serverCardPromise = buildServerCard();
        try {
          const body = await serverCardPromise;
          res.writeHead(200, {
            "content-type": "application/json",
            "access-control-allow-origin": "*",
            "cache-control": "public, max-age=3600",
          });
          res.end(body);
        } catch (err) {
          serverCardPromise = undefined;
          throw err;
        }
        return;
      }

      // ── RFC 9728 — OAuth Protected Resource Metadata ────────────────────────
      if (req.method === "GET" && METADATA_PATHS.has(url.pathname)) {
        const chatgpt = url.pathname.endsWith("/chatgpt");
        sendResourceMetadata(res, chatgpt ? chatgptResourceUri() : oauthConfig.resourceUri);
        return;
      }

      // ── CORS pre-flight for well-known routes ───────────────────────────────
      if (req.method === "OPTIONS" && METADATA_PATHS.has(url.pathname)) {
        res.writeHead(204, {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, OPTIONS",
          "access-control-allow-headers": "authorization, content-type",
        });
        res.end();
        return;
      }

      // ── MCP endpoint ─────────────────────────────────────────────────────────
      const path = url.pathname;
      if (!MCP_PATHS.has(path)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      const lite = path === "/mcp/lite";
      const chatgpt = path === "/chatgpt";
      const resource = chatgpt ? chatgptResourceUri() : oauthConfig.resourceUri;

      // CORS pre-flight for /mcp — browser-based clients send OPTIONS before POST.
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "POST, OPTIONS",
          "access-control-allow-headers": "authorization, content-type, mcp-session-id",
        });
        res.end();
        return;
      }

      // Refuse an oversized POST before spending anything on it (introspection, sessions).
      if (req.method === "POST") assertContentLength(req);

      // Require a bearer token on the HTTP transport — no anonymous sessions.
      const token = extractBearer(req);
      if (!token) {
        sendUnauthorized(res, chatgpt);
        return;
      }

      // Validate the token via introspection (cached 45 s).
      let userId: string | null = null;
      let client: ClientContext;
      try {
        const introspection = await introspectToken(token, { resource });
        userId = introspection.sub || null;
        client = {
          clientKey: clientKeyOf(token, introspection),
          allowedBrandIds: allowedBrandIdsOf(introspection),
          refreshAllowedBrandIds: async () => allowedBrandIdsOf(await introspectToken(token, { fresh: true, resource })),
        };
      } catch (err) {
        const e = err as Error & { status?: number };
        if (!e.status || e.status === 401) {
          sendUnauthorized(res, chatgpt);
          return;
        }
        // 503 / 500 — introspection endpoint unavailable; surface as 503
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "service_unavailable", error_description: e.message }));
        return;
      }

      // ── Session management ───────────────────────────────────────────────────
      const sessionIdHeader = req.headers["mcp-session-id"];
      const incomingSessionId = Array.isArray(sessionIdHeader)
        ? sessionIdHeader[0]
        : sessionIdHeader;

      let entry: SessionEntry | undefined = incomingSessionId
        ? sessions.get(incomingSessionId)
        : undefined;

      // A session ID that isn't in our in-memory map (e.g. the server was
      // redeployed and lost all sessions) is a spec-defined 404, not a fresh
      // session — the client is expected to transparently re-initialize.
      // Only take this path when a session id was actually presented; no
      // header at all means "start a new session," handled below.
      if (incomingSessionId && !entry) {
        sendSessionNotFound(res);
        return;
      }

      if (entry && (entry.path !== path || !sessionBelongsToUser(entry, userId))) {
        // Same answer as an unknown id, so a guessed id reveals nothing.
        sendSessionNotFound(res);
        return;
      }

      // Read the (size-capped) body before any session is created, so a rejected body costs no session.
      if (res.destroyed) return; // hung up during introspection: "close" will not fire again
      const lease = bodies.open(userId ?? "");
      let dispatched = false;
      // A client that never reads its answer must not hold its share for good.
      const holdLimit = setTimeout(() => lease.release(), MAX_BODY_HOLD_MS).unref();
      res.once("close", () => {
        clearTimeout(holdLimit);
        if (dispatched && !res.writableFinished) setTimeout(() => lease.release(), ABANDONED_BODY_HOLD_MS).unref();
        else lease.release();
      });
      const body = req.method === "POST" ? await readJsonBody(req, maxBodyBytes(), lease) : undefined;

      if (!entry) {
        const admission = sessions.admit(userId, Date.now(), client.clientKey);
        closeEvicted(admission.evicted);
        if (!admission.ok) {
          const status = admission.reason === "global_limit" ? 503 : 429;
          res.writeHead(status, {
            "content-type": "application/json",
            "access-control-allow-origin": "*",
            "retry-after": "60",
          });
          res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: admission.message }, id: null }));
          return;
        }
        const newSessionId = randomUUID();
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => newSessionId,
        });
        const server = createServer(token, { lite, chatgpt });
        entry = {
          transport,
          server,
          path,
          token,
          sessionId: newSessionId,
          userId,
          clientKey: client.clientKey,
          lastActivity: Date.now(),
          inFlight: 0,
        };
        // Registered before the awaited connect so concurrent requests count against the caps.
        sessions.set(newSessionId, entry);
        transport.onclose = () => {
          sessions.delete(newSessionId);
          deleteSessionState(newSessionId);
        };
        try {
          await server.connect(transport);
        } catch (err) {
          sessions.delete(newSessionId);
          throw err;
        }
      }

      // Use THIS request's own validated bearer; never a token another request stored
      // on the shared session entry (a concurrent request could have replaced it).
      entry.token = token;

      // Mark the session busy until the response is done so idle expiry never cuts a live request or stream.
      const currentEntry = entry;
      currentEntry.inFlight++;
      currentEntry.lastActivity = Date.now();
      res.once("close", () => {
        currentEntry.inFlight = Math.max(0, currentEntry.inFlight - 1);
        currentEntry.lastActivity = Date.now();
      });

      // Bind the validated bearer AND the session ID for the duration of this
      // request so all tool calls downstream can read them without process.env.
      dispatched = true;
      await runWithToken(token, () =>
        runWithSession(currentEntry.sessionId, () =>
          runWithUserId(userId, () =>
            runWithClient(client, () => currentEntry.transport.handleRequest(req, res, body))
          )
        )
      );
    } catch (err) {
      if (err instanceof BodyError) {
        sendBodyError(res, req, err);
        return;
      }
      const e = err as Error;
      process.stderr.write(`[http] error: ${e.message}\n`);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({
          error: { code: "INTERNAL", message: e.message || "internal error" },
        }));
      } else {
        res.end();
      }
    }
  });

  // Expire idle sessions even when nobody opens a new one.
  const sweeper = setInterval(() => closeEvicted(sessions.expireIdle()), 60_000);
  sweeper.unref();
  httpServer.on("close", () => clearInterval(sweeper));

  await new Promise<void>((resolve) => httpServer.listen(port, resolve));
  process.stderr.write(
    `PostKing MCP server running on http://0.0.0.0:${port} (health: ${healthPath})\n`
  );
  return httpServer;
}
