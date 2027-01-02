import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { LookupAddress } from "node:dns";
import {
  isBlockedSsrfHost,
  pinnedFetch,
  pinnedLookup,
  readLocalImageAsDataUri,
  resolvePublicAddresses,
  ssrfSafeFetch,
} from "./local-guard.js";
import { buildPartnerTools } from "./partners/tools.js";
import { startProxy, type ProxyHandle } from "./proxy.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const FAKE_KEY = "0x" + "ab".repeat(32);

describe("isBlockedSsrfHost", () => {
  it("blocks loopback, private, metadata and IPv4-embedding IPv6 forms", () => {
    for (const h of [
      "localhost",
      "localhost.",
      "127.0.0.1",
      "[::1]",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.100.100.200",
      "100.64.0.1",
      "192.0.0.192",
      "metadata.google.internal",
      "instance-data",
      "::ffff:7f00:1",
      "[::ffff:127.0.0.1]",
      "2002:7f00:1::",
      "64:ff9b::7f00:1",
      "fd00::1",
      "fe80::1",
    ]) {
      expect(isBlockedSsrfHost(h), h).toBe(true);
    }
  });

  it("blocks the whole fe80::/10 link-local range, not only the fe80:: prefix", () => {
    for (const h of ["fe81::1", "fe9f::1", "fea0::1", "febf::1", "[febf::1]", "FE81::ABCD"]) {
      expect(isBlockedSsrfHost(h), h).toBe(true);
    }
  });

  it("blocks IPv4-translated and IPv4-compatible embedded IPv6 addresses", () => {
    for (const h of [
      "::ffff:0:7f00:1",
      "[::ffff:0:127.0.0.1]",
      "::ffff:0:a9fe:a9fe",
      "[::ffff:0:169.254.169.254]",
      "::ffff:0:10.0.0.1",
      "::127.0.0.1",
      "[::127.0.0.1]",
      "::7f00:1",
      "[::7f00:1]",
      "::169.254.169.254",
      "[::a9fe:a9fe]",
    ]) {
      expect(isBlockedSsrfHost(h), h).toBe(true);
    }
  });

  it("keeps blocking IPv4-mapped 0.0.x.y, which WHATWG URL writes as ::ffff:0:xxyy", () => {
    // new URL("http://[::ffff:0.0.0.1]").hostname === "[::ffff:0:1]" — the
    // translated-prefix strip must not eat the first IPv4 hextet here.
    for (const h of [
      "::ffff:0:0",
      "::ffff:0:1",
      "[::ffff:0:1]",
      "::ffff:0:a00",
      "::ffff:0.0.0.1",
      "::ffff:0:0:1", // translated 0.0.0.1
    ]) {
      expect(isBlockedSsrfHost(h), h).toBe(true);
    }
  });

  it("blocks expanded, zero-padded, and zone-scoped IPv6 loopback/private/embedded forms", () => {
    for (const h of [
      "::1%lo0",
      "[::1%lo0]",
      "::1%25lo0",
      "0:0:0:0:0:0:0:1",
      "[0:0:0:0:0:0:0:1]",
      "0000:0000:0000:0000:0000:0000:0000:0001",
      "0:0:0:0:0:0:0:0",
      "::0",
      "fe80::1%eth0",
      "[fe80::1%25eth0]",
      "0:0:0:0:0:ffff:127.0.0.1",
      "[0:0:0:0:0:ffff:127.0.0.1]",
      "0:0:0:0:0:ffff:7f00:1",
      "0:0:0:0:0:ffff:a9fe:a9fe",
      "0:0:0:0:ffff:0:127.0.0.1",
      "0:0:0:0:ffff:0:a9fe:a9fe",
      "0064:ff9b:0:0:0:0:7f00:1",
      "0064:ff9b:0:0:0:0:169.254.169.254",
      "0:0:0:0:0:0:127.0.0.1",
      "2002::1",
      "fc00::1",
      "fdff::1",
    ]) {
      expect(isBlockedSsrfHost(h), h).toBe(true);
    }
  });

  it("allows public hosts", () => {
    for (const h of [
      "example.com",
      "8.8.8.8",
      "fda.gov",
      "blockrun.ai",
      "fe7f::1",
      "fe8::1",
      "fec0::1",
      "fc::1",
      "fd0::1",
      "fd1::1",
      "2001:4860:4860::8888",
      "::ffff:0:8.8.8.8",
      "::ffff:0:808:808",
      "::808:808",
      "0:0:0:0:0:ffff:8.8.8.8",
    ]) {
      expect(isBlockedSsrfHost(h), h).toBe(false);
    }
  });
});

