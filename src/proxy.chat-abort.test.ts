import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { request } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generatePrivateKey } from "viem/accounts";

import { startProxy, type ProxyHandle } from "./proxy.js";
import { CAIP2_BASE, InMemorySpendControlStorage, SpendControl } from "./spend-control.js";

/**
 * Regression test for the chat path (`/v1/chat/completions`) leaving its paid
 * upstream running after the client disconnects — the same shape as #251, which
 * was fixed for the media handlers. `proxyRequest` wired its disconnect abort to
 * `req.on("close")`, but on Node (verified on v24.15.0) an IncomingMessage emits
 * `"close"` when the request-body readable finishes, not when the client hangs
 * up. The body is fully drained near the top of `proxyRequest`, so `"close"` has
 * already fired by the time the listener is attached far below — the handler
 * never ran and the upstream fetch was orphaned. The abort now hangs off
 * `res.on("close")` (guarded by `!res.writableEnded`), mirroring every media
 * handler. This pins the upstream observing the abort after the client destroys
 * its request.
 */
describe("chat completions upstream call on client abort", () => {
  let upstream: Server;
  let proxy: ProxyHandle;
  let upstreamHits = 0;
  let upstreamAborted = 0;
  const onErrorCalls: string[] = [];

  beforeAll(async () => {
    upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/v1/chat/completions") {
          upstreamHits++;
          // Hold the response open. If the proxy aborts, the socket closes
          // before we ever write — that's what we observe.
          res.on("close", () => {
            if (!res.writableEnded) upstreamAborted++;
          });
          return;
        }
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unexpected path" }));
      });
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address() as AddressInfo;

    proxy = await startProxy({
      wallet: generatePrivateKey(),
      apiBase: `http://127.0.0.1:${addr.port}`,
      port: 0,
      skipBalanceCheck: true,
      onError: (err) => onErrorCalls.push(err.message),
    });
  }, 10_000);

  afterAll(async () => {
    await proxy?.close();
    upstream.closeAllConnections?.();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  it("aborts the upstream request when the client disconnects", async () => {
    onErrorCalls.length = 0;
    upstreamHits = 0;
    upstreamAborted = 0;

    const url = new URL(`${proxy.baseUrl}/v1/chat/completions`);
    // Explicit model → single upstream attempt, no fallback chain.
    const body = JSON.stringify({
      model: "openai/gpt-4o",
      messages: [{ role: "user", content: "hello" }],
      stream: false,
    });

    await new Promise<void>((resolve) => {
      const clientReq = request({
        host: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "POST",
        headers: { "content-type": "application/json", "content-length": String(body.length) },
      });
      clientReq.on("error", () => resolve());
      clientReq.on("close", () => resolve());
      clientReq.end(body);
      // Walk away as soon as the proxy has actually reached the upstream
      // (a fixed delay is a flake on slow CI runners).
      const start = Date.now();
      const tick = setInterval(() => {
        if (upstreamHits > 0 || Date.now() - start > 5_000) {
          clearInterval(tick);
          clientReq.destroy();
        }
      }, 10);
    });

    // Poll briefly for the upstream socket to observe the abort.
    const deadline = Date.now() + 3_000;
    while (upstreamAborted === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(upstreamHits).toBe(1);
    expect(upstreamAborted).toBe(1);

    // A deliberate client-side cancel must not be reported as a proxy error
    // (it used to surface as "Request timed out after 300000ms").
    await new Promise((r) => setTimeout(r, 200));
    expect(onErrorCalls).toEqual([]);
  }, 10_000);
});

describe("chat completions retry after the client left a paid call", () => {
  let upstream: Server;
  let proxy: ProxyHandle;
  let paidHits = 0;
  let releaseFirst: () => void = () => {};
  let padding = "";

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

  beforeAll(async () => {
    upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      req.on("end", () => {
        if (!req.headers["payment-signature"] && !req.headers["x-payment"]) {
          res.writeHead(402, { "Content-Type": "application/json", "PAYMENT-REQUIRED": challenge });
          res.end(JSON.stringify({ error: "payment required" }));
          return;
        }
        const hit = ++paidHits;
        const answer = () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: `chatcmpl-${hit}`,
              object: "chat.completion",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: `answer ${hit}${padding}` },
                  finish_reason: "stop",
                },
              ],
            }),
          );
        };
        // Hold the first paid call until the client has left.
        if (hit === 1) releaseFirst = answer;
        else answer();
      });
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address() as AddressInfo;

    proxy = await startProxy({
      wallet: generatePrivateKey(),
      apiBase: `http://127.0.0.1:${addr.port}`,
      port: 0,
      skipBalanceCheck: true,
      spendControl: new SpendControl({ storage: new InMemorySpendControlStorage() }),
    });
  }, 10_000);

  afterAll(async () => {
    await proxy?.close();
    upstream.closeAllConnections?.();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  const send = (content: string, signal?: AbortSignal) =>
    fetch(`${proxy.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "openai/gpt-4o",
        max_tokens: 50,
        messages: [{ role: "user", content }],
        stream: false,
      }),
      signal,
    });

  /** Pay for a call, leave before its answer, then let the gateway answer. */
  const leavePaidCall = async (content: string) => {
    paidHits = 0;
    const client = new AbortController();
    const first = send(content, client.signal).catch(() => undefined);
    const deadline = Date.now() + 5_000;
    while (paidHits === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(paidHits).toBe(1);
    client.abort();
    await first;
    // Let the proxy observe the disconnect before the gateway answers.
    await new Promise((r) => setTimeout(r, 200));
    releaseFirst();
  };

  it("answers an identical retry without paying again", async () => {
    await leavePaidCall("paid disconnect probe");

    const retry = await send("paid disconnect probe");
    expect(retry.status).toBe(200);
    const body = (await retry.json()) as { choices: Array<{ message: { content: string } }> };
    expect(body.choices[0].message.content).toBe("answer 1");
    expect(paidHits).toBe(1);
  }, 10_000);

  it("does not pay again when the answer is too large to cache", async () => {
    padding = " word".repeat(250_000);
    await leavePaidCall("large paid disconnect probe");
    // Let the first call finish, so the retry cannot join it in flight.
    await new Promise((r) => setTimeout(r, 1_000));

    const retry = await send("large paid disconnect probe");
    expect(retry.status).toBe(502);
    expect(await retry.text()).toContain("payment_in_doubt");
    expect(paidHits).toBe(1);
  }, 10_000);
});
