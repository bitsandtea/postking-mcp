/**
 * `fetch` for requests to the PostKing API. A local development API usually has
 * a self-signed certificate, so requests to a loopback https host skip
 * verification; every other connection in the process keeps it.
 */
import https from "node:https";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isLoopbackHttps(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === "https:" && LOOPBACK_HOSTS.has(hostname);
  } catch {
    return false;
  }
}

export async function apiFetch(url: string, init: RequestInit = {}): Promise<Response> {
  if (!isLoopbackHttps(url)) return fetch(url, init);

  // Request serialises the body (JSON string or FormData) and sets its content type.
  const request = new Request(url, init);
  const body = init.body ? Buffer.from(await request.arrayBuffer()) : undefined;
  const headers: Record<string, string> = Object.fromEntries(request.headers);
  if (body) headers["content-length"] = String(body.length);

  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: request.method, headers, rejectUnauthorized: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const status = res.statusCode ?? 502;
        const responseHeaders = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) responseHeaders.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
        const empty = status === 204 || status === 205 || status === 304;
        resolve(new Response(empty ? null : Buffer.concat(chunks), { status, headers: responseHeaders }));
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}
