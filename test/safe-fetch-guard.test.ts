import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const dns = vi.hoisted(() => ({ lookup: vi.fn(), resolve4: vi.fn(), resolve6: vi.fn(), request: vi.fn() }));

vi.mock("node:dns/promises", () => ({
  lookup: dns.lookup,
  Resolver: class {
    resolve4 = dns.resolve4;
    resolve6 = dns.resolve6;
  },
}));
vi.mock("node:os", () => ({
  networkInterfaces: () => ({ eth0: [{ address: "203.0.113.7" }, { address: "2001:db8::7" }] }),
}));
vi.mock("node:http", () => ({ request: dns.request }));
vi.mock("node:https", () => ({ request: dns.request }));

import { safeFetch } from "../src/safeFetch.js";
import { readJsonBody } from "../src/transports/body.js";

const get = (url: string) => safeFetch(url, { maxBodyBytes: 1024, timeoutMs: 500 });

beforeEach(() => {
  vi.resetAllMocks();
  dns.request.mockImplementation(() => {
    throw new Error("connected");
  });
  dns.resolve6.mockRejectedValue(new Error("ENODATA"));
});

/** Emits `text` one byte at a time, always through the same one-byte Buffer. */
function emitReused(source: EventEmitter, text: string) {
  const chunk = Buffer.alloc(1);
  for (const byte of Buffer.from(text)) {
    chunk[0] = byte;
    source.emit("data", chunk);
  }
  source.emit("end");
}

const fakeRequest = (end: (req: EventEmitter) => void) => () => {
  const req = Object.assign(new EventEmitter(), { end: () => end(req), destroy: vi.fn() });
  return req;
};

describe("safeFetch destinations", () => {
  it.each([
    "http://203.0.113.7/a",
    "https://[2001:db8::7]/a",
    "http://[::ffff:203.0.113.7]/a",
  ])("refuses the host's own address %s", async (url) => {
    await expect(get(url)).rejects.toThrow(/non-public address/);
    expect(dns.request).not.toHaveBeenCalled();
  });

  it("refuses a name that resolves to the host's own address", async () => {
    dns.resolve4.mockResolvedValue(["203.0.113.7"]);
    await expect(get("https://files.example.com/a")).rejects.toThrow(/non-public address/);
    expect(dns.request).not.toHaveBeenCalled();
  });

  it.each(["http://93.184.216.34:8080/a", "https://93.184.216.34:22/a"])("refuses the port of %s", async (url) => {
    await expect(get(url)).rejects.toThrow(/only ports 80 and 443/);
    expect(dns.request).not.toHaveBeenCalled();
  });

  it.each(["http://93.184.216.34/a", "https://93.184.216.34:443/a", "https://93.184.216.34:80/a"])(
    "connects to %s",
    async (url) => {
      await expect(get(url)).rejects.toThrow("connected");
    }
  );

  it("resolves names without the thread-pool lookup", async () => {
    dns.resolve4.mockResolvedValue(["93.184.216.34"]);
    await expect(get("https://files.example.com/a")).rejects.toThrow("connected");
    expect(dns.lookup).not.toHaveBeenCalled();
    expect(dns.resolve4).toHaveBeenCalledWith("files.example.com");
  });

  it("refuses a name with thousands of addresses without checking each", async () => {
    dns.resolve4.mockResolvedValue(Array.from({ length: 4_000 }, (_, i) => `93.184.${i >> 8}.${i & 255}`));
    await expect(get("https://files.example.com/a")).rejects.toThrow(/more than 64 addresses/);
    expect(dns.request).not.toHaveBeenCalled();
  });

  it("refuses a name with no addresses", async () => {
    dns.resolve4.mockRejectedValue(new Error("ENOTFOUND"));
    await expect(get("https://files.example.com/a")).rejects.toThrow(/returned no addresses/);
  });
});

describe("collecting bodies", () => {
  const text = JSON.stringify({ value: "abcdefghij".repeat(2000) });

  it("copies response chunks instead of keeping them", async () => {
    const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {}, destroy: vi.fn() });
    dns.request.mockImplementation(
      fakeRequest((req) => {
        req.emit("response", res);
        setImmediate(() => emitReused(res, text));
      })
    );
    const result = await safeFetch("http://93.184.216.34/a", { maxBodyBytes: 1024 * 1024 });
    expect(result.body.toString()).toBe(text);
    expect(result.body.buffer.byteLength).toBeLessThanOrEqual(2 * text.length);
  });

  it("copies request chunks instead of keeping them", async () => {
    const req = Object.assign(new EventEmitter(), { headers: {}, pause: vi.fn() });
    const parsed = readJsonBody(req as never, 1024 * 1024);
    emitReused(req, text);
    expect(await parsed).toEqual(JSON.parse(text));
  });

  it("times out even if the socket never reports anything", async () => {
    dns.request.mockImplementation(fakeRequest(() => {}));
    await expect(safeFetch("http://93.184.216.34/a", { maxBodyBytes: 1024, timeoutMs: 50 })).rejects.toThrow(/timed out/);
  });
});

describe("safeFetch IPv6 ranges", () => {
  it.each(["2002:7f00:1::", "64:ff9b:1::a00:1", "fec0::1", "::7f00:1"])("refuses %s", async (address) => {
    await expect(get(`http://[${address}]/a`)).rejects.toThrow(/non-public address/);
    expect(dns.request).not.toHaveBeenCalled();
  });
});
