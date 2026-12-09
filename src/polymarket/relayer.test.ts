import { beforeEach, describe, expect, it, vi } from "vitest";
import { createWalletClient, http, type WalletClient } from "viem";
import { polygon } from "viem/chains";
import { OrderBuilder, Side, SignatureTypeV2 } from "@polymarket/clob-client-v2";

/**
 * A relayer batch is signed and submitted inside one SDK call. These tests pin how
 * a failure of that call is read: nothing signed or an explicit refusal means the
 * batch does not exist; anything else after signing means the relayer may hold it.
 */
const h = vi.hoisted(() => ({
  wallet: undefined as WalletClient | undefined,
  execute: vi.fn(),
}));

vi.mock("./wallet-adapter.js", () => ({
  // Throwaway key: never funded.
  getOrCreateWalletKey: () => "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
}));
vi.mock("./creds.js", () => ({
  loadBuilderCreds: () => ({ key: "k", secret: "c2VjcmV0", passphrase: "p" }),
  loadL2Creds: () => undefined,
  saveBuilderCreds: () => {},
  saveL2Creds: () => {},
}));
vi.mock("@polymarket/builder-relayer-client", () => ({
  RelayClient: class {
    constructor(_url: string, _chainId: number, wallet: WalletClient) {
      h.wallet = wallet;
    }
    executeDepositWalletBatch = h.execute;
  },
}));

import { getPolymarketAccount, polymarketSignatureCount } from "./client.js";
import { submitWalletBatch } from "./relayer.js";
import { SubmitOutcomeUnknownError } from "./spend-policy.js";

const WALLET = "0x00000000000000000000000000000000000000d1";
const CALLS = [{ target: WALLET, value: "0", data: "0x" }];

/** What the SDK does between fetching the nonce and posting: sign the batch with the key. */
async function signBatch(): Promise<void> {
  const wallet = h.wallet!;
  await wallet.signTypedData({
    account: wallet.account!,
    domain: { name: "DepositWallet", chainId: 137 },
    types: { Batch: [{ name: "nonce", type: "uint256" }] },
    primaryType: "Batch",
    message: { nonce: 1n },
  });
}

/** The two shapes the SDK's HTTP client throws. */
const noAnswer = () => new Error(JSON.stringify({ error: "connection error" }));
const answered = (status: number) =>
  new Error(JSON.stringify({ error: "request error", status, statusText: "x", data: {} }));

beforeEach(() => {
  h.execute.mockReset();
});

describe("the Polymarket key's signature count", () => {
  it("moves each time the key signs", async () => {
    const before = polymarketSignatureCount();
    await getPolymarketAccount().signMessage({ message: "hello" });
    expect(polymarketSignatureCount()).toBe(before + 1);
  });
});

describe("CLOB order signing", () => {
  // The order paths read "was anything signed" from this count, so the SDK's
  // order builder has to sign through the counted account in both modes.
  it.each([
    ["EOA", SignatureTypeV2.EOA, undefined],
    ["POLY_1271 deposit wallet", SignatureTypeV2.POLY_1271, WALLET],
  ])("moves the count (%s)", async (_label, signatureType, funder) => {
    const wallet = createWalletClient({
      account: getPolymarketAccount(),
      chain: polygon,
      transport: http("http://127.0.0.1:9"), // never contacted: a local account signs in-process
    });
    const builder = new OrderBuilder(wallet, 137, signatureType, funder);
    const before = polymarketSignatureCount();

    await builder.buildOrder(
      { tokenID: "123456789", price: 0.5, size: 10, side: Side.BUY },
      { tickSize: "0.01", negRisk: false },
    );

    expect(polymarketSignatureCount()).toBe(before + 1);
  });
});

describe("submitWalletBatch", () => {
  it("returns a handle once the relayer accepts the batch", async () => {
    h.execute.mockImplementationOnce(async () => {
      await signBatch();
      return { transactionID: "r-1", wait: async () => ({ transactionHash: "0xabc" }) };
    });

    const submitted = await submitWalletBatch(CALLS, WALLET, "Withdraw");

    await expect(submitted.wait()).resolves.toEqual({ transactionHash: "0xabc" });
  });

  it.each([
    ["never answers", noAnswer()],
    ["answers with a server error", answered(502)],
    ["answers that the request timed out", answered(408)],
    ["answers with a conflict", answered(409)],
  ])("reports an unknown outcome when the relayer %s the signed batch", async (_name, err) => {
    h.execute.mockImplementationOnce(async () => {
      await signBatch();
      throw err;
    });

    const failure = await submitWalletBatch(CALLS, WALLET, "Withdraw").catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(SubmitOutcomeUnknownError);
    expect((failure as Error).message).toMatch(/^Withdraw: /);
    expect((failure as Error).message).toMatch(/may still execute/);
  });

  it("passes a refusal of the signed batch through", async () => {
    const refusal = answered(400);
    h.execute.mockImplementationOnce(async () => {
      await signBatch();
      throw refusal;
    });

    await expect(submitWalletBatch(CALLS, WALLET, "Withdraw")).rejects.toBe(refusal);
  });

  it("passes a failure before anything was signed through", async () => {
    // The nonce lookup failed the same way a lost submit does, but no batch exists.
    const unreachable = noAnswer();
    h.execute.mockRejectedValueOnce(unreachable);

    await expect(submitWalletBatch(CALLS, WALLET, "Withdraw")).rejects.toBe(unreachable);
  });
});
