import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generatePrivateKey } from "viem/accounts";

import { BalanceMonitor } from "./balance.js";
import { estimateBalancePreflightAmount, startProxy, type ProxyHandle } from "./proxy.js";
import { CAIP2_BASE, InMemorySpendControlStorage, SpendControl } from "./spend-control.js";

/**
 * Two requests for a paid model arrive while the wallet can cover only one.
 * Each one used to compare its own estimate with the whole balance, so both
 * went to the paid model and the second payment was declined.
 */

const PAID_MODEL = "anthropic/claude-sonnet-4.6";
const MAX_TOKENS = 50;

const challenge = Buffer.from(
  JSON.stringify({
    x402Version: 2,
    resource: { url: "http://127.0.0.1/v1/chat/completions" },
    accepts: [
      {
        scheme: "exact",
        network: CAIP2_BASE,
        amount: "1000",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        payTo: "0x1aA67D6375b98C476C427C7aca397045F52e25E1",
        maxTimeoutSeconds: 60,
        extra: { name: "USD Coin", version: "2" },
      },
    ],
  }),
).toString("base64");

const body = (content: string) =>
  JSON.stringify({
    model: PAID_MODEL,
    max_tokens: MAX_TOKENS,
    messages: [{ role: "user", content }],
  });

describe("concurrent requests against one wallet balance", () => {
  let upstream: Server;
  let proxy: ProxyHandle;
  let monitor: BalanceMonitor;
  let balanceMicros = 0n;
  const answeredBy: string[] = [];
  let heldOne = false;
  let firstPaidArrived!: () => void;
  const firstPaidSeen = new Promise<void>((resolve) => (firstPaidArrived = resolve));
  let releaseFirstPaid!: () => void;
  const firstPaidReleased = new Promise<void>((resolve) => (releaseFirstPaid = resolve));

  beforeAll(async () => {
    upstream = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      if (!req.url?.startsWith("/v1/chat/completions")) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      const { model } = JSON.parse(Buffer.concat(chunks).toString()) as { model: string };
      const paid = !model.startsWith("nvidia/");
      if (paid && !(req.headers["payment-signature"] || req.headers["x-payment"])) {
        res.writeHead(402, { "Content-Type": "application/json", "PAYMENT-REQUIRED": challenge });
        res.end(JSON.stringify({ error: "Payment Required" }));
        return;
      }
      if (paid && !heldOne) {
        heldOne = true;
        firstPaidArrived();
        await firstPaidReleased;
      }
      answeredBy.push(model);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-balance",
          object: "chat.completion",
          model,
          choices: [
            { index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
        }),
      );
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));

    // Enough for one request's buffered check (1.5x its estimate), not for two.
    const estimate = BigInt(
      estimateBalancePreflightAmount(PAID_MODEL, Buffer.byteLength(body("first")), MAX_TOKENS)!,
    );
    balanceMicros = estimate * 2n;
    monitor = new BalanceMonitor(
      "0x0000000000000000000000000000000000000001",
      "arc",
      (async () =>
        new Response(JSON.stringify({ balance: balanceMicros.toString() }), {
          headers: { "Content-Type": "application/json" },
        })) as typeof fetch,
    );

    proxy = await startProxy({
      wallet: generatePrivateKey(),
      paymentChain: "base",
      apiBase: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      port: 0,
      spendControl: new SpendControl({ storage: new InMemorySpendControlStorage() }),
      _balanceMonitorOverride: monitor,
    });
  }, 20_000);

  afterAll(async () => {
    releaseFirstPaid();
    await proxy?.close();
    upstream?.closeAllConnections?.();
    await new Promise<void>((resolve) => upstream?.close(() => resolve()));
  });

  const send = (content: string) =>
    fetch(`${proxy.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body(content),
      signal: AbortSignal.timeout(15_000),
    });

  it("sends only as many to the paid model as the balance covers, and returns the hold after", async () => {
    const first = send("first");
    await firstPaidSeen;

    // The first request is still running: the second sees what it leaves.
    const second = await send("secon");
    expect(second.status).toBe(200);
    expect(await second.text()).toMatch(/Insufficient balance/);

    releaseFirstPaid();
    expect((await first).status).toBe(200);
    expect(answeredBy).toEqual([expect.stringMatching(/^nvidia\//), PAID_MODEL]);

    // Both are done, so nothing is held any more.
    monitor.invalidate();
    expect((await monitor.checkSufficient(balanceMicros)).sufficient).toBe(true);
  });

  it("does not serve the free answer to the same paid request once the balance covers it", async () => {
    // Same request as the downgraded one. The differing `user` field keeps it
    // out of the 30s retry cache but not out of the response cache.
    monitor.invalidate();
    const again = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...JSON.parse(body("secon")), user: "again" }),
      signal: AbortSignal.timeout(15_000),
    });
    expect(again.status).toBe(200);
    expect(await again.text()).not.toMatch(/Insufficient balance/);
    expect(answeredBy.at(-1)).toBe(PAID_MODEL);
  });
});
