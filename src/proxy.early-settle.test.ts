import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generatePrivateKey } from "viem/accounts";

/** Milliseconds until the stub gateway may settle an unanswered call; undefined = never. */
const gateway = vi.hoisted(() => ({
  settlesAfterMs: undefined as number | undefined,
  /** The chain the proxy last asked about. */
  askedChain: undefined as string | undefined,
}));

vi.mock("./payment-chain.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./payment-chain.js")>()),
  settlesUnansweredAfterMs: (chain: string) => {
    gateway.askedChain = chain;
    return gateway.settlesAfterMs;
  },
}));

import { startProxy, type ProxyHandle, type ProxyOptions } from "./proxy.js";
import { CAIP2_BASE, InMemorySpendControlStorage, SpendControl } from "./spend-control.js";

/**
 * A gateway that settles a chat payment before the model has answered (Solana
 * after 10s, Fable 5.2 after 45s) keeps the money when the call then fails, and
 * hanging up does not stop it. So once such a payment is sent, nothing may pay
 * for the request again unless the gateway says it was not charged.
 */

const PAID_MODEL = "anthropic/claude-sonnet-4.6";
const SETTLES_AFTER_MS = 150;

type Reply = (res: ServerResponse) => void;
const json =
  (status: number, body: unknown, delayMs = 0): Reply =>
  (res) =>
    void setTimeout(() => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    }, delayMs);
const answer = (delayMs = 0): Reply =>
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
const DOWN = { error: "Model unavailable", message: "try later", code: "MODEL_UNAVAILABLE" };
const LATE = SETTLES_AFTER_MS + 100;

let upstream: Server;
let paidCalls: string[] = [];
let challenges = 0;
/** Unpaid requests to drop instead of answering with a 402. */
let dropUnpaid = 0;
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
      challenges++;
      if (paidCalls.length > 0 && dropUnpaid-- > 0) {
        res.destroy();
        return;
      }
      res.writeHead(402, { "Content-Type": "application/json", "PAYMENT-REQUIRED": challenge });
      res.end(JSON.stringify({ error: "payment required" }));
      return;
    }
    paidCalls.push((JSON.parse(Buffer.concat(chunks).toString()) as { model: string }).model);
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
  dropUnpaid = 0;
  reply = answer();
  gateway.settlesAfterMs = SETTLES_AFTER_MS;
});

