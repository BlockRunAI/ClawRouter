import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A direct (EOA) withdrawal, with real viem and the real signing account against
 * a local JSON-RPC node. What is pinned: how each answer to the broadcast of the
 * signed transfer is read. Only an answer that proves the transaction was thrown
 * away gives the budget back; a node that says "already known", fails internally
 * or does not answer may have it in the mempool.
 */
const h = vi.hoisted(() => ({
  rpcUrls: [] as string[],
  bridge: { host: "" },
  OWNER: "0x00000000000000000000000000000000000000d1",
  BRIDGE: "0x00000000000000000000000000000000000000b1",
}));

vi.mock("./wallet-adapter.js", () => ({
  // Throwaway key: never funded.
  getOrCreateWalletKey: () => "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
}));
vi.mock("./constants.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./constants.js")>()),
  POLYGON_RPC_URLS: h.rpcUrls,
  get BRIDGE_API_HOST() {
    return h.bridge.host;
  },
  getSigType: () => 0,
  getBuilderCode: () => "",
}));
vi.mock("./positions.js", () => ({ getFundsAddress: () => h.OWNER }));
vi.mock("./setup.js", () => ({
  getPublicClient: () => ({
    readContract: async () => 5_000_000n, // $5 pUSD
    waitForTransactionReceipt: async () => ({}),
  }),
}));

import { InMemorySpendControlStorage, SpendControl } from "../spend-control.js";
import { polymarketSignatureCount } from "./client.js";
import { withdrawFunds } from "./withdraw.js";

type Rpc = { id: number; method: string };
type Reply = { http?: number; body: unknown };

let node: Server;
let broadcasts = 0;
/** How the node answers eth_sendRawTransaction, and the nonce lookup before it. */
let onBroadcast: (rpc: Rpc) => Reply;
let onNonce: (rpc: Rpc) => Reply;

const result = (rpc: Rpc, value: unknown): Reply => ({
  body: { jsonrpc: "2.0", id: rpc.id, result: value },
});
const rpcError = (rpc: Rpc, code: number, message: string, http?: number): Reply => ({
  http,
  body: { jsonrpc: "2.0", id: rpc.id, error: { code, message } },
});

function answer(rpc: Rpc): Reply {
  switch (rpc.method) {
    case "eth_chainId":
      return result(rpc, "0x89");
    case "eth_getTransactionCount":
      return onNonce(rpc);
    case "eth_estimateGas":
      return result(rpc, "0x5208");
    case "eth_maxPriorityFeePerGas":
    case "eth_gasPrice":
      return result(rpc, "0x3b9aca00");
    case "eth_getBlockByNumber":
      return result(rpc, {
        baseFeePerGas: "0x3b9aca00",
        number: "0x1",
        hash: `0x${"1".repeat(64)}`,
        timestamp: "0x1",
        transactions: [],
        gasLimit: "0x1c9c380",
        gasUsed: "0x0",
      });
    case "eth_sendRawTransaction":
      broadcasts += 1;
      return onBroadcast(rpc);
    default:
      return rpcError(rpc, -32601, `method not found: ${rpc.method}`);
  }
}

beforeAll(async () => {
  node = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.url === "/withdraw") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ address: { evm: h.BRIDGE } }));
        return;
      }
      const reply = answer(JSON.parse(Buffer.concat(chunks).toString()) as Rpc);
      res.writeHead(reply.http ?? 200, { "content-type": "application/json" });
      res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(node.address() as AddressInfo).port}`;
  h.rpcUrls.push(url);
  h.bridge.host = url;
});

afterAll(async () => {
  node.closeAllConnections?.();
  await new Promise<void>((r) => node.close(() => r()));
});

beforeEach(() => {
  broadcasts = 0;
  onNonce = (rpc) => result(rpc, "0x1");
  onBroadcast = (rpc) => result(rpc, `0x${"ab".repeat(32)}`);
});

async function withdraw() {
  const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
  control.setLimit("daily", 5);
  const signedBefore = polymarketSignatureCount();
  const r = await withdrawFunds({ amount_usd: 3, confirm: true }, { spendControl: control });
  return { r, control, signed: polymarketSignatureCount() - signedBefore };
}

describe("a direct withdrawal against a real node", () => {
  it("is counted once the node takes the signed transfer", async () => {
    const { r, control, signed } = await withdraw();

    expect(r.isError).toBeFalsy();
    expect(signed).toBe(1);
    expect(broadcasts).toBe(1);
    expect(control.getSpending("daily")).toBe(3);
  });

  it.each<[string, (rpc: Rpc) => Reply]>([
    ["says it already knows the transaction", (rpc) => rpcError(rpc, -32000, "already known")],
    ["fails internally", (rpc) => rpcError(rpc, -32603, "Internal error")],
    ["reports its own upstream timed out", (rpc) => rpcError(rpc, -32000, "request timed out")],
    ["answers 502", () => ({ http: 502, body: "bad gateway" })],
    ["answers 408", () => ({ http: 408, body: { message: "request timeout" } })],
    ["answers 500 around a JSON-RPC error", (rpc) => rpcError(rpc, -32000, "already known", 500)],
  ])("stays counted when the node %s", async (_name, reply) => {
    onBroadcast = reply;

    const { r, control, signed } = await withdraw();

    expect(r.isError).toBe(true);
    expect(signed).toBe(1);
    expect(broadcasts).toBe(1);
    expect(r.text).toMatch(/counted against any spend limits/i);
    expect(control.getSpending("daily")).toBe(3);
    expect(control.checkAmount(3).allowed).toBe(false);
  });

  it.each<[string, (rpc: Rpc) => Reply]>([
    [
      "the wallet cannot pay the gas",
      (rpc) => rpcError(rpc, -32000, "insufficient funds for gas * price + value"),
    ],
    ["the nonce is used up", (rpc) => rpcError(rpc, -32000, "nonce too low")],
    [
      "the fee is under the base fee",
      (rpc) => rpcError(rpc, -32000, "max fee per gas less than block base fee"),
    ],
    ["the node throttles the request", () => ({ http: 429, body: { message: "slow down" } })],
  ])("is released when the node refuses it because %s", async (_name, reply) => {
    onBroadcast = reply;

    const { r, control, signed } = await withdraw();

    expect(r.isError).toBe(true);
    expect(signed).toBe(1);
    expect(r.text).not.toMatch(/counted against any spend limits/i);
    expect(control.getSpending("daily")).toBe(0);
    expect(control.checkAmount(5).allowed).toBe(true);
  });

  it("is released when it fails before anything is signed", async () => {
    onNonce = () => ({ http: 502, body: "bad gateway" });

    const { r, control, signed } = await withdraw();

    expect(r.isError).toBe(true);
    expect(signed).toBe(0);
    expect(broadcasts).toBe(0);
    expect(control.getSpending("daily")).toBe(0);
  });
});
