import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startProxy, type ProxyHandle } from "./proxy.js";
import { InMemorySpendControlStorage, SpendControl } from "./spend-control.js";

vi.mock("./logger.js", async (original) => ({
  ...(await original<typeof import("./logger.js")>()),
  logUsage: vi.fn(async () => {}),
}));

/**
 * ElevenLabs Music v2.5 is billed per second of the REQUESTED duration_seconds
 * ($0.0025/s; 30 s when omitted). On the account rail the music route's
 * estimate is what the spend window checks before the call and books when the
 * gateway reports no settled charge, so it has to follow the length asked for.
 */
describe("per-second music on the account rail spend window", () => {
  const key = "brk_live_music_per_second";
  let upstream: Server;
  let proxy: ProxyHandle;
  let control: SpendControl;
  let submitted: Array<Record<string, unknown>> = [];

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/v1/audio/generations" && req.method === "POST") {
          submitted.push(JSON.parse(Buffer.concat(chunks).toString() || "{}"));
        }
        res.setHeader("content-type", "application/json");
        res.end('{"data":[]}');
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  });

  beforeEach(async () => {
    await proxy?.close();
    submitted = [];
    control = new SpendControl({ storage: new InMemorySpendControlStorage() });
    control.setLimit("perRequest", 0.1);
    control.setLimit("session", 10);
    proxy = await startProxy({
      spendControl: control,
      apiKey: key,
      apiBase: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      port: 0,
      allowExistingProxy: false,
    });
  });

  afterAll(async () => {
    await proxy?.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  const post = (body: Record<string, unknown>) =>
    fetch(proxy.baseUrl + "/v1/audio/generations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("books 0.0025 x the requested seconds, and 30 s when none is sent", async () => {
    const res = await post({
      model: "elevenlabs/music-v2.5",
      prompt: "lofi",
      duration_seconds: 20,
    });
    expect(res.status).toBe(200);
    expect(control.getSpending("session")).toBeCloseTo(0.05, 9);

    const dflt = await post({ model: "elevenlabs/music-v2.5", prompt: "lofi" });
    expect(dflt.status).toBe(200);
    expect(control.getSpending("session")).toBeCloseTo(0.05 + 0.075, 9);
    expect(submitted).toHaveLength(2);
  });

  it("refuses a length whose per-second price exceeds the per-request cap, before the upstream call", async () => {
    // 60 s = $0.15 > $0.10; a flat-rate estimate would have let it through or
    // refused every length alike.
    const res = await post({
      model: "elevenlabs/music-v2.5",
      prompt: "lofi",
      duration_seconds: 60,
    });
    expect(res.status).not.toBe(200);
    expect(submitted).toHaveLength(0);
    expect(control.getSpending("session")).toBe(0);

    const ok = await post({ model: "elevenlabs/music-v2.5", prompt: "lofi", duration_seconds: 40 });
    expect(ok.status).toBe(200);
    expect(submitted).toHaveLength(1);
  });
});
