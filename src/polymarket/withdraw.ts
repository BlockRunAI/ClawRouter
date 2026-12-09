// src/utils/polymarket/withdraw.ts
//
// Cash out: pUSD in the deposit wallet → native USDC on Base, delivered to the
// BlockRun agent wallet (the same key/address that pays x402 AI fees) — closing
// the loop. Flow (Polymarket bridge):
//   1. POST /withdraw {address, toChainId, toTokenAddress, recipientAddr} → a
//      one-time EVM bridge address.
//   2. Transfer pUSD FROM the deposit wallet TO that bridge address (gasless
//      relayer WALLET batch; or a direct tx in EOA mode). The amount sent IS the
//      withdrawal amount.
//   3. The bridge unwraps pUSD → USDC (Collateral Offramp + Uniswap v3) and
//      sends it to recipientAddr on Base. Instant, no Polymarket fee (minor
//      swap slippage may apply).
import axios from "axios";
import {
  BaseError,
  encodeFunctionData,
  FeeCapTooHighError,
  FeeCapTooLowError,
  formatUnits,
  http,
  createWalletClient,
  HttpRequestError,
  InsufficientFundsError,
  IntrinsicGasTooHighError,
  IntrinsicGasTooLowError,
  NonceTooLowError,
  TipAboveFeeCapError,
  TransactionTypeNotSupportedError,
  type Hex,
} from "viem";
import { polygon } from "viem/chains";
import {
  BASE_CHAIN_ID,
  BASE_USDC,
  BRIDGE_API_HOST,
  ERC20_ABI,
  getBuilderCode,
  getSigType,
  POLYGON_RPC_URLS,
  PUSD_COLLATERAL,
  PUSD_DECIMALS,
} from "./constants.js";
import { getPolymarketAccount } from "./client.js";
import type { ToolResult } from "./orders.js";
import { mapClobError } from "./orders.js";
import { getFundsAddress } from "./positions.js";
import { submitWalletBatch, type SubmittedWalletBatch } from "./relayer.js";
import { getPublicClient } from "./setup.js";
import {
  isClientErrorStatus,
  signUnderSpendPolicy,
  submitSigned,
  SubmitOutcomeUnknownError,
  type PolymarketSpendDeps,
} from "./spend-policy.js";
import { usdToBaseUnits } from "./units.js";

async function rawPusdBalance(owner: Hex): Promise<bigint> {
  return getPublicClient().readContract({
    address: PUSD_COLLATERAL as Hex,
    abi: ERC20_ABI,
    functionName: "balanceOf",
    args: [owner],
  });
}

/** viem's names for a node rejecting a transaction as it validates it: none of these enters the mempool. */
const REJECTED_ON_VALIDATION = [
  FeeCapTooHighError,
  FeeCapTooLowError,
  InsufficientFundsError,
  IntrinsicGasTooHighError,
  IntrinsicGasTooLowError,
  TipAboveFeeCapError,
  TransactionTypeNotSupportedError,
];

/**
 * Whether the Polygon node's answer to the broadcast proves the transaction was
 * thrown away: it failed validation, or the request was turned down with an HTTP
 * 4xx. Any other JSON-RPC error does not prove that. "already known" means it is
 * in the mempool, and an internal error or a relay's own timeout says nothing
 * either way, like a dropped connection or a 5xx.
 */
function nodeRefused(err: unknown): boolean {
  if (!(err instanceof BaseError)) return false;
  return (
    err.walk(
      (e) =>
        REJECTED_ON_VALIDATION.some((rejection) => e instanceof rejection) ||
        // viem files "already known" under this name too.
        (e instanceof NonceTooLowError && /nonce too low/i.test(e.details)) ||
        (e instanceof HttpRequestError && isClientErrorStatus(e.status)),
    ) !== null
  );
}

/** What to tell the caller once a withdrawal is counted without being confirmed. */
function countedAdvice(owner: string): string[] {
  return [
    `The signed transfer had already been submitted, so it is counted against any spend limits you have set, whether or not it went through.`,
    `Do not retry blindly: check GET ${BRIDGE_API_HOST}/status/${owner} and the wallet's pUSD balance first.`,
  ];
}

interface WithdrawInput {
  amount_usd?: number;
  to_address?: string;
  confirm?: boolean;
}