describe("resolvePublicAddresses", () => {
  const dnsOf =
    (table: Record<string, string[]>) =>
    async (host: string): Promise<LookupAddress[]> =>
      (table[host] ?? []).map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

  it("refuses public names that resolve to private addresses", async () => {
    const resolve = dnsOf({
      "localtest.me": ["127.0.0.1"],
      "127.0.0.1.nip.io": ["127.0.0.1"],
      "169.254.169.254.nip.io": ["169.254.169.254"],
      "mapped.example": ["::ffff:127.0.0.1"],
      // One bad address is enough: the connection may land on any of them.
      "mixed.example": ["93.184.215.14", "10.0.0.5"],
    });
    for (const host of [
      "localtest.me",
      "127.0.0.1.nip.io",
      "169.254.169.254.nip.io",
      "mapped.example",
      "mixed.example",
    ]) {
      await expect(resolvePublicAddresses(host, resolve), host).rejects.toThrow(
        /private\/loopback\/metadata/,
      );
    }
  });

  it("refuses IPv4-translated and IPv4-compatible IPv6 literals and resolved names", async () => {
    const resolve = dnsOf({
      "translated.example": ["::ffff:0:127.0.0.1"],
      "compat.example": ["::127.0.0.1"],
    });
    for (const host of [
      "translated.example",
      "compat.example",
      "[::ffff:0:7f00:1]",
      "[::7f00:1]",
    ]) {
      await expect(resolvePublicAddresses(host, resolve), host).rejects.toThrow(
        /private\/loopback\/metadata/,
      );
    }
  });

  it("returns every address of a public name", async () => {
    const resolve = dnsOf({
      "example.com": ["93.184.215.14", "2606:2800:21f:cb07:6820:80da:af6b:8b2c"],
    });
    expect(await resolvePublicAddresses("example.com", resolve)).toHaveLength(2);
  });

  it("does not resolve IP literals", async () => {
    const resolve = async () => {
      throw new Error("resolver called");
    };
    expect(await resolvePublicAddresses("8.8.8.8", resolve)).toEqual([
      { address: "8.8.8.8", family: 4 },
    ]);
    expect(await resolvePublicAddresses("[2001:4860:4860::8888]", resolve)).toEqual([
      { address: "2001:4860:4860::8888", family: 6 },
    ]);
  });

  it("refuses a link-local IPv6 literal outside the fe80:: prefix", async () => {
    const resolve = async () => {
      throw new Error("resolver called");
    };
    await expect(resolvePublicAddresses("[fe81::1]", resolve)).rejects.toThrow(
      /private\/loopback\/metadata/,
    );
  });

  it("refuses expanded and zone-scoped IPv6 loopback/metadata literals and DNS results", async () => {
    const noDns = async () => {
      throw new Error("resolver called");
    };
    for (const literal of [
      "[0:0:0:0:0:0:0:1]",
      "[0:0:0:0:0:ffff:127.0.0.1]",
      "[0:0:0:0:0:ffff:a9fe:a9fe]",
      "[::1%lo0]",
    ]) {
      await expect(resolvePublicAddresses(literal, noDns), literal).rejects.toThrow(
        /private\/loopback\/metadata/,
      );
    }
    const resolve = dnsOf({
      "expanded.example": ["0:0:0:0:0:ffff:169.254.169.254"],
      "scoped.example": ["::1%lo0"],
    });
    for (const host of ["expanded.example", "scoped.example"]) {
      await expect(resolvePublicAddresses(host, resolve), host).rejects.toThrow(
        /private\/loopback\/metadata/,
      );
    }
  });

  it("refuses a name that resolves to nothing", async () => {
    await expect(resolvePublicAddresses("void.example", dnsOf({}))).rejects.toThrow(
      /could not resolve/,
    );
  });
});

describe("pinnedLookup", () => {
  const addrs: LookupAddress[] = [
    { address: "93.184.215.14", family: 4 },
    { address: "2606:2800:21f:cb07:6820:80da:af6b:8b2c", family: 6 },
  ];

  it("answers with the vetted addresses whatever name it is asked about", () => {
    const lookup = pinnedLookup(addrs);
    lookup("anything.example", { all: true }, (err, all) => {
      expect(err).toBeNull();
      expect(all).toEqual(addrs);
    });
    lookup("anything.example", {}, (err, address, family) => {
      expect(err).toBeNull();
      expect(address).toBe("93.184.215.14");
      expect(family).toBe(4);
    });
  });
});

