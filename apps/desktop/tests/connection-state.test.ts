import { describe, expect, it } from "vitest";
import { walletActivity } from "../src/connection-state";
import type { DashboardData } from "../electron/core/types";

type Proxy = DashboardData["proxy"];
const EVM = "0x1111111111111111111111111111111111111111";
const SOL = "So11111111111111111111111111111111111111112";
const running = (over: Partial<Proxy> = {}): Proxy => ({
  reachable: true,
  paymentChain: "base",
  configuredChain: "base",
  wallet: EVM,
  activeWallet: EVM,
  solana: SOL,
  activeSolana: SOL,
  ...over,
});

describe("walletActivity", () => {
  it("claims payment only when the running router pays from this wallet", () => {
    expect(walletActivity(running(), "base")).toEqual({
      active: true,
      text: "Active — all agents pay from this wallet",
    });
  });

  it("Arc shares the EVM address with Base", () => {
    expect(
      walletActivity(running({ paymentChain: "arc", configuredChain: "arc" }), "arc").active,
    ).toBe(true);
  });

  it("does not claim payment while the router is offline", () => {
    expect(walletActivity(running({ reachable: false }), "base")).toEqual({
      active: false,
      text: "Router offline — wallet not active",
    });
    expect(walletActivity(undefined, "base").active).toBe(false);
  });

  it("does not claim payment in API-key mode", () => {
    expect(walletActivity(running({ authMode: "api-key" }), "base").text).toBe(
      "Not used in API key mode",
    );
  });

  it("asks for a restart when a wallet change is not picked up yet", () => {
    for (const over of [
      { walletRestartChains: ["solana"] as Proxy["walletRestartChains"] },
      { walletRestartRequired: true },
      { chainRestartRequired: true },
      { configuredSolana: "Different1111111111111111111111111111111111", activeSolana: SOL },
    ]) {
      const state = walletActivity(
        running({ paymentChain: "solana", configuredChain: "solana", ...over }),
        "solana",
      );
      expect(state.active, JSON.stringify(over)).toBe(false);
      expect(state.text).toMatch(/Restart ClawRouter/);
    }
  });

  it("does not claim payment for a default the running router has not switched to", () => {
    expect(walletActivity(running({ configuredChain: "solana" }), "solana")).toEqual({
      active: false,
      text: "Default network — active payment not confirmed yet",
    });
    expect(walletActivity(running({ activeWallet: undefined }), "base").active).toBe(false);
  });
});
