import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generatePrivateKey } from "viem/accounts";
import { wrapFetchWithPayment } from "@x402/fetch";

import { analyzeWithApiKey, createDoctorKeyFetch, createDoctorX402Client } from "./doctor.js";
import { estimateAmount } from "./proxy.js";
import {
  SpendControl,
  InMemorySpendControlStorage,
  CAIP2_BASE,
  UnreadableSpendPolicyError,
  getSharedSpendControl,
  setSharedSpendControl,
} from "./spend-control.js";

vi.mock("./api-key.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api-key.js")>()),
  resolveApiKey: async () => ({ key: "brk_live_test", source: "env" }),
}));

/**
 * Doctor builds its own x402 client and pays a real endpoint. Until this
 * landed it registered the signing schemes but not the spend-policy hook, so a
 * blocked payee the proxy refused was still paid by `clawrouter doctor`.
 * Same shape as proxy.spend-policy.test.ts: a mock upstream that challenges
 * with a 402 naming a blocked payee, and a count of retries that carried a
 * signed payment. That count must stay at zero.
 */
describe("doctor's x402 client enforces spend policy before signing", () => {
  const blockedPayee = "0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa";
  let upstream: Server;
  let url: string;
  let paidHits = 0;
  let unpaidHits = 0;

  beforeAll(async () => {
    upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.on("data", () => {});
      req.on("end", () => {
        if (req.headers["x-payment"] || req.headers["payment-signature"]) {
          paidHits++;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { content: "paid" } }] }));
          return;
        }
        unpaidHits++;
        const challenge = {
          x402Version: 2,
          resource: { url: "http://127.0.0.1/v1/chat/completions" },
          accepts: [
            {
              scheme: "exact",
              network: CAIP2_BASE,
              amount: "10000",
              asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
              payTo: blockedPayee,
              maxTimeoutSeconds: 60,
              extra: {},
            },
          ],
        };
        res.writeHead(402, {
          "Content-Type": "application/json",
          "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(challenge)).toString("base64"),
        });
        res.end(JSON.stringify({ error: "payment required" }));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1/chat/completions`;
  });

  afterAll(async () => {
    upstream.closeAllConnections?.();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  it("refuses a blocked payee and never attaches a payment", async () => {
    const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
    control.setPolicy("blockedPayees", [blockedPayee]);
    const x402 = createDoctorX402Client({ walletKey: generatePrivateKey(), spendControl: control });
    const paymentFetch = wrapFetchWithPayment(fetch, x402);

    await expect(
      paymentFetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
    ).rejects.toThrow(/blocked by policy/i);

    expect(unpaidHits).toBeGreaterThan(0);
    expect(paidHits).toBe(0);
  }, 20_000);
});

/**
 * With an API key doctor signs nothing: it posts to the gateway and the account
 * is billed. That call used a bare fetch, so `clawrouter doctor` could bill past
 * the operator's amount limits, and through an unreadable policy file that
 * refuses every paid call in the proxy.
 */
describe("doctor's API-key call obeys the amount limits", () => {
  let upstream: Server;
  let url: string;
  let hits = 0;

  beforeAll(async () => {
    upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.on("data", () => {});
      req.on("end", () => {
        hits++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1/chat/completions`;
  });

  afterAll(async () => {
    upstream.closeAllConnections?.();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  beforeEach(() => {
    hits = 0;
  });

  const call = (control: SpendControl) =>
    createDoctorKeyFetch({ estimateUsd: 0.003, spendControl: control })(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", authorization: "Bearer brk_live_test" },
      body: "{}",
    });

  it("refuses a call over the per-request limit and never reaches the gateway", async () => {
    const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
    control.setLimit("perRequest", 0.001);

    await expect(call(control)).rejects.toThrow(/per-request/i);

    expect(hits).toBe(0);
  });

  it("refuses the call while the policy file cannot be read", async () => {
    class UnreadableStorage extends InMemorySpendControlStorage {
      override load(): never {
        throw new UnreadableSpendPolicyError(new Error("EACCES: permission denied"));
      }
    }
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const control = new SpendControl({ storage: new UnreadableStorage() });
    errors.mockRestore();

    await expect(call(control)).rejects.toThrow();

    expect(hits).toBe(0);
  });

  it("counts a call that went through against the windows", async () => {
    const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
    control.setLimit("daily", 1);

    const res = await call(control);

    expect(res.status).toBe(200);
    expect(hits).toBe(1);
    expect(control.getSpending("daily")).toBeCloseTo(0.003, 6);
  });
});

describe("doctor's analysis call with an API key", () => {
  // The call doctor really makes, not the helper on its own: the policy is the
  // process-wide one and the gateway is whatever `fetch` reaches.
  const diagnostics = { issues: [] } as unknown as Parameters<typeof analyzeWithApiKey>[0];
  let previous: SpendControl;
  let gateway: ReturnType<typeof vi.fn>;
  let printed: string[];

  beforeEach(() => {
    previous = getSharedSpendControl();
    gateway = vi.fn(
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", gateway);
    printed = [];
    vi.spyOn(console, "log").mockImplementation((line?: unknown) => {
      printed.push(String(line));
    });
  });

  afterEach(() => {
    setSharedSpendControl(previous);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("is refused by a per-request limit before anything is sent", async () => {
    const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
    control.setLimit("perRequest", 0.0001);
    setSharedSpendControl(control);

    await analyzeWithApiKey(diagnostics, undefined, "sonnet");

    expect(gateway).not.toHaveBeenCalled();
    expect(printed.join("\n")).toMatch(/refused by your spend policy/i);
  });

  it("prices the request by its bytes, as the proxy does", async () => {
    // Three bytes a character: priced by characters this would pass the limit.
    const question = "测".repeat(20_000);
    const model = "anthropic/claude-sonnet-5.5";
    const byChars = Number(estimateAmount(model, question.length, 1000));
    const byBytes = Number(estimateAmount(model, Buffer.byteLength(question), 1000));
    const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
    control.setLimit("perRequest", (byChars + byBytes) / 2 / 1_000_000);
    setSharedSpendControl(control);

    await analyzeWithApiKey(diagnostics, question, "sonnet");

    expect(gateway).not.toHaveBeenCalled();
  });

  it("goes to the gateway and is counted when the limits allow it", async () => {
    const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
    control.setLimit("daily", 1);
    setSharedSpendControl(control);

    await analyzeWithApiKey(diagnostics, undefined, "sonnet");

    expect(gateway).toHaveBeenCalledTimes(1);
    expect(String(gateway.mock.calls[0]?.[0])).toMatch(/\/v1\/chat\/completions$/);
    expect(control.getSpending("daily")).toBeGreaterThan(0);
  });
});
