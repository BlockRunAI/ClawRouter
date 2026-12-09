import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { startProxy, type ProxyHandle } from "./proxy.js";
import {
  InMemorySpendControlStorage,
  SpendControl,
  UnreadableSpendPolicyError,
} from "./spend-control.js";

/**
 * A spending.json that cannot be read refuses every billable call. On the
 * wallet rail that falls out of the signer; the key rail signs nothing, so the
 * same refusal has to hold at its fetch. A failed load leaves no limits in
 * memory, and "no limits" used to be read as "nothing to enforce": calls billed
 * the account with no cap while startup logged that they would be refused.
 * Free models and free reads keep working, as that log line promises.
 */

const PAID_MODEL = "anthropic/claude-sonnet-4.6";
const FREE_UPSTREAM = "nvidia/nemotron-3.5-lightning";

let upstream: Server;
let proxy: ProxyHandle;
/** Every call that reached the gateway with the key and was not a free one. */
let billed: string[] = [];

beforeAll(async () => {
  upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = req.url ?? "";
      const raw = Buffer.concat(chunks).toString();
      let model: string | undefined;
      try {
        model = raw ? (JSON.parse(raw) as { model?: string }).model : undefined;
      } catch {
        model = undefined;
      }
      const free =
        url.startsWith("/v1/models") ||
        model?.startsWith("nvidia/") === true ||
        (req.method === "GET" && /^\/v1\/(?:usage|voice\/call\/[\w-]+)$/.test(url));
      if (!free) billed.push(`${req.method} ${url}`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "x",
          object: "chat.completion",
          model,
          status: "completed",
          choices: [
            { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));

  class UnreadableStorage extends InMemorySpendControlStorage {
    override load(): never {
      throw new UnreadableSpendPolicyError(new Error("EACCES: permission denied"));
    }
  }
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const spendControl = new SpendControl({ storage: new UnreadableStorage() });
  errors.mockRestore();

  proxy = await startProxy({
    apiBase: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
    port: 0,
    skipBalanceCheck: true,
    apiKey: "brk_live_test",
    spendControl,
  });
}, 20_000);

afterAll(async () => {
  await proxy?.close();
  upstream?.closeAllConnections?.();
  await new Promise<void>((r) => upstream?.close(() => r()));
});

beforeEach(() => {
  billed = [];
});

function post(path: string, body: unknown): Promise<Response> {
  return fetch(`${proxy.baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
}

const user = (content: string) => [{ role: "user", content }];

describe("the key rail while spending.json is unreadable", () => {
  it.each([
    [
      "a paid chat model",
      "/v1/chat/completions",
      { model: PAID_MODEL, max_tokens: 10, messages: user("hi") },
    ],
    [
      "a paid model over /v1/messages",
      "/v1/messages",
      { model: PAID_MODEL, max_tokens: 10, messages: user("hi") },
    ],
    ["a partner route priced at $0 locally", "/v1/exa/search", { query: "x" }],
    ["placing a voice call", "/v1/voice/call", { to: "+14155550100", task: "hi" }],
  ])("refuses %s", async (_name, path, body) => {
    const res = await post(path, body);

    expect(res.ok).toBe(false);
    expect(await res.text()).toMatch(/unreadable/i);
    expect(billed).toEqual([]);
  });

  it("still serves a free model", async () => {
    const res = await post("/v1/chat/completions", {
      model: FREE_UPSTREAM,
      max_tokens: 10,
      messages: user("hi"),
    });

    expect(res.status).toBe(200);
    expect(billed).toEqual([]);
  });

  it.each([
    ["the account's usage", "/v1/usage"],
    ["the status of a voice call already placed", "/v1/voice/call/call_abc123"],
  ])("still reads %s", async (_name, path) => {
    const res = await fetch(`${proxy.baseUrl}${path}`);

    expect(res.status).toBe(200);
    expect(billed).toEqual([]);
  });
});
