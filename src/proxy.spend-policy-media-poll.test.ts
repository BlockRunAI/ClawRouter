import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generatePrivateKey } from "viem/accounts";

import { startProxy, type ProxyHandle } from "./proxy.js";
import { SpendControl, InMemorySpendControlStorage, CAIP2_BASE } from "./spend-control.js";

/**
 * Regression test for #713: on the wallet rail every status poll of an async
 * media job got its own 402 challenge and its own signature, and
 * `registerSpendPolicyHook` settled a reservation on every one. A slow job
 * (~5min, polls every 3s) was counted once per pending poll, so amount windows
 * over-counted and later poll signatures were refused, so the caller got an
 * error for a job that was already paid for and could still complete.
 *
 * The API-key rail already exempts status polls (`withSpendPolicy` treats an
 * unpublished dispatch as non-billable). This pins the wallet rail's
 * equivalent: the submit counts once, the polls still sign (they carry the
 * payment that settles the job) but never touch the windows.
 */
describe("wallet rail: async media job polls do not drain spend windows", () => {
  const payTo = "0xBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBb";
  const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const jobId = "job-1";
  const pollPath = `/v1/images/jobs/${jobId}`;
  let upstream: Server;
  let proxy: ProxyHandle;
  let control: SpendControl;
  let paidPolls = 0;

  const challenge = (req: IncomingMessage, res: ServerResponse) => {
    const body = {
      x402Version: 2,
      resource: { url: `http://127.0.0.1${req.url}` },
      accepts: [
        {
          scheme: "exact",
          network: CAIP2_BASE,
          amount: "10000", // $0.01 per signature
          asset: usdc,
          payTo,
          maxTimeoutSeconds: 60,
          extra: { name: "USD Coin", version: "2", assetTransferMethod: "eip3009" },
        },
      ],
    };
    res.writeHead(402, {
      "Content-Type": "application/json",
      "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(body)).toString("base64"),
    });
    res.end(JSON.stringify({ error: "payment required" }));
  };

  const isPaid = (req: IncomingMessage) =>
    req.headers["payment-signature"] !== undefined || req.headers["x-payment"] !== undefined;

  beforeAll(async () => {
    upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === "/v1/images/generations" && req.method === "POST") {
        if (!isPaid(req)) return challenge(req, res);
        // Slow model: detached past the inline window, settle on the poll
        // that reports `completed`.
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: jobId,
            status: "queued",
            poll_url: pollPath,
          }),
        );
        return;
      }
      if (req.url === pollPath && req.method === "GET") {
        if (!isPaid(req)) return challenge(req, res);
        paidPolls += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify(
            paidPolls < 3
              ? { id: jobId, status: "in_progress" }
              : { id: jobId, status: "completed", data: [{ url: "done" }] },
          ),
        );
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address() as AddressInfo;

    const storage = new InMemorySpendControlStorage();
    control = new SpendControl({ storage });
    // $0.025 hourly: the $0.01 submit fits, and two more $0.01 poll signatures
    // ($0.03 total) would NOT: without the fix the second poll is refused and
    // the job never completes.
    control.setLimit("hourly", 0.025);

    proxy = await startProxy({
      wallet: generatePrivateKey(),
      apiBase: `http://127.0.0.1:${addr.port}`,
      port: 0,
      skipBalanceCheck: true,
      spendControl: control,
    });
  }, 20_000);

  afterAll(async () => {
    await proxy?.close();
    upstream.closeAllConnections?.();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  it("completes the job and counts the submit once, however many polls sign", async () => {
    const res = await fetch(`${proxy.baseUrl}/v1/images/generations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "openai/gpt-image-2",
        prompt: "a slow test image",
        size: "1024x1024",
      }),
    });
    const body = await res.json().catch(() => ({}));

    // The poll loop runs ~2s initial delay + 3s between polls; three polls
    // land around 8-9s in. Without the fix the second poll's signature is
    // refused and this comes back a 502 instead.
    expect(res.status).toBe(200);
    expect((body as { status?: string }).status).toBe("completed");
    expect(paidPolls).toBe(3);

    // One charge, not one per pending poll: submit $0.01 + three exempt poll
    // signatures would have recorded $0.04 against the window.
    expect(control.getSpending("hourly")).toBeCloseTo(0.01, 6);
    expect(control.getHistory()).toHaveLength(1);
  }, 30_000);
});
