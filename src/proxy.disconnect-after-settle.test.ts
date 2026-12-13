import {
  createServer,
  request,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generatePrivateKey } from "viem/accounts";

/** Milliseconds until the stub gateway may settle an unanswered call; undefined = never. */
const gateway = vi.hoisted(() => ({ settlesAfterMs: undefined as number | undefined }));

vi.mock("./payment-chain.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./payment-chain.js")>()),
  settlesUnansweredAfterMs: () => gateway.settlesAfterMs,
}));

import { startProxy, type ProxyHandle, type ProxyOptions } from "./proxy.js";
import { CAIP2_BASE, InMemorySpendControlStorage, SpendControl } from "./spend-control.js";

/**
 * A client that hangs up and sends the same request again.
 *
 * Where the gateway settles a sent payment whether or not anyone is still
 * waiting for the answer (Solana, every model; Fable 5.2 on every chain), the
 * hang-up does not save the charge. Aborting the call then only threw away an
 * answer already paid for and dropped the dedup entry, so the identical retry
 * signed and paid a second time. Such a call now runs to its end and its
 * outcome answers the retry.
 *
 * Where the gateway settles only after the answer and skips the charge for a
 * client that is gone (Base and Arc, other models: CHAT-217), the hang-up still
 * aborts the call, so nothing is charged and a retry pays once.
 */

const PAID_MODEL = "anthropic/claude-sonnet-4.6";
const ANSWER_AFTER_MS = 600;

type Reply = (res: ServerResponse) => void;
const json =
  (status: number, body: unknown, delayMs = 0): Reply =>
  (res) =>
    void setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    }, delayMs);
