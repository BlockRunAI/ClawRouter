import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey } from "viem/accounts";

import { startProxy, type ProxyHandle } from "./proxy.js";
import { CAIP2_BASE, InMemorySpendControlStorage, SpendControl } from "./spend-control.js";

/**
 * An exact payment the gateway may have settled is never followed by another
 * one for the same request: not by a retry, not by the next model in the chain.
 */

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

let upstream: Server;
let proxy: ProxyHandle;
let paidMode: "drop" | "502" | "cut" | "large200" | "large502" = "drop";
let paidHits = 0;

beforeAll(async () => {
  upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on("end", () => {
      if (!req.headers["payment-signature"] && !req.headers["x-payment"]) {
        res.writeHead(402, { "Content-Type": "application/json", "PAYMENT-REQUIRED": challenge });
        res.end(JSON.stringify({ error: "payment required" }));
        return;
      }
      // Settled, then the answer is lost.
      paidHits++;
      if (paidMode === "drop") {
        req.socket.destroy();
        return;
      }
      if (paidMode === "cut") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write('{"id":');
        setTimeout(() => req.socket.destroy(), 50);
        return;
      }
      if (paidMode === "large200" || paidMode === "large502") {
        // Over the 1 MiB that the dedup cache keeps.
        const text = " word".repeat(250_000);
        res.writeHead(paidMode === "large200" ? 200 : 502, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify(
            paidMode === "large200"
              ? { choices: [{ message: { content: text }, finish_reason: "stop" }] }
              : { error: { message: text } },
          ),
        );
        return;
      }
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "bad gateway" } }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));

  proxy = await startProxy({
    wallet: generatePrivateKey(),
    paymentChain: "base",
    apiBase: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
    port: 0,
    skipBalanceCheck: true,
    spendControl: new SpendControl({ storage: new InMemorySpendControlStorage() }),
  });
}, 20_000);

afterAll(async () => {
  await proxy?.close();
  upstream?.closeAllConnections?.();
  await new Promise<void>((r) => upstream?.close(() => r()));
});

beforeEach(() => {
  paidHits = 0;
});

let seq = 0;
function ask(model: string, content = `lost answer ${seq++}`, stream = false): Promise<Response> {
  return fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 50,
      stream,
      messages: [{ role: "user", content }],
    }),
  });
}

describe("an exact payment in doubt is not paid again", () => {
  it("does not walk the fallback chain after the connection drops", async () => {
    paidMode = "drop";
    const res = await ask("auto");
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("payment_in_doubt");
    expect(paidHits).toBe(1);
  });

  it.each([false, true])(
    "does not pay an identical retry after the body is cut off (stream: %s)",
    async (stream) => {
      paidMode = "cut";
      const content = `cut off answer, stream ${stream}`;
      const first = await ask("openai/gpt-4o", content, stream);
      expect(await first.text()).toContain("payment_in_doubt");
      const retry = await ask("openai/gpt-4o", content, stream);
      expect(await retry.text()).toContain("payment_in_doubt");
      expect(paidHits).toBe(1);
    },
  );

  it.each([
    ["large200", false],
    ["large200", true],
    ["large502", false],
    ["large502", true],
  ] as const)(
    "does not pay an identical retry after an answer too large to cache (%s, stream: %s)",
    async (mode, stream) => {
      paidMode = mode;
      const content = `${mode} answer, stream ${stream}`;
      const first = await ask("openai/gpt-4o", content, stream);
      expect(await first.text()).toContain("word");
      const retry = await ask("openai/gpt-4o", content, stream);
      expect(await retry.text()).toContain("payment_in_doubt");
      expect(paidHits).toBe(1);
    },
  );

  it("does not retry an explicit model after a 5xx", async () => {
    paidMode = "502";
    const res = await ask("openai/gpt-4o");
    await res.text();
    expect(res.status).toBe(502);
    expect(paidHits).toBe(1);
  });
});
