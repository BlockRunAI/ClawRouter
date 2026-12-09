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
  fetchWithinOrigin,
  PollUrlOriginError,
  RedirectOriginError,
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

  it("refuses, unsigned, an offer that splits its amount across recipients", async () => {
    const { x402, signed } = client();
    const split = {
      ...offer(BASE_USDC),
      extra: {
        name: "USD Coin",
        version: "2",
        splits: [{ payTo: "0x1aA67D6375b98C476C427C7aca397045F52e25E1", amount: "999" }],
      },
    };
    await expect(x402.createPaymentPayload(challenge([split]))).rejects.toBeInstanceOf(
      PaymentTermsError,
    );
    expect(signed()).toBe(0);
  });

  it("still signs the live Base offer", async () => {
    const { x402, signed } = client();
    const payload = await x402.createPaymentPayload(challenge([offer(BASE_USDC)]));
    expect(payload.accepted.network).toBe("eip155:8453");
    expect(signed()).toBe(1);
  });
});

describe("split recipients", () => {
  // @x402/svm 2.33 signs `extra.splits`: further payees taking a share of the
  // amount. The payee lists in spending.json only ever see `payTo`.
  const OTHER = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  const solOffer = (extra?: unknown) => ({ network: SOL_MAINNET, asset: SOL_USDC, extra });

  it("refuses an offer that names further recipients", () => {
    expect(isPayableTerms(solOffer({ splits: [{ payTo: OTHER, amount: "999" }] }))).toBe(false);
    // On every chain: the rule is one payee, whichever signer learns splits next.
    expect(
      isPayableTerms({
        network: "eip155:8453",
        asset: BASE_USDC,
        extra: { name: "USD Coin", version: "2", splits: [{ payTo: OTHER, amount: "1" }] },
      }),
    ).toBe(false);
  });

  it("refuses a splits value it cannot read as an empty list", () => {
    expect(isPayableTerms(solOffer({ splits: "none" }))).toBe(false);
    expect(isPayableTerms(solOffer({ splits: { 0: { payTo: OTHER, amount: "1" } } }))).toBe(false);
  });

  it("accepts the offers that name none, as the live gateways' do", () => {
    expect(isPayableTerms(solOffer())).toBe(true);
    expect(isPayableTerms(solOffer({ feePayer: OTHER }))).toBe(true);
    expect(isPayableTerms(solOffer({ splits: [] }))).toBe(true);
    expect(isPayableTerms(solOffer({ splits: null }))).toBe(true);
  });

  it("refuses at the batch payer's hook, and says why", async () => {
    let hook: ((ctx: { selectedRequirements: unknown }) => Promise<unknown>) | undefined;
    registerPaymentTermsHook({
      onBeforePaymentCreation: (h) => {
        hook = h as typeof hook;
      },
    });
    await expect(
      hook!({ selectedRequirements: solOffer({ splits: [{ payTo: OTHER, amount: "999" }] }) }),
    ).rejects.toThrow(/split across several recipients.*single payee.*Nothing was signed/);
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

describe("EVM transfer method", () => {
  it("accepts EIP-3009, stated or implied", () => {
    expect(
      isPayableTerms({ network: "eip155:8453", asset: BASE_USDC, extra: { name: "USD Coin" } }),
    ).toBe(true);
    expect(
      isPayableTerms({
        network: "eip155:5042",
        asset: ARC_USDC,
        extra: { assetTransferMethod: "eip3009" },
      }),
    ).toBe(true);
  });

  it("refuses a permit2 offer, which can have an unlimited approval signed", () => {
    expect(
      isPayableTerms({
        network: "eip155:8453",
        asset: BASE_USDC,
        extra: { assetTransferMethod: "permit2" },
      }),
    ).toBe(false);
  });
});

describe("fetchWithinOrigin", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  });
  async function serve(
    handler: (
      req: import("node:http").IncomingMessage,
      body: string,
      res: import("node:http").ServerResponse,
    ) => void,
  ) {
    const s = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => handler(req, Buffer.concat(chunks).toString(), res));
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  }

  it("follows a same-origin 308 and re-sends the body and payment header", async () => {
    const seen: Array<{ url?: string; body: string; pay?: string }> = [];
    const url = await serve((req, body, res) => {
      seen.push({ url: req.url, body, pay: req.headers["payment-signature"] as string });
      if (req.url === "/v1/chat/completions/") {
        res.writeHead(308, { location: "/v1/chat/completions" });
        return res.end();
      }
      res.end("ok");
    });
    const res = await fetchWithinOrigin(
      fetch,
      new Request(`${url}/v1/chat/completions/`, {
        method: "POST",
        headers: { "payment-signature": "signed" },
        body: '{"a":1}',
      }),
    );
    expect(await res.text()).toBe("ok");
    expect(seen.map((s) => [s.url, s.body, s.pay])).toEqual([
      ["/v1/chat/completions/", '{"a":1}', "signed"],
      ["/v1/chat/completions", '{"a":1}', "signed"],
    ]);
  });

  it("refuses a redirect to another origin before sending anything there", async () => {
    let elsewhereHits = 0;
    const elsewhere = await serve((_req, _body, res) => {
      elsewhereHits++;
      res.end("stolen");
    });
    const gateway = await serve((_req, _body, res) => {
      res.writeHead(307, { location: `${elsewhere}/collect` });
      res.end();
    });
    await expect(
      fetchWithinOrigin(
        fetch,
        new Request(`${gateway}/v1/x`, {
          method: "POST",
          headers: { "payment-signature": "signed" },
          body: "{}",
        }),
      ),
    ).rejects.toBeInstanceOf(RedirectOriginError);
    expect(elsewhereHits).toBe(0);
  });

  it("turns a 303 into a body-less GET", async () => {
    const seen: Array<[string | undefined, string | undefined, string]> = [];
    const url = await serve((req, body, res) => {
      seen.push([req.method, req.url, body]);
      if (req.url === "/a") {
        res.writeHead(303, { location: "/b" });
        return res.end();
      }
      res.end("done");
    });
    await fetchWithinOrigin(fetch, new Request(`${url}/a`, { method: "POST", body: "x" }));
    expect(seen).toEqual([
      ["POST", "/a", "x"],
      ["GET", "/b", ""],
    ]);
  });
});

