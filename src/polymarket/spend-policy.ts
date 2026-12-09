// src/polymarket/spend-policy.ts
//
// Every Polymarket path that signs something that moves the user's capital —
// fund (EIP-3009 on Base), buy/sell (CLOB order on Polygon), withdraw (pUSD →
// USDC on Base) — consults the SAME spend policy the proxy enforces on x402
// payments, BEFORE the signer runs. Until this existed the operator's
// allow/deny lists in ~/.openclaw/blockrun/spending.json governed LLM calls
// only; the agent could still route capital to any counterparty from here.
//
// Refusal is the proxy's SpendPolicyError, thrown before the signing function
// is ever called. Amount windows apply too, so signed notional is recorded
// against the shared ledger (fail-closed when an amount cannot be parsed and
// a cap is configured — see assertSpendPolicyAllows).
//
// DELIBERATELY NOT GATED: the one-time approval batch in setup.ts
// (`sendWalletBatch(buildApprovalCalls(...))`). It signs ERC-20 `approve` and
// ERC-1155 `setApprovalForAll`, which grant authority rather than move capital,
// and gating it would be actively harmful: the spenders are Polymarket's own
// exchange contracts, so an operator running a tight `allowedPayees` list that
// (correctly) names only their payout addresses would have setup refused. It is
// already bounded — targets come from `readApprovals()`, never from agent input,
// and the batch is `confirm`-gated behind an explicit preview.
import {
  assertSpendPolicyAllows,
  getSharedSpendControl,
  parseQuotedAmountUsd,
  SpendControl,
  type QuotedRequirements,
} from "../spend-control.js";
import { polymarketSignatureCount } from "./client.js";

export interface PolymarketSpendDeps {
  /** Default: the process-wide policy at ~/.openclaw/blockrun/spending.json. Inject in tests. */
  spendControl?: SpendControl;
}

/** One instance per process so session windows and reservations span tool calls, as in the proxy. */
function resolveSpendControl(deps?: PolymarketSpendDeps): SpendControl {
  return deps?.spendControl ?? getSharedSpendControl();
}

/**
 * USD → canonical micro-USDC string. Rounds UP so float slack can never clear
 * a cap; NaN/Infinity/negative produce a non-canonical string, which
 * assertSpendPolicyAllows refuses when any amount limit is configured.
 */
export function usdToMicros(usd: number): string {
  return String(Math.ceil(usd * 1_000_000));
}

/**
 * A signed request was sent and nothing says whether the other side took it: the
 * reply was lost, timed out, or was a server error. What was signed can still be
 * executed, so the spend stays counted and the caller must check before retrying.
 */
export class SubmitOutcomeUnknownError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SubmitOutcomeUnknownError";
  }
}

/**
 * Run an SDK call that signs with the Polymarket key and sends the result in one
 * step, and sort out its failures. A failure with nothing signed, or one `refused`
 * recognises as the other side's explicit refusal, is rethrown as it is. Any other
 * failure after signing becomes SubmitOutcomeUnknownError carrying `unknownMessage`.
 */
export async function submitSigned<T>(
  send: () => Promise<T>,
  refused: (err: unknown) => boolean,
  unknownMessage: string,
): Promise<T> {
  const signedBefore = polymarketSignatureCount();
  try {
    return await send();
  } catch (err) {
    if (polymarketSignatureCount() === signedBefore || refused(err)) throw err;
    throw new SubmitOutcomeUnknownError(unknownMessage, { cause: err });
  }
}

/**
 * An HTTP status that proves the request was turned down: a 4xx, except the two
 * that leave it open. 408 is a timeout, which a proxy can return after passing
 * the request on, and 409 can be the echo of a submit that was already taken.
 */
export function isRefusalStatus(status: unknown): boolean {
  return (
    typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 409
  );
}

/**
 * Run `sign` only if policy allows the counterparty and amount. Throws
 * SpendPolicyError before `sign` is called when refused; settles the
 * reservation once `sign` resolves (signed = spend, as in the x402 hook) and
 * releases it if `sign` throws so a failed submit does not consume budget.
 * The exception is SubmitOutcomeUnknownError, which settles: the signed request
 * may have been taken.
 */
export async function signUnderSpendPolicy<T>(
  deps: PolymarketSpendDeps | undefined,
  quote: QuotedRequirements,
  action: string,
  sign: () => Promise<T>,
): Promise<T> {
  const control = resolveSpendControl(deps);
  const reservation = assertSpendPolicyAllows(control, quote);
  // A hold lasts two minutes and `sign` can hang for longer on a dead connection.
  // An expired hold has nothing left to settle, so the amount is recorded directly.
  const count = () => {
    if (reservation === undefined || control.settleReservation(reservation, { action })) return;
    const usd = parseQuotedAmountUsd(quote);
    if (usd !== undefined) control.record(usd, { action });
  };
  try {
    const signed = await sign();
    count();
    return signed;
  } catch (err) {
    if (err instanceof SubmitOutcomeUnknownError) count();
    else if (reservation !== undefined) control.releaseReservation(reservation);
    throw err;
  }
}
