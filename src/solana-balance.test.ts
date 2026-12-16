import { beforeEach, describe, expect, it, vi } from "vitest";

const getTokenAccountsByOwnerMock = vi.fn();

vi.mock("@solana/kit", () => ({
  address: (value: string) => value,
  createSolanaRpc: () => ({
    getTokenAccountsByOwner: getTokenAccountsByOwnerMock,
  }),
}));

import { SolanaBalanceMonitor } from "./solana-balance.js";

const WALLET = "11111111111111111111111111111111";

function tokenAccountResponse(amount: string) {
  return {
    value: [
      {
        account: {
          data: {
            parsed: {
              info: {
                tokenAmount: { amount },
              },
            },
          },
        },
      },
    ],
  };
}

describe("SolanaBalanceMonitor singleflight and invalidation", () => {
  beforeEach(() => {
    getTokenAccountsByOwnerMock.mockReset();
  });

  it("coalesces concurrent checkBalance calls into a single RPC read", async () => {
    let resolveSend!: (val: unknown) => void;
    getTokenAccountsByOwnerMock.mockImplementation(() => ({
      send: () =>
        new Promise((resolve) => {
          resolveSend = resolve;
        }),
    }));

    const monitor = new SolanaBalanceMonitor(WALLET, "https://rpc.example");
    const p1 = monitor.checkBalance();
    const p2 = monitor.checkBalance();
    const p3 = monitor.checkSufficient(500_000n);

    expect(getTokenAccountsByOwnerMock).toHaveBeenCalledTimes(1);
    resolveSend(tokenAccountResponse("3000000"));

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1.balance).toBe(3_000_000n);
    expect(r2.balance).toBe(3_000_000n);
    expect(r3.sufficient).toBe(true);
    expect(getTokenAccountsByOwnerMock).toHaveBeenCalledTimes(1);
  });

  it("does not let a pre-invalidation in-flight read overwrite newer cache state", async () => {
    const resolvers: Array<(val: unknown) => void> = [];
    getTokenAccountsByOwnerMock.mockImplementation(() => ({
      send: () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    }));

    const monitor = new SolanaBalanceMonitor(WALLET, "https://rpc.example");
    const staleCall = monitor.checkBalance();
    expect(getTokenAccountsByOwnerMock).toHaveBeenCalledTimes(1);

    monitor.invalidate();
    const freshCall = monitor.checkBalance();
    expect(getTokenAccountsByOwnerMock).toHaveBeenCalledTimes(2);

    resolvers[1]!(tokenAccountResponse("500000"));
    expect((await freshCall).balance).toBe(500_000n);

    resolvers[0]!(tokenAccountResponse("8000000"));
    await staleCall;

    const cached = await monitor.checkBalance();
    expect(cached.balance).toBe(500_000n);
    expect(getTokenAccountsByOwnerMock).toHaveBeenCalledTimes(2);
  });

  it("holds an admitted estimate so concurrent checks see what it leaves", async () => {
    getTokenAccountsByOwnerMock.mockReturnValue({
      send: async () => tokenAccountResponse("300000"),
    });
    const monitor = new SolanaBalanceMonitor(WALLET, "https://rpc.example");

    const [a, b] = await Promise.all([
      monitor.checkSufficient(300_000n, 200_000n),
      monitor.checkSufficient(300_000n, 200_000n),
    ]);
    expect([a.sufficient, b.sufficient].sort()).toEqual([false, true]);

    (a.sufficient ? a : b).release?.();
    expect((await monitor.checkSufficient(300_000n)).sufficient).toBe(true);
  });

  it("re-reads after a payment larger than the cached balance", async () => {
    getTokenAccountsByOwnerMock
      .mockReturnValueOnce({ send: async () => tokenAccountResponse("1000000") })
      .mockReturnValueOnce({ send: async () => tokenAccountResponse("200000") });
    const monitor = new SolanaBalanceMonitor(WALLET, "https://rpc.example");
    await monitor.checkBalance();

    monitor.deductEstimated(600_000n);
    monitor.deductEstimated(600_000n);

    expect((await monitor.checkBalance()).balance).toBe(200_000n);
    expect(getTokenAccountsByOwnerMock).toHaveBeenCalledTimes(2);
  });

  it("does not let a read that started before a payment overwrite its deduction", async () => {
    const resolvers: Array<(val: unknown) => void> = [];
    getTokenAccountsByOwnerMock.mockImplementation(() => ({
      send: () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    }));
    const monitor = new SolanaBalanceMonitor(WALLET, "https://rpc.example");

    const before = monitor.checkBalance();
    monitor.deductEstimated(300_000n);
    resolvers[0]!(tokenAccountResponse("1000000"));
    await before;

    const next = monitor.checkBalance();
    expect(getTokenAccountsByOwnerMock).toHaveBeenCalledTimes(2);
    resolvers[1]!(tokenAccountResponse("700000"));
    expect((await next).balance).toBe(700_000n);
  });
});
