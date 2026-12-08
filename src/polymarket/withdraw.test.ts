import { describe, it, expect, vi } from "vitest";

const h = vi.hoisted(() => ({
  AGENT: "0x1111111111111111111111111111111111111111",
  VAULT: "0x2222222222222222222222222222222222222222",
  BRIDGE: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  executeDepositWalletBatch: vi.fn(),
  signer: undefined as { signTypedData: (data: unknown) => Promise<string> } | undefined,
}));

vi.mock("@polymarket/builder-relayer-client", () => ({
  RelayClient: class {
    constructor(_url: string, _chainId: number, wallet: { account: typeof h.signer }) {
      h.signer = wallet.account;
    }
    executeDepositWalletBatch = h.executeDepositWalletBatch;
  },
}));
vi.mock("@polymarket/builder-signing-sdk", () => ({ BuilderConfig: class {} }));
vi.mock("axios", () => ({
  default: { post: async () => ({ data: { address: { evm: h.BRIDGE } } }) },
}));
vi.mock("./client.js", () => ({
  getPolymarketAccount: () => ({ address: h.AGENT, signTypedData: async () => "0xsigned" }),
}));
vi.mock("./creds.js", () => ({
  loadBuilderCreds: () => ({ key: "k", secret: "s", passphrase: "p" }),
}));
vi.mock("./positions.js", () => ({ getFundsAddress: () => h.VAULT }));
vi.mock("./setup.js", () => ({
  getPublicClient: () => ({ readContract: async () => 5_000_000n }), // $5 pUSD
}));
vi.mock("./constants.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./constants.js")>()),
  getSigType: () => 3,
}));

import { InMemorySpendControlStorage, SpendControl } from "../spend-control.js";
import { withdrawFunds } from "./withdraw.js";

describe("withdraw gating (input validation, no network)", () => {
  // A non-positive amount_usd would otherwise reach the balance check
  // (amountRaw > balanceRaw is false for zero or negative amounts) and the
  // bridge/transfer call downstream. Reject before any network call, same as
  // fund.ts's amount_usd guard.
  it("rejects a negative amount_usd before touching the network", async () => {
    const r = await withdrawFunds({ amount_usd: -5 });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/amount_usd must be a positive dollar amount/i);
  });

  it("rejects amount_usd of zero before touching the network", async () => {
    const r = await withdrawFunds({ amount_usd: 0 });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/amount_usd must be a positive dollar amount/i);
  });
});

describe("withdraw spend accounting on the relayer path", () => {
  it("keeps a submitted withdrawal counted when its confirmation times out", async () => {
    const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
    control.setLimit("daily", 5);
    h.executeDepositWalletBatch.mockResolvedValueOnce({
      transactionID: "relayer-1",
      wait: async () => undefined,
    });

    const r = await withdrawFunds({ amount_usd: 3, confirm: true }, { spendControl: control });

    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/did not confirm/i);
    expect(control.getSpending("daily")).toBe(3);
  });

  it.each([
    ["keeps", "the submit reply is lost", true, '{"error":"connection error"}', 3],
    ["releases", "the relayer refuses it", true, '{"error":"request error","status":400}', 0],
    ["releases", "it fails before signing", false, '{"error":"connection error"}', 0],
  ])("%s a withdrawal's spend when %s", async (_verb, _when, sign, message, spent) => {
    const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
    control.setLimit("daily", 5);
    h.executeDepositWalletBatch.mockImplementationOnce(async () => {
      if (sign) await h.signer!.signTypedData({});
      throw new Error(message);
    });

    const r = await withdrawFunds({ amount_usd: 3, confirm: true }, { spendControl: control });

    expect(r.isError).toBe(true);
    expect(h.executeDepositWalletBatch).toHaveBeenCalled();
    expect(control.getSpending("daily")).toBe(spent);
  });
});
