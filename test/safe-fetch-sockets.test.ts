import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

const local = vi.hoisted(() => ({ port: 0 }));

// The request is built for a public address, then its socket is pointed at a server on 127.0.0.1.
vi.mock("node:http", async (original) => {
  const actual = await original<typeof import("node:http")>();
  return {
    ...actual,
    request: (options: object) => actual.request({ ...options, createConnection: () => connect(local.port, "127.0.0.1") }),
  };
});

import { safeFetch } from "../src/safeFetch.js";

let server: Server;
const sockets: Socket[] = [];

async function serve(onRequest: (socket: Socket, path: string) => void) {
  server = createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    socket.once("data", (data) => onRequest(socket, data.toString().split(" ")[1]));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  local.port = (server.address() as AddressInfo).port;
}

afterEach(() => {
  sockets.splice(0).forEach((s) => s.destroy());
  server.close();
});

const get = (timeoutMs = 2000) => safeFetch("http://93.184.216.34/a", { maxBodyBytes: 1024, timeoutMs });

describe("safeFetch against a misbehaving server", () => {
  it("fails when the server switches protocols", async () => {
    await serve((socket) => socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n"));
    await expect(get()).rejects.toThrow(/switched protocols/);
  });

  it("fails when the server closes without answering", async () => {
    await serve((socket) => socket.end());
    await expect(get()).rejects.toThrow();
  });

  it("closes a redirect whose body never ends", async () => {
    let redirectClosed: Promise<unknown> | undefined;
    await serve((socket, path) => {
      if (path === "/b") return void socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
      redirectClosed = new Promise((r) => socket.once("close", r));
      socket.write("HTTP/1.1 302 Found\r\nLocation: /b\r\nTransfer-Encoding: chunked\r\n\r\n");
      const drip = setInterval(() => socket.write("1\r\nx\r\n"), 10);
      socket.once("close", () => clearInterval(drip));
    });
    expect((await get()).body.toString()).toBe("ok");
    await redirectClosed;
  });
});