const answer = (delayMs = ANSWER_AFTER_MS): Reply =>
  json(
    200,
    {
      id: "c1",
      object: "chat.completion",
      model: PAID_MODEL,
      choices: [
        { index: 0, message: { role: "assistant", content: "served" }, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
    },
    delayMs,
  );
/** A paid 200 whose body arrives in two parts, the second `restAfterMs` later (never if undefined). */
const trickle =
  (restAfterMs: number | undefined): Reply =>
  (res) => {
    const full = JSON.stringify({
      id: "c1",
      object: "chat.completion",
      model: PAID_MODEL,
      choices: [
        { index: 0, message: { role: "assistant", content: "served" }, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write(full.slice(0, 20));
    if (restAfterMs !== undefined) {
      setTimeout(() => {
        if (!res.destroyed) res.end(full.slice(20));
      }, restAfterMs);
    }
  };
const DOWN = { error: "Model unavailable", message: "try later", code: "MODEL_UNAVAILABLE" };

let upstream: Server;
let paidCalls: string[] = [];
/** Paid calls whose connection closed before the gateway answered. */
let abortedCalls = 0;
/** Paid calls the gateway answered. */
let answeredCalls = 0;
let reply: Reply = answer();
const proxies: ProxyHandle[] = [];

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

beforeAll(async () => {
  upstream = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (req.url?.startsWith("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    if (!req.headers["payment-signature"]) {
      res.writeHead(402, { "Content-Type": "application/json", "PAYMENT-REQUIRED": challenge });
      res.end(JSON.stringify({ error: "payment required" }));
      return;
    }
    paidCalls.push((JSON.parse(Buffer.concat(chunks).toString()) as { model: string }).model);
    res.on("close", () => {
      if (res.writableEnded) answeredCalls++;
      else abortedCalls++;
    });
    reply(res);
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
}, 20_000);

afterAll(async () => {
  await Promise.all(proxies.map((p) => p.close()));
  upstream?.closeAllConnections?.();
  await new Promise<void>((r) => upstream?.close(() => r()));
});

beforeEach(() => {
  paidCalls = [];
  abortedCalls = 0;
  answeredCalls = 0;
  reply = answer();
  gateway.settlesAfterMs = 150;
});

async function proxy(options: Partial<ProxyOptions> = {}): Promise<ProxyHandle> {
  const handle = await startProxy({
    apiBase: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
    port: 0,
    skipBalanceCheck: true,
    spendControl: new SpendControl({ storage: new InMemorySpendControlStorage() }),
    wallet: generatePrivateKey(),
    paymentChain: "base",
    ...options,
  });
  proxies.push(handle);
  return handle;
}

let seq = 0;
function payload(model: string, stream = false): string {
  return JSON.stringify({
    model,
    max_tokens: 10,
    stream,
    messages: [{ role: "user", content: `question ${Date.now()} ${seq++}` }],
  });
}

async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Send `body` and hang up as soon as the gateway has received its payment. */
async function hangUpOncePaid(p: ProxyHandle, body: string): Promise<void> {
  const url = new URL(`${p.baseUrl}/v1/chat/completions`);
  const before = paidCalls.length;
  await new Promise<void>((resolve) => {
    const r = request({
      host: url.hostname,
      port: url.port,
      path: url.pathname,
      method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    });
    r.on("response", (res) => res.resume());
    r.on("error", () => resolve());
    r.on("close", () => resolve());
    r.end(body);
    void until(() => paidCalls.length > before).then(
      () => r.destroy(),
      () => r.destroy(),
    );
  });
  // Let the proxy see the hang-up before the retry arrives.
  await new Promise((r) => setTimeout(r, 50));
}

async function send(p: ProxyHandle, body: string): Promise<{ status: number; text: string }> {
  const res = await fetch(`${p.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  return { status: res.status, text: await res.text() };
}

describe("a hang-up after a payment the gateway settles anyway", () => {
  it.each(["blockrun/auto", PAID_MODEL])(
    "a retry while the call still runs gets its answer, not a second payment (%s)",
    async (model) => {
      const p = await proxy();
      const body = payload(model);
      await hangUpOncePaid(p, body);
      const retry = await send(p, body);

      expect(paidCalls).toHaveLength(1);
      expect(abortedCalls).toBe(0);
      expect(retry.status).toBe(200);
      expect(retry.text).toContain("served");
    },
    30_000,
  );

  it("a retry after the call has finished gets its answer, not a second payment", async () => {
    const p = await proxy();
    const body = payload(PAID_MODEL);
    await hangUpOncePaid(p, body);
    await until(() => answeredCalls === 1);
    await new Promise((r) => setTimeout(r, 100));
    const retry = await send(p, body);

    expect(paidCalls).toHaveLength(1);
    expect(retry.status).toBe(200);
    expect(retry.text).toContain("served");
  }, 30_000);

  it("a streaming retry gets the answer as a stream", async () => {
    const p = await proxy();
    const body = payload(PAID_MODEL, true);
    await hangUpOncePaid(p, body);
    const retry = await send(p, body);

    expect(paidCalls).toHaveLength(1);
    expect(retry.status).toBe(200);
    expect(retry.text).toContain("served");
    expect(retry.text).toContain("[DONE]");
  }, 30_000);

  it("a call that then fails past the mark answers the retry with payment_in_doubt", async () => {
    reply = json(503, DOWN, ANSWER_AFTER_MS);
    const p = await proxy();
    const body = payload("blockrun/auto");
    await hangUpOncePaid(p, body);
    const retry = await send(p, body);

    expect(paidCalls).toHaveLength(1);
    expect(retry.status).toBe(502);
    expect(retry.text).toContain("payment_in_doubt");
  }, 30_000);

  it("a call that then fails uncharged pays for no other model while nobody waits", async () => {
    gateway.settlesAfterMs = 10_000;
    reply = json(503, DOWN, 300);
    const p = await proxy();
    await hangUpOncePaid(p, payload("blockrun/auto"));
    await until(() => answeredCalls === 1);
    await new Promise((r) => setTimeout(r, 1_000));

    expect(paidCalls).toHaveLength(1);
  }, 30_000);

  it("a call that then fails uncharged leaves the retry free to pay", async () => {
    gateway.settlesAfterMs = 10_000;
    reply = (res) => (paidCalls.length === 1 ? json(503, DOWN, 300) : answer(0))(res);
    const p = await proxy();
    const body = payload(PAID_MODEL);
    await hangUpOncePaid(p, body);
    await until(() => answeredCalls === 1);
    await new Promise((r) => setTimeout(r, 100));
    const retry = await send(p, body);

    expect(paidCalls).toHaveLength(2);
    expect(retry.status).toBe(200);
    expect(retry.text).toContain("served");
  }, 30_000);
});

describe("a paid 200 still arriving", () => {
  it("is not given up when the client hangs up, on any chain: the retry gets it", async () => {
    gateway.settlesAfterMs = undefined; // Base or Arc: the 200 itself is the settlement
    reply = trickle(600);
    const p = await proxy();
    const body = payload(PAID_MODEL);
    await hangUpOncePaid(p, body);
    const retry = await send(p, body);

    expect(paidCalls).toHaveLength(1);
    expect(abortedCalls).toBe(0);
    expect(retry.status).toBe(200);
    expect(retry.text).toContain("served");
  }, 30_000);

  it("cut off by the request deadline ends as payment_in_doubt and is not paid for again", async () => {
    gateway.settlesAfterMs = undefined;
    reply = trickle(undefined);
    const p = await proxy({ requestTimeoutMs: 1_000 });
    const body = payload(PAID_MODEL);
    const first = await send(p, body);
    const second = await send(p, body);

    expect(first.status).toBe(502);
    expect(first.text).toContain("payment_in_doubt");
    expect(second.text).toContain("payment_in_doubt");
    expect(paidCalls).toHaveLength(1);
  }, 30_000);
});

describe("a hang-up where the gateway settles only after the answer (CHAT-217)", () => {
  it("between a pinned model's failure and its retry leaves no error for the retry", async () => {
    gateway.settlesAfterMs = undefined;
    reply = (res) => (paidCalls.length === 1 ? json(503, DOWN)(res) : answer(0)(res));
    const p = await proxy();
    const body = payload(PAID_MODEL);
    const url = new URL(`${p.baseUrl}/v1/chat/completions`);
    // Hang up once the 503 is in: inside the 500ms backoff before the retry.
    await new Promise<void>((resolve) => {
      const r = request({
        host: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      });
      r.on("response", (res) => res.resume());
      r.on("error", () => resolve());
      r.on("close", () => resolve());
      r.end(body);
      void until(() => answeredCalls === 1).then(
        () => r.destroy(),
        () => r.destroy(),
      );
    });
    await new Promise((r) => setTimeout(r, 700));
    const retry = await send(p, body);

    expect(paidCalls).toHaveLength(2);
    expect(retry.status).toBe(200);
    expect(retry.text).toContain("served");
  }, 30_000);

  it("still aborts the call, so nothing is charged and the retry pays once", async () => {
    gateway.settlesAfterMs = undefined;
    const p = await proxy();
    const body = payload(PAID_MODEL);
    await hangUpOncePaid(p, body);
    await until(() => abortedCalls === 1);
    reply = answer(0);
    const retry = await send(p, body);

    expect(answeredCalls).toBe(1);
    expect(paidCalls).toHaveLength(2);
    expect(retry.status).toBe(200);
  }, 30_000);
});
