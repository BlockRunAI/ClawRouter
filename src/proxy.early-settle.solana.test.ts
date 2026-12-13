import {
  createServer,
  request,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";

import { startProxy, type ProxyHandle } from "./proxy.js";
import { InMemorySpendControlStorage, SpendControl } from "./spend-control.js";
import { deriveAllKeys } from "./wallet.js";

/**
 * The Solana rail end to end with the real per-chain table and the real signer:
 * sol.blockrun.ai settles a chat payment it has received even when the reply
 * never reaches us, so a routed request whose reply is lost pays one model, not
 * every model of its chain. Only the gateway and the Solana RPC are fake.
 */

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const CHALLENGE = Buffer.from(
  JSON.stringify({
    x402Version: 2,
    resource: { url: "http://gw/v1/chat/completions" },
    accepts: [
      {
        scheme: "exact",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        amount: "5000",
        asset: USDC,
        payTo: "AQqnMFBwGZEoti85aTVRy8XYpKrho7GaMDx9ZB3CEeKA",
        maxTimeoutSeconds: 300,
        extra: { feePayer: "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4" },
      },
    ],
  }),
).toString("base64");

function rpcResult(method: string, params: unknown[]): unknown {
  const context = { slot: 400_000_000 };
  if (method === "getLatestBlockhash") {
    return {
      context,
      value: {
        blockhash: "9T1tBhLxWWKf1XhD9deySUK2tNcmGQhBsR2tMKFLgFUL",
        lastValidBlockHeight: 430_673_687,
      },
    };
  }
  if (method === "getAccountInfo" && params[0] === USDC) {
    const data = Buffer.alloc(82);
    data[44] = 6; // decimals
    data[45] = 1; // is_initialized
    return {
      context,
      value: {
        data: [data.toString("base64"), "base64"],
        executable: false,
        lamports: 1_461_600,
        owner: TOKEN_PROGRAM,
        rentEpoch: 0,
        space: 82,
      },
    };
  }
  return { context, value: null };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString();
}

let rpc: Server;
let gateway: Server;
let proxy: ProxyHandle;
const paidCalls: string[] = [];
/** What the gateway does with a paid call. Default: the reply never comes. */
let replyPaid: (res: ServerResponse) => void = (res) => void res.destroy();
const savedRpcEnv = process.env.CLAWROUTER_SOLANA_RPC_URL;

beforeAll(async () => {
  rpc = createServer(async (req, res) => {
    const { id, method, params } = JSON.parse(await readBody(req)) as {
      id: number;
      method: string;
      params?: unknown[];
    };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result: rpcResult(method, params ?? []) }));
  });
  await new Promise<void>((r) => rpc.listen(0, "127.0.0.1", r));
  process.env.CLAWROUTER_SOLANA_RPC_URL = `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`;

  gateway = createServer(async (req, res) => {
    const body = await readBody(req);
    if (!req.headers["payment-signature"]) {
      res.writeHead(402, { "content-type": "application/json", "PAYMENT-REQUIRED": CHALLENGE });
      res.end(JSON.stringify({ error: "payment required" }));
      return;
    }
    paidCalls.push((JSON.parse(body) as { model: string }).model);
    replyPaid(res);
  });
  await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", r));

  const keys = deriveAllKeys(MNEMONIC);
  proxy = await startProxy({
    wallet: { key: keys.evmPrivateKey, solanaPrivateKeyBytes: keys.solanaPrivateKeyBytes },
    paymentChain: "solana",
    apiBase: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`,
    port: 0,
    skipBalanceCheck: true,
    spendControl: new SpendControl({ storage: new InMemorySpendControlStorage() }),
  });
}, 30_000);

afterAll(async () => {
  await proxy?.close();
  for (const s of [gateway, rpc]) {
    s?.closeAllConnections?.();
    await new Promise<void>((r) => s?.close(() => r()));
  }
  if (savedRpcEnv === undefined) delete process.env.CLAWROUTER_SOLANA_RPC_URL;
  else process.env.CLAWROUTER_SOLANA_RPC_URL = savedRpcEnv;
});

it("a routed Solana request whose reply is lost is paid for once", async () => {
  const res = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "blockrun/auto",
      max_tokens: 10,
      messages: [{ role: "user", content: "hello" }],
    }),
    signal: AbortSignal.timeout(20_000),
  });

  expect(paidCalls).toHaveLength(1);
  expect(res.status).toBe(502);
  expect(await res.text()).toContain("payment_in_doubt");
}, 30_000);

it("a client that hangs up after paying and sends the same request again pays once", async () => {
  paidCalls.length = 0;
  replyPaid = (res) =>
    void setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "c1",
          object: "chat.completion",
          choices: [
            { index: 0, message: { role: "assistant", content: "served" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
        }),
      );
    }, 600);
  const body = JSON.stringify({
    model: "anthropic/claude-sonnet-4.6",
    max_tokens: 10,
    messages: [{ role: "user", content: "the same question" }],
  });
  const url = new URL(`${proxy.baseUrl}/v1/chat/completions`);

  // Hang up once the gateway has the payment: sol.blockrun.ai settles it anyway.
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
    const tick = setInterval(() => {
      if (paidCalls.length > 0) {
        clearInterval(tick);
        r.destroy();
      }
    }, 5);
  });
  await new Promise((r) => setTimeout(r, 50));

  const retry = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    signal: AbortSignal.timeout(20_000),
  });

  expect(paidCalls).toHaveLength(1);
  expect(retry.status).toBe(200);
  expect(await retry.text()).toContain("served");
}, 30_000);
