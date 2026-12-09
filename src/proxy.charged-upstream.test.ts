import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey } from "viem/accounts";

import { startProxy, type ProxyHandle } from "./proxy.js";
import { CAIP2_BASE, InMemorySpendControlStorage, SpendControl } from "./spend-control.js";

/**
 * The gateway can settle a payment before the model answers. If the model then
 * fails it says so: a 502 carrying `payment_status: "charged"` and "do not pay
 * again". That answer ends the request. A retry of the pinned model or a move to
 * the next model in the chain would sign a second payment for a call that is
 * already paid for and booked for a refund.
 */

const PAID_MODEL = "anthropic/claude-sonnet-4.6";

let upstream: Server;
/** Chat requests that arrived carrying a signed payment. */
let paidCalls: string[] = [];
let failure: "charged" | "plain" | "throttled-then-charged" = "charged";

const challenge = Buffer.from(
  JSON.stringify({
    x402Version: 2,
    resource: { url: "http://127.0.0.1/paid" },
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

const CHARGED_BODY = {
  error: {
    message: `Model ${PAID_MODEL} failed after your payment settled. You were charged; do not pay again. This call is booked for a manual refund.`,
    type: "api_error",
    code: "UPSTREAM_FAILED_AFTER_SETTLE",
  },
  payment_status: "charged",
  tx_hash: "0xsettled",
};

beforeAll(async () => {
  upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = req.url ?? "";
      if (url.startsWith("/v1/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      const raw = Buffer.concat(chunks).toString();
      const model = (JSON.parse(raw) as { model?: string }).model ?? "";
      const signed = Boolean(req.headers["payment-signature"] || req.headers["x-payment"]);
      if (!signed) {
        res.writeHead(402, { "Content-Type": "application/json", "PAYMENT-REQUIRED": challenge });
        res.end(JSON.stringify({ error: "payment required" }));
        return;
      }
      paidCalls.push(model);
      if (failure === "throttled-then-charged" && paidCalls.length === 1) {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "rate limited", type: "rate_limit_error" } }));
        return;
      }
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(
          failure === "plain"
            ? { error: { message: "upstream exploded", type: "api_error" } }
            : CHARGED_BODY,
        ),
      );
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
}, 20_000);

afterAll(async () => {
  upstream?.closeAllConnections?.();
  await new Promise<void>((r) => upstream?.close(() => r()));
});

beforeEach(() => {
  paidCalls = [];
  failure = "charged";
});

const proxies: ProxyHandle[] = [];
afterAll(async () => {
  await Promise.all(proxies.map((p) => p.close()));
});

async function proxy(): Promise<ProxyHandle> {
  const handle = await startProxy({
    apiBase: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
    port: 0,
    skipBalanceCheck: true,
    spendControl: new SpendControl({ storage: new InMemorySpendControlStorage() }),
    wallet: generatePrivateKey(),
  });
  proxies.push(handle);
  return handle;
}

function chat(p: ProxyHandle, model: string, content: string): Promise<Response> {
  return fetch(`${p.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: 10, messages: [{ role: "user", content }] }),
    signal: AbortSignal.timeout(30_000),
  });
}

describe("a failure the gateway says it already charged for", () => {
  it("is not retried on a pinned model", async () => {
    const p = await proxy();
    const res = await chat(p, PAID_MODEL, `pinned ${Date.now()}`);
    const body = (await res.json()) as { payment_status?: string; error: { message: string } };

    expect(res.status).toBe(502);
    expect(paidCalls).toEqual([PAID_MODEL]);
    // The caller hears it from the gateway: charged, do not pay again.
    expect(body.payment_status).toBe("charged");
    expect(body.error.message).toMatch(/do not pay again/);
  }, 30_000);

  it("does not move on to the next model of a routed request", async () => {
    const p = await proxy();
    const res = await chat(p, "blockrun/auto", `routed ${Date.now()}`);
    const body = (await res.json()) as { payment_status?: string };

    expect(res.status).toBe(502);
    expect(paidCalls).toHaveLength(1);
    expect(body.payment_status).toBe("charged");
  }, 30_000);

  it("does not move on when the retry of a throttled model comes back charged", async () => {
    // A routed 429 is retried once on the same model before the chain moves on.
    failure = "throttled-then-charged";
    const p = await proxy();
    const res = await chat(p, "blockrun/auto", `throttled ${Date.now()}`);
    const body = (await res.json()) as { payment_status?: string };

    expect(res.status).toBe(502);
    expect(paidCalls).toHaveLength(2);
    expect(paidCalls[1]).toBe(paidCalls[0]);
    expect(body.payment_status).toBe("charged");
  }, 30_000);

  it("leaves an ordinary 502 on a pinned model to its one retry", async () => {
    failure = "plain";
    const p = await proxy();
    const res = await chat(p, PAID_MODEL, `plain ${Date.now()}`);
    await res.text();

    expect(res.status).toBe(502);
    expect(paidCalls).toEqual([PAID_MODEL, PAID_MODEL]);
  }, 30_000);
});
