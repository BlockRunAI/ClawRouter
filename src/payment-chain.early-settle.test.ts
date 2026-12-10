import { describe, expect, it } from "vitest";

import { settlesUnansweredAfterMs } from "./payment-chain.js";

/** When each gateway may settle a chat payment although the model has not answered. */
describe("settlesUnansweredAfterMs", () => {
  it("is 10s for any model on Solana, whose signed payments expire in about a minute", () => {
    expect(settlesUnansweredAfterMs("solana", "openai/gpt-5.4-nano")).toBe(10_000);
    expect(settlesUnansweredAfterMs("solana", "anthropic/claude-fable-5.1")).toBe(10_000);
  });

  it("is 45s for Fable 5.2 on every chain", () => {
    for (const chain of ["base", "solana", "arc"] as const) {
      expect(settlesUnansweredAfterMs(chain, "anthropic/claude-fable-5.2")).toBe(45_000);
    }
  });

  it("knows Fable 5.2 under every name the gateways serve it by", () => {
    for (const name of ["anthropic/claude-fable-5-2", "claude-fable-5.2", "claude-fable-5-2"]) {
      expect(settlesUnansweredAfterMs("base", name)).toBe(45_000);
    }
    expect(settlesUnansweredAfterMs("base", "claude-fable-5-20260101")).toBeUndefined();
  });

  it("does not happen for other models on Base and Arc: they settle after the answer", () => {
    expect(settlesUnansweredAfterMs("base", "openai/gpt-5.4-nano")).toBeUndefined();
    expect(settlesUnansweredAfterMs("arc", "anthropic/claude-fable-5.1")).toBeUndefined();
  });
});