afterEach(() => void vi.restoreAllMocks());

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
async function chat(p: ProxyHandle, model: string, content = `${model} ${Date.now()} ${seq++}`) {
  const res = await fetch(`${p.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 10,
      messages: [{ role: "user", content }],
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  return { status: res.status, text };
}

/** Make every per-model timeout (60s, or 180s for reasoning models) fire after `ms`. */
function shortModelTimeout(ms: number): void {
  const real = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => real(fn, delay === 60_000 || delay === 180_000 ? ms : delay, ...args)) as typeof setTimeout);
}

describe("a call the gateway may have settled before the model answered", () => {
  it.each(["blockrun/auto", PAID_MODEL])(
    "a failure past the mark pays once (%s)",
    async (model) => {
      reply = json(503, DOWN, LATE);
      const out = await chat(await proxy(), model);

      expect(paidCalls).toHaveLength(1);
      expect(out.status).toBe(502);
      expect(out.text).toContain("payment_in_doubt");
      // What the gateway said is not lost.
      expect(out.text).toContain("HTTP 503");
      expect(out.text).toContain("MODEL_UNAVAILABLE");
    },
    30_000,
  );

  it("a throttled answer past the mark is not retried either", async () => {
    reply = json(429, { error: "Rate limited", code: "RATE_LIMITED" }, LATE);
    await chat(await proxy(), "blockrun/auto");
    expect(paidCalls).toHaveLength(1);
  }, 30_000);

  it.each(["blockrun/auto", PAID_MODEL])(
    "a lost reply pays once (%s)",
    async (model) => {
      reply = (res) => void res.destroy();
      const out = await chat(await proxy(), model);

      expect(paidCalls).toHaveLength(1);
      expect(out.status).toBe(502);
      expect(out.text).toContain("payment_in_doubt");
    },
    30_000,
  );

  it("a lost reply to a payment signed from a cached challenge pays once", async () => {
    const p = await proxy();
    expect((await chat(p, PAID_MODEL)).status).toBe(200);
    challenges = 0;
    paidCalls = [];
    reply = (res) => void res.destroy();
    const out = await chat(p, PAID_MODEL);

    expect(challenges).toBe(0);
    expect(paidCalls).toHaveLength(1);
    expect(out.text).toContain("payment_in_doubt");
  }, 30_000);

  it("is judged by the chain that pays: Solana without a Solana key pays on Base", async () => {
    await chat(await proxy({ paymentChain: "solana" }), PAID_MODEL);
    expect(gateway.askedChain).toBe("base");
  }, 30_000);

  it("is waited for on the retry of a pinned model too", async () => {
    gateway.settlesAfterMs = 10_000;
    reply = (res) => (paidCalls.length === 1 ? json(503, DOWN)(res) : answer(900)(res));
    const p = await proxy();
    shortModelTimeout(300);
    const out = await chat(p, PAID_MODEL);

    expect(paidCalls).toHaveLength(2);
    expect(out.status).toBe(200);
  }, 30_000);

  it("is waited for past the per-model timeout: hanging up would not save the charge", async () => {
    reply = answer(900);
    const p = await proxy();
    shortModelTimeout(300);
    const out = await chat(p, "blockrun/auto");

    expect(paidCalls).toHaveLength(1);
    expect(out.status).toBe(200);
    expect(out.text).toContain("served");
  }, 30_000);

  it("ends at the request deadline without paying for another model", async () => {
    reply = () => {};
    const out = await chat(await proxy({ requestTimeoutMs: 1_000 }), "blockrun/auto");

    expect(paidCalls).toHaveLength(1);
    expect(out.status).toBe(502);
    expect(out.text).toContain("payment_in_doubt");
  }, 30_000);

  it("a payment status of unknown ends the request at any time", async () => {
    gateway.settlesAfterMs = undefined;
    reply = json(502, { error: "Upstream failed after payment", payment_status: "unknown" });
    await chat(await proxy(), "blockrun/auto");
    expect(paidCalls).toHaveLength(1);
  }, 30_000);
});

describe("a call that cannot have been charged keeps its retry and fallback", () => {
  const failOnce = (first: Reply): Reply => {
    return (res) => (paidCalls.length === 1 ? first(res) : answer()(res));
  };

  it("a failure before the mark", async () => {
    gateway.settlesAfterMs = 10_000;
    reply = failOnce(json(503, DOWN));
    const out = await chat(await proxy(), "blockrun/auto");
    expect(paidCalls).toHaveLength(2);
    expect(out.status).toBe(200);
  }, 30_000);

  it("a failure before the mark, then a fault before the next payment", async () => {
    gateway.settlesAfterMs = 10_000;
    reply = failOnce(json(503, DOWN));
    dropUnpaid = 1;
    const out = await chat(await proxy(), "blockrun/auto");
    expect(paidCalls).toHaveLength(2);
    expect(out.status).toBe(200);
  }, 30_000);

  it("a payment declined past the mark, then a fault before the next payment", async () => {
    reply = failOnce(json(402, { error: "Payment declined" }, LATE));
    dropUnpaid = 1;
    const out = await chat(await proxy(), PAID_MODEL);
    expect(out.text).not.toContain("payment_in_doubt");
  }, 30_000);

  it("a failure past the mark that the gateway says was not charged", async () => {
    reply = failOnce(json(503, { ...DOWN, payment_status: "not_charged" }, LATE));
    const out = await chat(await proxy(), "blockrun/auto");
    expect(paidCalls).toHaveLength(2);
    expect(out.status).toBe(200);
  }, 30_000);

  it("a gateway that settles only after the answer: late failure, lost reply, model timeout", async () => {
    gateway.settlesAfterMs = undefined;
    const p = await proxy();

    reply = failOnce(json(503, DOWN, LATE));
    expect((await chat(p, "blockrun/auto")).status).toBe(200);
    expect(paidCalls).toHaveLength(2);

    paidCalls = [];
    reply = failOnce((res) => void res.destroy());
    expect((await chat(p, "blockrun/auto")).status).toBe(200);
    expect(paidCalls).toHaveLength(2);

    paidCalls = [];
    reply = failOnce(() => {});
    shortModelTimeout(300);
    expect((await chat(p, "blockrun/auto")).status).toBe(200);
    expect(paidCalls).toHaveLength(2);
  }, 30_000);
});

describe("a paid answer that breaks off", () => {
  // Headers 200 and half a body: settled on every gateway.
  it("is not paid for again by an identical retry", async () => {
    gateway.settlesAfterMs = undefined;
    reply = (res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"id":"c1","choices":[{"message":');
      setTimeout(() => res.destroy(), 50);
    };
    const p = await proxy();
    const first = await chat(p, PAID_MODEL, "the same question");
    expect(first.status).toBe(502);
    expect(first.text).toContain("payment_in_doubt");

    const second = await chat(p, PAID_MODEL, "the same question");
    expect(second.text).toContain("payment_in_doubt");
    expect(paidCalls).toHaveLength(1);
  }, 30_000);
});