describe("pinnedFetch", () => {
  let server: Server;
  let port: number;
  const seen: Array<{ host?: string; url?: string; method?: string; body: string }> = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seen.push({ host: req.headers.host, url: req.url, method: req.method, body });
        if (req.url === "/redirect") {
          res.writeHead(302, { Location: "http://127.0.0.1/elsewhere" });
          res.end();
        } else if (req.url === "/empty") {
          res.writeHead(204);
          res.end();
        } else {
          res.writeHead(200, { "Content-Type": "image/png", "X-Multi": ["a", "b"] });
          res.end(PNG);
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  beforeEach(() => {
    seen.length = 0;
  });

  const loopback: LookupAddress[] = [{ address: "127.0.0.1", family: 4 }];

  it("connects to the pinned address, never re-resolving the name", async () => {
    // .invalid never resolves, so reaching the server proves no DNS was used.
    const res = await pinnedFetch(new URL(`http://rebind.invalid:${port}/x.png`), loopback);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-multi")).toBe("a, b");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG);
    expect(seen).toEqual([
      { host: `rebind.invalid:${port}`, url: "/x.png", method: "GET", body: "" },
    ]);
  });

  it("returns redirects instead of following them", async () => {
    const res = await pinnedFetch(new URL(`http://rebind.invalid:${port}/redirect`), loopback);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("http://127.0.0.1/elsewhere");
    expect(seen).toHaveLength(1);
  });

  it("handles null-body statuses and request bodies", async () => {
    const res = await pinnedFetch(new URL(`http://rebind.invalid:${port}/empty`), loopback, {
      method: "POST",
      body: "hello",
      headers: { "Content-Type": "text/plain" },
    });
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
    expect(seen[0]).toMatchObject({ method: "POST", body: "hello" });
  });

  it("honors an abort signal", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(
      pinnedFetch(new URL(`http://rebind.invalid:${port}/x.png`), loopback, { signal: ac.signal }),
    ).rejects.toThrow(/abort/i);
  });
});

describe("ssrfSafeFetch", () => {
  const publicDns = async (): Promise<LookupAddress[]> => [{ address: "93.184.215.14", family: 4 }];

  async function withFetch<T>(
    impl: (url: string) => Response,
    run: (calls: string[]) => Promise<T>,
  ): Promise<T> {
    const orig = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return impl(String(url));
    }) as typeof fetch;
    try {
      return await run(calls);
    } finally {
      globalThis.fetch = orig;
    }
  }

  it("refuses a public URL that redirects into loopback", async () => {
    await withFetch(
      () =>
        new Response("", { status: 302, headers: { Location: "http://127.0.0.1:8402/health" } }),
      async (calls) => {
        await expect(
          ssrfSafeFetch("https://attacker.example/x.png", {
            viaUpstreamProxy: true,
            resolve: publicDns,
          }),
        ).rejects.toThrow(/private\/loopback/);
        expect(calls).toEqual(["https://attacker.example/x.png"]);
      },
    );
  });

  it("refuses a public name that resolves to a private address, before connecting", async () => {
    const rebinding = async (): Promise<LookupAddress[]> => [
      { address: "169.254.169.254", family: 4 },
    ];
    for (const viaUpstreamProxy of [false, true]) {
      await withFetch(
        () => new Response("secret"),
        async (calls) => {
          await expect(
            ssrfSafeFetch("http://169.254.169.254.nip.io/latest/meta-data/", {
              viaUpstreamProxy,
              resolve: rebinding,
            }),
          ).rejects.toThrow(
            /resolves to a private\/loopback\/metadata address \(169\.254\.169\.254\)/,
          );
          expect(calls).toEqual([]);
        },
      );
    }
  });

  it("re-resolves every redirect hop", async () => {
    const resolve = async (host: string): Promise<LookupAddress[]> =>
      host === "localtest.me"
        ? [{ address: "127.0.0.1", family: 4 }]
        : [{ address: "93.184.215.14", family: 4 }];
    await withFetch(
      () => new Response("", { status: 302, headers: { Location: "http://localtest.me:8402/" } }),
      async (calls) => {
        await expect(
          ssrfSafeFetch("https://attacker.example/x.png", { viaUpstreamProxy: true, resolve }),
        ).rejects.toThrow(/localtest\.me: it resolves to/);
        expect(calls).toEqual(["https://attacker.example/x.png"]);
      },
    );
  });

  it("allowPrivate skips every check", async () => {
    const resolve = async () => {
      throw new Error("resolver called");
    };
    await withFetch(
      () => new Response("ok"),
      async (calls) => {
        const res = await ssrfSafeFetch("http://127.0.0.1:9/x.png", {
          allowPrivate: true,
          resolve,
        });
        expect(await res.text()).toBe("ok");
        expect(calls).toEqual(["http://127.0.0.1:9/x.png"]);
      },
    );
  });
});