export async function withdrawFunds(
  input: WithdrawInput,
  deps?: PolymarketSpendDeps,
): Promise<ToolResult> {
  // A non-positive amount_usd would otherwise pass the balance check below
  // (amountRaw > balanceRaw is false for zero or negative amounts) and reach
  // the bridge/transfer call. Reject before any network call, same as
  // fund.ts's amount_usd guard.
  //
  // Number.isFinite, not just `<= 0`: nothing validates this field at runtime.
  // tool.ts hands us `params.amount_usd as number | undefined`, a compile-time
  // cast over `Record<string, unknown>`, so NaN and strings arrive intact and
  // both `NaN <= 0` and `"abc" <= 0` are false.
  if (
    input.amount_usd !== undefined &&
    !(Number.isFinite(input.amount_usd) && input.amount_usd > 0)
  ) {
    return {
      text: `amount_usd must be a positive dollar amount, got ${input.amount_usd}. Omit it to withdraw the full balance.`,
      isError: true,
    };
  }
  let owner: Hex;
  try {
    owner = getFundsAddress();
  } catch (err) {
    return { text: err instanceof Error ? err.message : String(err), isError: true };
  }
  const recipient = (input.to_address as Hex) || getPolymarketAccount().address;

  try {
    // Amount: explicit amount_usd, else the full pUSD balance.
    const balanceRaw = await rawPusdBalance(owner);
    const balanceUsd = Number(formatUnits(balanceRaw, PUSD_DECIMALS));
    if (balanceRaw === 0n) {
      return {
        text: `No pUSD to withdraw — the deposit wallet ${owner} holds $0. (Redeem/sell a position first.)`,
        isError: true,
      };
    }
    const amountRaw =
      input.amount_usd !== undefined ? usdToBaseUnits(input.amount_usd, PUSD_DECIMALS) : balanceRaw;
    if (amountRaw > balanceRaw) {
      return {
        text: `Requested $${input.amount_usd} exceeds the pUSD balance of $${balanceUsd.toFixed(2)}.`,
        isError: true,
      };
    }
    const amountUsd = Number(formatUnits(amountRaw, PUSD_DECIMALS));

    if (input.confirm !== true) {
      return {
        text: [
          `DRY RUN — nothing withdrawn.`,
          `Withdraw $${amountUsd.toFixed(2)} pUSD → native USDC on Base`,
          `  from deposit wallet: ${owner}`,
          `  to (agent wallet): ${recipient}`,
          ``,
          `pUSD is unwrapped to USDC (Uniswap v3 — minor slippage may apply); instant, no Polymarket fee.`,
          `Re-call with confirm:true to execute.`,
        ].join("\n"),
        structured: {
          dryRun: true,
          amountUsd,
          from: owner,
          to: recipient,
          toChainId: BASE_CHAIN_ID,
          toToken: BASE_USDC,
        },
      };
    }

    // 1. Ask the bridge for a one-time deposit address for this withdrawal.
    const headers: Record<string, string> = { "content-type": "application/json" };
    const builderCode = getBuilderCode();
    if (builderCode) headers["X-Builder-Code"] = builderCode;
    const wres = await axios.post(
      `${BRIDGE_API_HOST}/withdraw`,
      {
        address: owner,
        toChainId: String(BASE_CHAIN_ID),
        toTokenAddress: BASE_USDC,
        recipientAddr: recipient,
      },
      { headers, timeout: 20_000 },
    );
    const bridgeEvm = (wres.data as { address?: { evm?: string } })?.address?.evm as
      Hex | undefined;
    if (!bridgeEvm) {
      return {
        text: `Bridge did not return a withdrawal address (got: ${JSON.stringify(wres.data)}).`,
        isError: true,
      };
    }

    // 2. Transfer pUSD from the deposit wallet to the bridge address.
    // Spend policy sees the DESTINATION leg — recipient, Base, USDC — not the
    // signed Polygon transfer: the bridge address is one-time and cannot be
    // allowlisted, while to_address is agent-chosen and is what an operator's
    // payee list must govern. Amount is the exact pUSD sent (6 dp = micros).
    const data = encodeFunctionData({
      abi: ERC20_ABI,
      functionName: "transfer",
      args: [bridgeEvm, amountRaw],
    });
    const eoa = getSigType() !== 3;
    const submitted = await signUnderSpendPolicy(
      deps,
      {
        payTo: recipient,
        network: `eip155:${BASE_CHAIN_ID}`,
        asset: BASE_USDC,
        amount: amountRaw.toString(),
      },
      "polymarket withdraw",
      async (): Promise<SubmittedWalletBatch> => {
        if (!eoa) {
          return submitWalletBatch(
            [{ target: PUSD_COLLATERAL, value: "0", data }],
            owner,
            "Withdraw",
            "", // the advice for an unconfirmed withdrawal is given below
          );
        }
        const account = getPolymarketAccount();
        const wallet = createWalletClient({
          account,
          chain: polygon,
          transport: http(POLYGON_RPC_URLS[0]),
        });
        const hash = await submitSigned(
          () =>
            wallet.sendTransaction({ to: PUSD_COLLATERAL as Hex, data, chain: polygon, account }),
          nodeRefused,
          `Withdraw: the Polygon node did not confirm receiving the signed transfer, so it may still be mined.`,
        );
        return {
          wait: async () => {
            await getPublicClient().waitForTransactionReceipt({ hash });
            return { transactionHash: hash };
          },
        };
      },
    );
    // Handed over = spend, on both paths: the confirmation wait sits outside so
    // a slow or failed one cannot release the reservation for a transfer that
    // was already broadcast, or that the relayer already holds signed.
    let txHash: string | undefined;
    try {
      ({ transactionHash: txHash } = await submitted.wait());
    } catch (err) {
      return {
        text: [(await mapClobError(err)).trim(), ...countedAdvice(owner)].join("\n"),
        isError: true,
      };
    }

    return {
      text: [
        `✅ Withdrawal submitted: $${amountUsd.toFixed(2)} pUSD → USDC on Base`,
        `  to your agent wallet: ${recipient}`,
        ...(txHash ? [`  pUSD transfer tx: https://polygonscan.com/tx/${txHash}`] : []),
        `  The bridge unwraps + delivers USDC to Base (usually within a minute).`,
        `  Track: GET ${BRIDGE_API_HOST}/status/${owner}`,
      ].join("\n"),
      structured: {
        amountUsd,
        from: owner,
        to: recipient,
        toChainId: BASE_CHAIN_ID,
        toToken: BASE_USDC,
        bridgeAddress: bridgeEvm,
        transactionHash: txHash,
      },
    };
  } catch (err) {
    if (err instanceof SubmitOutcomeUnknownError) {
      return { text: [err.message, ...countedAdvice(owner)].join("\n"), isError: true };
    }
    return { text: await mapClobError(err), isError: true };
  }
}