describe("authorization lifetime", () => {
  const terms = (maxTimeoutSeconds: unknown) => ({
    network: "eip155:8453",
    asset: BASE_USDC,
    maxTimeoutSeconds,
  });

  it("accepts every window the gateways ask for", () => {
    for (const t of [300, 600, 3600, undefined]) expect(isPayableTerms(terms(t))).toBe(true);
    expect(isPayableTerms({ network: SOL_MAINNET, asset: SOL_USDC, maxTimeoutSeconds: 3600 })).toBe(
      true,
    );
  });

  it("refuses a window longer than an hour, or one it cannot read", () => {
    for (const t of [3601, 30 * 24 * 3600, Infinity, 0, -1, NaN, "300"]) {
      expect(isPayableTerms(terms(t))).toBe(false);
    }
  });

  it("a real x402 client signs nothing for a month-long authorization", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const signer = toClientEvmSigner(
      account,
      createPublicClient({ chain: base, transport: http("http://127.0.0.1:1") }),
    );
    const x402 = new x402Client().setSpendControls(false);
    registerPaymentTermsPolicy(x402 as unknown as PolicyClient);
    registerExactEvmScheme(x402, { signer });
    await expect(
      x402.createPaymentPayload({
        x402Version: 2,
        resource: { url: "https://blockrun.ai/api/v1/chat/completions" },
        accepts: [
          {
            scheme: "exact",
            network: "eip155:8453",
            amount: "1000",
            asset: BASE_USDC,
            payTo: "0xe9030014F5DAe217d0A152f02A043567b16c1aBf",
            maxTimeoutSeconds: 30 * 24 * 3600,
            extra: { name: "USD Coin", version: "2" },
          },
        ],
      } as Parameters<x402Client["createPaymentPayload"]>[0]),
    ).rejects.toThrow(/at most 60 minutes/);
  });
});