describe("readLocalImageAsDataUri", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "cr-img-"));
    writeFileSync(join(dir, "ok.png"), PNG);
    writeFileSync(join(dir, "wallet.key"), FAKE_KEY);
    writeFileSync(join(dir, "fake.png"), FAKE_KEY);
    symlinkSync(join(dir, "wallet.key"), join(dir, "link.png"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("reads a real image by its bytes", () => {
    expect(readLocalImageAsDataUri(join(dir, "ok.png"))).toMatch(/^data:image\/png;base64,/);
  });

  it("refuses non-images whatever the name, without revealing existence", () => {
    const err = (p: string) => {
      try {
        readLocalImageAsDataUri(p);
        return "";
      } catch (e) {
        return (e as Error).message;
      }
    };
    for (const p of ["wallet.key", "fake.png", "link.png", "missing.png"]) {
      const msg = err(join(dir, p));
      expect(msg, p).toMatch(/Not a readable PNG, JPEG or WebP image/);
      expect(msg).not.toContain(FAKE_KEY);
    }
    expect(err(join(dir, "missing.png"))).toBe(
      err(join(dir, "wallet.key")).replace("wallet.key", "missing.png"),
    );
  });
});

describe("dynamic Predexon endpoint path check", () => {
  const tool = buildPartnerTools("http://127.0.0.1:1").find((t) =>
    t.name.endsWith("endpoint_call"),
  );

  it("cannot leave the /pm namespace via percent-encoding", async () => {
    expect(tool).toBeDefined();
    for (const path of [
      "/pm/%2e%2e/voice/call",
      "/pm/%2E%2E/modal/x",
      "/pm/..%2fvoice/call",
      "/pm/../voice/call",
    ]) {
      await expect(tool!.execute("t", { path }), path).rejects.toThrow(/invalid path/);
    }
  });
});

describe("proxy refuses cross-site and non-local requests", () => {
  let upstream: Server;
  let proxy: ProxyHandle;
  let paidHits = 0;
  let dir: string;
  let port: number;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "cr-proxy-guard-"));
    writeFileSync(join(dir, "wallet.key"), FAKE_KEY);
    upstream = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        // Startup traffic (model list, balance) is not a spend; count the rest.
        if (!req.url?.startsWith("/v1/models")) paidHits++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [] }));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    proxy = await startProxy({
      apiKey: "brk_live_" + "z".repeat(48),
      apiBase: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      port: 0,
      allowExistingProxy: false,
    });
    port = Number(new URL(proxy.baseUrl).port);
  }, 20_000);

  afterAll(async () => {
    await proxy?.close();
    upstream.closeAllConnections?.();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    paidHits = 0;
  });

  const send = (path: string, headers: Record<string, string>, body?: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const r = request(
        { host: "127.0.0.1", port, path, method: body ? "POST" : "GET", headers, agent: false },
        (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
        },
      );
      r.on("error", reject);
      if (body) r.write(body);
      r.end();
    });

  it("drive-by text/plain POST from a web page is refused before any spend", async () => {
    const res = await send(
      "/v1/images/generations",
      { Origin: "https://evil.example", "Content-Type": "text/plain" },
      JSON.stringify({ prompt: "x", model: "openai/gpt-image-2" }),
    );
    expect(res.status).toBe(403);
    expect(paidHits).toBe(0);
  });

  it("a DNS-rebinding Host is refused", async () => {
    const res = await send("/health", { Host: `attacker.example:${port}` });
    expect(res.status).toBe(403);
  });

  it("Sec-Fetch-Site: cross-site is refused even without Origin", async () => {
    const res = await send("/health", { "Sec-Fetch-Site": "cross-site" });
    expect(res.status).toBe(403);
  });

  it("native clients (no Origin) and local origins still work", async () => {
    expect((await send("/health", {})).status).toBe(200);
    expect((await send("/health", { Origin: `http://localhost:${port}` })).status).toBe(200);
  });

  it("img2img will not read a non-image local file", async () => {
    const res = await send(
      "/v1/images/image2image",
      { "Content-Type": "application/json" },
      JSON.stringify({ prompt: "x", image: join(dir, "wallet.key") }),
    );
    expect(res.status).toBe(400);
    expect(res.body).not.toContain(FAKE_KEY);
    expect(paidHits).toBe(0);
  });

  it("img2img will not fetch a loopback URL", async () => {
    const res = await send(
      "/v1/images/image2image",
      { "Content-Type": "application/json" },
      JSON.stringify({ prompt: "x", image: `http://127.0.0.1:${port}/health` }),
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatch(/private\/loopback/);
    expect(paidHits).toBe(0);
  });
});
