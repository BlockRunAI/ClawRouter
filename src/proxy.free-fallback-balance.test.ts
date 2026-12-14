import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generatePrivateKey } from "viem/accounts";

import type { BalanceMonitor, SufficiencyResult } from "./balance.js";
import { startProxy, type ProxyHandle } from "./proxy.js";
import { CAIP2_BASE, InMemorySpendControlStorage, SpendControl } from "./spend-control.js";

const challenge = Buffer.from(
  JSON.stringify({
    x402Version: 2,
    resource: { url: "http://127.0.0.1/v1/chat/completions" },
    accepts: [
      {
        scheme: "exact",
        network: CAIP2_BASE,
        amount: "8000",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        payTo: "0x1aA67D6375b98C476C427C7aca397045F52e25E1",
        maxTimeoutSeconds: 60,
        extra: { name: "USD Coin", version: "2" },
      },
    ],
  }),
).toString("base64");

describe("cached balance after a free fallback", () => {
  let upstream: Server;
  let proxy: ProxyHandle;
  let declined = 0;
  let balanceChecks = 0;
  let invalidations = 0;
  const deductions: bigint[] = [];

  const info = {
    balance: 10_000_000n,
    balanceUSD: "$10.00",
    isLow: false,
    isEmpty: false,
    walletAddress: "0xfunded",
  };
  const fundedMonitor = {
    checkBalance: async () => info,
    checkSufficient: async (): Promise<SufficiencyResult> => {
      balanceChecks++;
      return { sufficient: true, info };
    },
    deductEstimated: (amountMicros: bigint) => {
      deductions.push(amountMicros);
    },
    invalidate: () => {
      invalidations++;
    },
  } as unknown as BalanceMonitor;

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
      if (!model.startsWith("nvidia/")) {
        // Every paid model asks for payment, then declines it.
        const paid = req.headers["payment-signature"] || req.headers["x-payment"];
        if (paid) declined++;
        res.writeHead(402, { "Content-Type": "application/json", "PAYMENT-REQUIRED": challenge });
        res.end(
          JSON.stringify({ error: paid ? "Payment verification failed" : "Payment Required" }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-free-fallback",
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

    proxy = await startProxy({
      wallet: generatePrivateKey(),
      paymentChain: "base",
      apiBase: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      port: 0,
      spendControl: new SpendControl({ storage: new InMemorySpendControlStorage() }),
      _balanceMonitorOverride: fundedMonitor,
    });
  }, 20_000);

  afterAll(async () => {
    await proxy?.close();
    upstream?.closeAllConnections?.();
    await new Promise<void>((resolve) => upstream?.close(() => resolve()));
  });

  it("re-reads the balance instead of deducting when a free model answers", async () => {
    const res = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "premium",
        messages: [{ role: "user", content: "free fallback balance test" }],
        max_tokens: 50,
      }),
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toContain("hi");
    expect(balanceChecks).toBe(1);
    expect(declined).toBeGreaterThan(0);
    expect(deductions).toEqual([]);
    expect(invalidations).toBe(1);
  });
});
