/**
 * What ClawRouter will sign for, whatever a 402 asks (payment-terms.ts).
 *
 * The accepted offers below are the ones the three live gateways sent on
 * 2026-12-01; a rule that refused any of them would brick that chain.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { x402Client } from "@x402/fetch";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { toClientEvmSigner } from "@x402/evm";
import { createPublicClient, http } from "viem";
import { base } from "viem/chains";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it } from "vitest";

import { pollApiKeyJob } from "./api-key.js";
import {
  assertGatewayPollUrl,
  isPayableTerms,
  PaymentTermsError,
  PollUrlOriginError,
  registerPaymentTermsHook,
  registerPaymentTermsPolicy,
  type PolicyClient,
} from "./payment-terms.js";

const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const ARC_USDC = "0x3600000000000000000000000000000000000000";
const SOL_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOL_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const WETH_BASE = "0x4200000000000000000000000000000000000006";

describe("isPayableTerms", () => {
  it("accepts every offer the live gateways send", () => {
    expect(isPayableTerms({ network: "eip155:8453", asset: BASE_USDC })).toBe(true);
    expect(isPayableTerms({ network: "eip155:5042", asset: ARC_USDC })).toBe(true);
    expect(isPayableTerms({ network: SOL_MAINNET, asset: SOL_USDC })).toBe(true);
  });

  it("accepts the other spellings of the same terms", () => {
    expect(isPayableTerms({ network: "eip155:8453", asset: BASE_USDC.toLowerCase() })).toBe(true);
    expect(isPayableTerms({ network: "base", asset: BASE_USDC })).toBe(true);
    expect(isPayableTerms({ network: "solana", asset: SOL_USDC })).toBe(true);
    expect(
      isPayableTerms({
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
        asset: SOL_USDC,
      }),
    ).toBe(true);
  });

  it("refuses another token on a payable chain", () => {
    expect(isPayableTerms({ network: "eip155:8453", asset: WETH_BASE })).toBe(false);
    // Arc's USDC address on Base is not Base's USDC
    expect(isPayableTerms({ network: "eip155:8453", asset: ARC_USDC })).toBe(false);
  });

  it("refuses USDC on a chain BlockRun does not settle on", () => {
    expect(
      isPayableTerms({ network: "eip155:1", asset: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" }),
    ).toBe(false);
    expect(isPayableTerms({ network: "eip155:84532", asset: BASE_USDC })).toBe(false);
    expect(isPayableTerms({ network: "solana-devnet", asset: SOL_USDC })).toBe(false);
  });

  it("refuses a Solana mint that differs only in case", () => {
    expect(isPayableTerms({ network: SOL_MAINNET, asset: SOL_USDC.toLowerCase() })).toBe(false);
  });

  it("refuses missing or non-string fields", () => {
    expect(isPayableTerms({ network: "eip155:8453" })).toBe(false);
    expect(isPayableTerms({ asset: BASE_USDC })).toBe(false);
    expect(isPayableTerms({ network: 8453, asset: BASE_USDC })).toBe(false);
  });
});

describe("the policy on a real x402 client", () => {
  const offer = (asset: string, network = "eip155:8453") => ({
    scheme: "exact",
    network,
    amount: "1000",
    asset,
    payTo: "0xe9030014F5DAe217d0A152f02A043567b16c1aBf",
    maxTimeoutSeconds: 300,
    extra: { name: "USD Coin", version: "2" },
  });
  const challenge = (accepts: unknown[]) =>
    ({
      x402Version: 2,
      resource: { url: "https://blockrun.ai/api/v1/chat/completions" },
      accepts,
    }) as Parameters<x402Client["createPaymentPayload"]>[0];

  function client() {
    const account = privateKeyToAccount(generatePrivateKey());
    const signer = toClientEvmSigner(
      account,
      createPublicClient({ chain: base, transport: http("http://127.0.0.1:1") }),
    );
    const x402 = new x402Client().setSpendControls(false);
    registerPaymentTermsPolicy(x402 as unknown as PolicyClient);
    registerExactEvmScheme(x402, { signer });
    let signed = 0;
    x402.onAfterPaymentCreation(async () => {
      signed++;
    });
    return { x402, signed: () => signed };
  }

  it("refuses, unsigned, a 402 that only offers another token", async () => {
    const { x402, signed } = client();
    await expect(x402.createPaymentPayload(challenge([offer(WETH_BASE)]))).rejects.toBeInstanceOf(
      PaymentTermsError,
    );
    expect(signed()).toBe(0);
  });

  it("names what was asked in the refusal", async () => {
    const { x402 } = client();
    await expect(x402.createPaymentPayload(challenge([offer(WETH_BASE)]))).rejects.toThrow(
      /0x4200000000000000000000000000000000000006 on eip155:8453.*Nothing was signed/,
    );
  });

  it("picks the USDC offer when a 402 lists a foreign token first", async () => {
    const { x402, signed } = client();
    const payload = await x402.createPaymentPayload(
      challenge([offer(WETH_BASE), offer(BASE_USDC)]),
    );
    expect(payload.accepted.asset).toBe(BASE_USDC);
    expect(signed()).toBe(1);
  });

  it("still signs the live Base offer", async () => {
    const { x402, signed } = client();
    const payload = await x402.createPaymentPayload(challenge([offer(BASE_USDC)]));
    expect(payload.accepted.network).toBe("eip155:8453");
    expect(signed()).toBe(1);
  });
});

describe("registerPaymentTermsHook (the batch payer's client)", () => {
  type Hook = (ctx: { selectedRequirements: Record<string, unknown> }) => Promise<unknown>;
  function hooked() {
    let hook: Hook | undefined;
    registerPaymentTermsHook({
      onBeforePaymentCreation: (h) => {
        hook = h as Hook;
      },
    });
    return hook!;
  }

  it("lets the live Solana batch offer through", async () => {
    await expect(
      hooked()({
        selectedRequirements: { scheme: "batch-settlement", network: SOL_MAINNET, asset: SOL_USDC },
      }),
    ).resolves.toBeUndefined();
  });

  it("refuses another mint", async () => {
    await expect(
      hooked()({
        selectedRequirements: {
          network: SOL_MAINNET,
          asset: "So11111111111111111111111111111111111111112",
        },
      }),
    ).rejects.toBeInstanceOf(PaymentTermsError);
  });
});

describe("assertGatewayPollUrl", () => {
  const apiBase = "https://blockrun.ai/api";

  it("keeps a poll URL on the gateway's origin", () => {
    expect(assertGatewayPollUrl("https://blockrun.ai/api/v1/videos/abc", apiBase)).toBe(
      "https://blockrun.ai/api/v1/videos/abc",
    );
  });

  it.each([
    ["another host", "https://evil.example/api/v1/videos/abc"],
    ["a sibling subdomain", "https://sol.blockrun.ai/api/v1/videos/abc"],
    ["a lookalike host", "https://blockrun.ai.evil.example/api/v1/videos/abc"],
    ["plain http", "http://blockrun.ai/api/v1/videos/abc"],
    ["another port", "https://blockrun.ai:8443/api/v1/videos/abc"],
    ["userinfo pointing elsewhere", "https://blockrun.ai@evil.example/v1/videos/abc"],
    ["an unparseable URL", "not a url"],
  ])("refuses %s", (_label, url) => {
    expect(() => assertGatewayPollUrl(url, apiBase)).toThrow(PollUrlOriginError);
  });
});

describe("pollApiKeyJob does not send the key off the gateway", () => {
  let other: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((r) => (other ? other.close(() => r()) : r()));
    other = undefined;
  });

  it("refuses a poll_url on another host before any request", async () => {
    let hits = 0;
    other = createServer((_req, res) => {
      hits++;
      res.end("{}");
    });
    await new Promise<void>((r) => other!.listen(0, "127.0.0.1", r));
    const otherUrl = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;

    const sent: string[] = [];
    const payFetch = async (input: RequestInfo | URL) => {
      sent.push(String(input));
      return fetch(input);
    };
    const accepted = new Response(JSON.stringify({ id: "j1", poll_url: `${otherUrl}/v1/x/j1` }), {
      status: 202,
      headers: { "content-type": "application/json" },
    });

    await expect(
      pollApiKeyJob(accepted, payFetch, "https://api.blockrun.ai", new AbortController().signal),
    ).rejects.toBeInstanceOf(PollUrlOriginError);
    expect(sent).toEqual([]);
    expect(hits).toBe(0);
  });
});
