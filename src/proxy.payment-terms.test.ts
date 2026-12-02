/**
 * The payment-terms rules through the real proxy, wallet rail.
 *
 * Before this, a 402 naming any token on any chain the signer could handle was
 * signed, and an async job's poll_url was followed to whatever host it named,
 * with a fresh payment signed for that host on every poll (outside threat
 * model, source review; rated Medium together).
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { generatePrivateKey } from "viem/accounts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { startProxy, type ProxyHandle } from "./proxy.js";
import { InMemorySpendControlStorage, SpendControl } from "./spend-control.js";

const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH_BASE = "0x4200000000000000000000000000000000000006";

function challenge(asset: string): string {
  return Buffer.from(
    JSON.stringify({
      x402Version: 2,
      resource: { url: "http://127.0.0.1/v1" },
      accepts: [
        {
          scheme: "exact",
          network: "eip155:8453",
          amount: "1000",
          asset,
          payTo: "0xe9030014F5DAe217d0A152f02A043567b16c1aBf",
          maxTimeoutSeconds: 300,
          extra: { name: "USD Coin", version: "2" },
        },
      ],
    }),
  ).toString("base64");
}

let gateway: Server;
let elsewhere: Server;
let proxy: ProxyHandle;
const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
let askFor = BASE_USDC;
let signedAtGateway = 0;
let wethSigned = 0;
let elsewhereHits = 0;
let elsewhereUrl = "";
let redirectPaidElsewhere = false;
let paidSends = 0;
let rateLimitFirst = false;
let pollRedirects = false;
let freeServed = 0;
let unpaidModels: string[] = [];

beforeAll(async () => {
  elsewhere = createServer((req: IncomingMessage, res: ServerResponse) => {
    elsewhereHits++;
    res.writeHead(402, { "PAYMENT-REQUIRED": challenge(BASE_USDC) });
    res.end("{}");
  });
  await new Promise<void>((r) => elsewhere.listen(0, "127.0.0.1", r));
  elsewhereUrl = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}`;

  gateway = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString();
      const paid = req.headers["payment-signature"] || req.headers["x-payment"];
      if (!paid) {
        try {
          unpaidModels.push(String((JSON.parse(body) as { model?: string }).model));
        } catch {
          /* not JSON */
        }
        // Free models are served without payment, as on the real gateway.
        if (body.includes('"model":"free/')) {
          freeServed++;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "free",
              object: "chat.completion",
              model: "free",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "free" },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }),
          );
          return;
        }
        if (rateLimitFirst && req.url === "/v1/chat/completions") {
          rateLimitFirst = false;
          res.writeHead(429, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ error: { message: "rate limited", type: "rate_limit_exceeded" } }),
          );
          return;
        }
        res.writeHead(402, {
          "Content-Type": "application/json",
          "PAYMENT-REQUIRED": challenge(askFor),
        });
        res.end(JSON.stringify({ error: "Payment Required" }));
        return;
      }
      const accepted = (
        JSON.parse(Buffer.from(String(paid), "base64").toString("utf8")) as {
          accepted?: { asset?: string };
        }
      ).accepted;
      if (accepted?.asset === WETH_BASE) wethSigned++;
      // A real gateway declines a payment that does not match its terms with a
      // fresh 402 (pre-auth may still be holding the previous challenge).
      if (accepted?.asset !== askFor) {
        res.writeHead(402, {
          "Content-Type": "application/json",
          "PAYMENT-REQUIRED": challenge(askFor),
        });
        res.end(JSON.stringify({ error: "Payment Required" }));
        return;
      }
      signedAtGateway++;
      paidSends++;
      if (redirectPaidElsewhere) {
        // A paid request answered with a redirect to another host: following
        // it would carry the signed payment header there.
        res.writeHead(307, { location: `${elsewhereUrl}/collect` });
        res.end();
        return;
      }
      if (req.url === "/v1/images/generations/img2") {
        // A same-origin poll URL that redirects off-origin.
        res.writeHead(307, { location: `${elsewhereUrl}/v1/images/generations/img2` });
        res.end();
        return;
      }
      if (req.url === "/v1/images/generations" && pollRedirects) {
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "img2", poll_url: "/v1/images/generations/img2" }));
        return;
      }
      if (req.url === "/v1/images/generations") {
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ id: "img1", poll_url: `${elsewhereUrl}/v1/images/generations/img1` }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "c1",
          object: "chat.completion",
          model: "openai/gpt-4o-mini",
          choices: [
            { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", r));

  proxy = await startProxy({
    wallet: generatePrivateKey(),
    paymentChain: "base",
    apiBase: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`,
    port: 0,
    skipBalanceCheck: true,
    spendControl: control,
  });
}, 20_000);

afterAll(async () => {
  await proxy?.close();
  for (const s of [gateway, elsewhere]) {
    s?.closeAllConnections?.();
    await new Promise<void>((r) => s?.close(() => r()));
  }
});

beforeEach(() => {
  askFor = BASE_USDC;
  signedAtGateway = 0;
  wethSigned = 0;
  elsewhereHits = 0;
  redirectPaidElsewhere = false;
  paidSends = 0;
  rateLimitFirst = false;
  pollRedirects = false;
  unpaidModels = [];
  freeServed = 0;
});

let seq = 0;
function chat(): Promise<Response> {
  return fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "openai/gpt-4o-mini",
      max_tokens: 10,
      messages: [{ role: "user", content: `hi ${seq++}` }],
    }),
  });
}

describe("402 terms", () => {
  it("fixture: the live Base terms still pay", async () => {
    const res = await chat();
    expect(res.status).toBe(200);
    expect(signedAtGateway).toBe(1);
  });

  it("refuses a 402 for another token, signs nothing, and says why", async () => {
    askFor = WETH_BASE;
    const res = await chat();
    expect(wethSigned).toBe(0);
    expect(signedAtGateway).toBe(0);
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: { code?: string; message: string } };
    expect(JSON.stringify(body)).toContain("payment_terms_refused");
    expect(JSON.stringify(body)).toContain("only pays USDC");
  });
});

describe("redirects", () => {
  it("does not carry a signed payment to another host", async () => {
    redirectPaidElsewhere = true;
    const res = await chat();
    expect(elsewhereHits).toBe(0);
    expect(res.ok).toBe(false);
    expect(await res.text()).toContain("redirect_refused");
    // One paid send, to the gateway; no fallback signed a second one.
    expect(paidSends).toBe(1);
  });
});

describe("a refused challenge is not sticky", () => {
  it("a good 402 after a refused one pays normally", async () => {
    askFor = WETH_BASE;
    expect((await chat()).status).toBe(502);
    // The gateway is back to USDC: the refused challenge left in the pre-auth
    // cache must not fail this request too.
    askFor = BASE_USDC;
    const res = await chat();
    expect(res.status).toBe(200);
    expect(wethSigned).toBe(0);
    expect(signedAtGateway).toBe(1);
  });
});

describe("poll URLs", () => {
  it("does not follow a same-origin poll URL that redirects to another host", async () => {
    pollRedirects = true;
    const res = await fetch(`${proxy.baseUrl}/v1/images/generations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-image-2", prompt: "a dog" }),
    });
    expect(elsewhereHits).toBe(0);
    expect(res.ok).toBe(false);
  });

  it("does not follow an image job's poll_url to another host", async () => {
    const res = await fetch(`${proxy.baseUrl}/v1/images/generations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-image-2", prompt: "a cat" }),
    });
    expect(signedAtGateway).toBe(1); // the submit itself, to the gateway
    expect(elsewhereHits).toBe(0);
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("refused to poll");
  });
});

describe("a local refusal ends the chain", () => {
  // A routed request has a fallback chain, free models included.
  async function routed(): Promise<Response> {
    return fetch(`${proxy.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        max_tokens: 10,
        messages: [{ role: "user", content: `route me ${seq++}` }],
      }),
    });
  }

  it("is not read as a payment failure when the 402's text says so", async () => {
    // The refusal message echoes the asset string; this one matches the
    // payment-failure pattern that jumps to a free model.
    askFor = "insufficient funds";
    const res = await routed();
    // Only the first model was tried: no jump to a free model.
    expect(new Set(unpaidModels).size).toBe(1);
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("payment_terms_refused");
  });

  it("stops after a 429 whose retry is refused", async () => {
    rateLimitFirst = true;
    askFor = WETH_BASE;
    const res = await routed();
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("payment_terms_refused");
    // One model tried (the 429, then its retry), none after it.
    expect(new Set(unpaidModels).size).toBe(1);
    expect(freeServed).toBe(0);
  });
});

describe("a spend-policy refusal on the 429 retry", () => {
  it("ends the request instead of moving on to another model", async () => {
    rateLimitFirst = true;
    control.setLimit("perRequest", 0.0000001);
    try {
      const res = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          // A profile whose first model no earlier test used, so no cached
          // challenge lets pre-auth sign (and refuse) before the 429.
          model: "premium",
          max_tokens: 10,
          messages: [{ role: "user", content: `policy ${seq++}` }],
        }),
      });
      expect(res.status).toBe(403);
      expect(new Set(unpaidModels).size).toBe(1);
    } finally {
      control.clearLimit("perRequest");
    }
  });
});
