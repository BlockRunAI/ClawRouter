import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey } from "viem/accounts";

import { isUnreliable, resetOutcomeMemory } from "./outcome-memory.js";
import { startProxy, type ProxyHandle } from "./proxy.js";
import { CAIP2_BASE, InMemorySpendControlStorage, SpendControl } from "./spend-control.js";

/**
 * A 200 from the gateway is a settled payment, whatever it carries. One with no
 * usable answer (an empty turn, no choices, an error envelope) used to send a
 * routed request down its chain, paying every model it tried.
 */

const PAID_MODEL = "anthropic/claude-sonnet-4.6";
const EMPTY_TURN = {
  id: "c1",
  object: "chat.completion",
  model: PAID_MODEL,
  choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 5, completion_tokens: 0, total_tokens: 5 },
};
const NO_CHOICES = { ...EMPTY_TURN, choices: [] };
const ERROR_ENVELOPE = { error: { message: "Service temporarily overloaded", code: 503 } };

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

let upstream: Server;
let proxy: ProxyHandle;
let paidCalls: string[] = [];
let answer: unknown = EMPTY_TURN;
/** Calls the gateway served without asking for a payment. */
let freeCalls: string[] = [];
/** What a free model answers; the paid ones then answer normally. */
let freeAnswer: unknown;
/** Status of the first paid call, and whether the answers after it break off. */
let firstStatus: number | undefined;
const SERVED = {
  ...EMPTY_TURN,
  choices: [{ index: 0, message: { role: "assistant", content: "served" }, finish_reason: "stop" }],
};

beforeAll(async () => {
  upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const json = (status: number, body: unknown, headers = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.url?.startsWith("/v1/models")) return json(200, { data: [] });
    const { model } = JSON.parse(Buffer.concat(chunks).toString()) as { model: string };
    if (freeAnswer && /^(nvidia|free)\//.test(model)) {
      freeCalls.push(model);
      return json(200, freeAnswer);
    }
    if (!req.headers["payment-signature"]) {
      return json(402, { error: "payment required" }, { "PAYMENT-REQUIRED": challenge });
    }
    paidCalls.push(model);
    if (firstStatus === undefined) return json(200, answer);
    if (paidCalls.length === 1) return json(firstStatus, { error: "try again" });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write('{"id":"c1","choices":[{"message":');
    setTimeout(() => res.destroy(), 50);
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  proxy = await startProxy({
    apiBase: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
    port: 0,
    skipBalanceCheck: true,
    paymentChain: "base",
    spendControl: new SpendControl({ storage: new InMemorySpendControlStorage() }),
    wallet: generatePrivateKey(),
  });
}, 20_000);

afterAll(async () => {
  await proxy?.close();
  upstream?.closeAllConnections?.();
  await new Promise<void>((r) => upstream?.close(() => r()));
});

beforeEach(() => {
  paidCalls = [];
  freeCalls = [];
  freeAnswer = undefined;
  firstStatus = undefined;
  resetOutcomeMemory();
});

let seq = 0;
async function chat(model: string, extra: Record<string, unknown> = {}) {
  const res = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 10,
      messages: [{ role: "user", content: `question ${seq++}` }],
      ...extra,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  return { status: res.status, text: await res.text() };
}

describe("a paid 200 with no usable answer is paid for once", () => {
  it.each(["blockrun/auto", PAID_MODEL])(
    "an empty turn reaches the caller (%s)",
    async (model) => {
      answer = EMPTY_TURN;
      const out = await chat(model);

      expect(paidCalls).toHaveLength(1);
      expect(out.status).toBe(200);
      expect((JSON.parse(out.text) as typeof EMPTY_TURN).choices[0].finish_reason).toBe("stop");
    },
    30_000,
  );

  it("an empty turn ends a stream cleanly", async () => {
    answer = EMPTY_TURN;
    const out = await chat("blockrun/auto", { stream: true });

    expect(paidCalls).toHaveLength(1);
    expect(out.text).toContain('"finish_reason":"stop"');
    expect(out.text).not.toContain('"error"');
    expect(out.text).toContain("[DONE]");
  }, 30_000);

  it.each([
    ["no choices", "blockrun/auto", NO_CHOICES],
    ["no choices", PAID_MODEL, NO_CHOICES],
    ["an error envelope", "blockrun/auto", ERROR_ENVELOPE],
    ["an error envelope", PAID_MODEL, ERROR_ENVELOPE],
  ])(
    "%s is an error that says the call was paid for (%s)",
    async (_shape, model, body) => {
      answer = body;
      const out = await chat(model);

      expect(paidCalls).toHaveLength(1);
      expect(out.status).toBe(502);
      expect(out.text).toContain("payment_in_doubt");
      expect(out.text).toContain("degraded response");
    },
    30_000,
  );

  it("an empty turn is not kept in the response cache, so asking again later can get an answer", async () => {
    answer = EMPTY_TURN;
    const question = { messages: [{ role: "user", content: "cached question" }] };
    await chat(PAID_MODEL, question);
    const stats = (await (await fetch(`${proxy.baseUrl}/cache`)).json()) as { size?: number };
    expect(stats.size).toBe(0);
  }, 30_000);

  it("an empty turn counts against the model, so routing can learn from it", async () => {
    answer = EMPTY_TURN;
    for (let i = 0; i < 3; i++) await chat(PAID_MODEL);
    expect(isUnreliable(PAID_MODEL, "chat")).toBe(true);
  }, 30_000);

  it.each([
    ["a pinned model", PAID_MODEL, 503],
    ["a throttled model", "blockrun/auto", 429],
  ])(
    "an answer that breaks off on the retry of %s",
    async (_what, model, status) => {
      firstStatus = status;
      const question = { messages: [{ role: "user", content: `retried ${status}` }] };
      const first = await chat(model, question);
      expect(first.status).toBe(502);
      expect(first.text).toContain("payment_in_doubt");

      const again = await chat(model, question);
      expect(again.text).toContain("payment_in_doubt");
      expect(paidCalls).toHaveLength(2);
    },
    30_000,
  );
});

describe("a free answer with nothing in it costs nothing, so the chain goes on", () => {
  // The router names its free models by their upstream id, nvidia/....
  it.each([
    ["an empty turn", EMPTY_TURN],
    ["no choices", NO_CHOICES],
    ["an error envelope", ERROR_ENVELOPE],
  ])(
    "%s",
    async (_shape, body) => {
      freeAnswer = body;
      answer = SERVED;
      const out = await chat("blockrun/eco", {
        messages: [{ role: "user", content: `What is the capital of France? ${seq++}` }],
      });

      expect(freeCalls[0]).toMatch(/^nvidia\//);
      expect(out.status).toBe(200);
      expect(out.text).toContain("served");
      expect(paidCalls).toHaveLength(1);
    },
    30_000,
  );
});
