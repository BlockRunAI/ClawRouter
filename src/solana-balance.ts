/**
 * Solana USDC Balance Monitor
 *
 * Checks USDC balance on Solana mainnet with caching.
 * Absorbed from @blockrun/clawwallet's solana-adapter.ts (balance portion only).
 */

import { address as solAddress, createSolanaRpc } from "@solana/kit";

const SOLANA_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOLANA_DEFAULT_RPC = "https://api.mainnet-beta.solana.com";
const BALANCE_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 30_000;

export type SolanaBalanceInfo = {
  balance: bigint;
  balanceUSD: string;
  isLow: boolean;
  isEmpty: boolean;
  walletAddress: string;
};

/** Result from checkSufficient() */
export type SolanaSufficiencyResult = {
  sufficient: boolean;
  info: SolanaBalanceInfo;
  shortfall?: string;
  /** Set when a hold was taken: returns it. Safe to call more than once. */
  release?: () => void;
};

export class SolanaBalanceMonitor {
  private readonly rpc: ReturnType<typeof createSolanaRpc>;
  private readonly walletAddress: string;
  private cachedBalance: bigint | null = null;
  private cachedAt = 0;
  private inflightFetch: Promise<bigint> | null = null;
  private cacheEpoch = 0;
  /** Estimates of admitted requests that have not finished yet (see checkSufficient). */
  private heldMicros = 0n;

  constructor(walletAddress: string, rpcUrl?: string) {
    this.walletAddress = walletAddress;
    const url = rpcUrl || process["env"].CLAWROUTER_SOLANA_RPC_URL || SOLANA_DEFAULT_RPC;
    this.rpc = createSolanaRpc(url);
  }

  async checkBalance(): Promise<SolanaBalanceInfo> {
    const now = Date.now();
    if (
      this.cachedBalance !== null &&
      this.cachedBalance > 0n &&
      now - this.cachedAt < CACHE_TTL_MS
    ) {
      return this.buildInfo(this.cachedBalance);
    }
    // Zero balance is never cached: always re-fetch so a funded wallet is
    // detected on the next request without waiting for cache expiry.
    // Coalesce concurrent callers into one in-flight RPC read.
    let pending = this.inflightFetch;
    if (!pending) {
      const epoch = this.cacheEpoch;
      pending = this.fetchBalance()
        .then((balance) => {
          if (this.cacheEpoch === epoch) {
            if (balance > 0n) {
              this.cachedBalance = balance;
              this.cachedAt = Date.now();
            } else {
              this.cachedBalance = null;
              this.cachedAt = 0;
            }
          }
          return balance;
        })
        .finally(() => {
          if (this.inflightFetch === pending) {
            this.inflightFetch = null;
          }
        });
      this.inflightFetch = pending;
    }

    const balance = await pending;
    return this.buildInfo(balance);
  }

  deductEstimated(amountMicros: bigint): void {
    // Same rules as BalanceMonitor.deductEstimated: no older read may write
    // over the deduction, and a deduction the cache cannot cover forces a re-read.
    this.cacheEpoch++;
    this.inflightFetch = null;
    if (this.cachedBalance !== null && this.cachedBalance >= amountMicros) {
      this.cachedBalance -= amountMicros;
    } else {
      this.cachedBalance = null;
      this.cachedAt = 0;
    }
  }

  invalidate(): void {
    this.cacheEpoch++;
    this.cachedBalance = null;
    this.cachedAt = 0;
    this.inflightFetch = null;
  }

  async refresh(): Promise<SolanaBalanceInfo> {
    this.invalidate();
    return this.checkBalance();
  }

  /**
   * Check if balance is sufficient for an estimated cost, net of what running
   * requests hold. Same contract as BalanceMonitor.checkSufficient.
   */
  async checkSufficient(
    estimatedCostMicros: bigint,
    holdMicros?: bigint,
  ): Promise<SolanaSufficiencyResult> {
    const info = await this.checkBalance();
    const available = info.balance - this.heldMicros;
    if (available >= estimatedCostMicros) {
      return { sufficient: true, info, release: this.hold(holdMicros) };
    }
    const shortfall = estimatedCostMicros - available;
    return {
      sufficient: false,
      info,
      shortfall: this.formatUSDC(shortfall),
    };
  }

  private hold(amountMicros: bigint | undefined): (() => void) | undefined {
    if (amountMicros === undefined || amountMicros <= 0n) return undefined;
    this.heldMicros += amountMicros;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.heldMicros -= amountMicros;
    };
  }

  /**
   * Format USDC amount (in micros) as "$X.XX".
   */
  formatUSDC(amountMicros: bigint): string {
    const dollars = Number(amountMicros) / 1_000_000;
    return `$${dollars.toFixed(2)}`;
  }

  getWalletAddress(): string {
    return this.walletAddress;
  }

  /**
   * Check native SOL balance (in lamports). Useful for detecting users who
   * funded with SOL instead of USDC.
   */
  async checkSolBalance(): Promise<bigint> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), BALANCE_TIMEOUT_MS);
    try {
      const owner = solAddress(this.walletAddress);
      const response = await this.rpc.getBalance(owner).send({ abortSignal: controller.signal });
      return BigInt(response.value);
    } catch {
      return 0n;
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchBalance(): Promise<bigint> {
    const owner = solAddress(this.walletAddress);
    const mint = solAddress(SOLANA_USDC_MINT);

    // The public Solana RPC frequently returns empty token account lists even
    // for funded wallets. Retry up to 3 times on empty/error before accepting $0.
    // Rate-limited or flaky RPC calls should not silently zero out a funded wallet.
    const MAX_ATTEMPTS = 3;
    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        const result = await this.fetchBalanceOnce(owner, mint);
        if (result > 0n) return result;
        // Got 0 — might be RPC returning empty for a funded wallet.
        // Retry unless this is the last attempt.
        if (attempt < MAX_ATTEMPTS - 1) {
          await new Promise((r) => setTimeout(r, 1_500 * (attempt + 1)));
        }
      } catch (err) {
        lastError = err;
        if (attempt < MAX_ATTEMPTS - 1) {
          await new Promise((r) => setTimeout(r, 1_500 * (attempt + 1)));
        }
      }
    }
    // If all attempts threw, re-throw so callers can distinguish RPC failure from actual $0.
    if (lastError !== undefined) throw lastError;
    return 0n;
  }

  private async fetchBalanceOnce(
    owner: ReturnType<typeof solAddress>,
    mint: ReturnType<typeof solAddress>,
  ): Promise<bigint> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), BALANCE_TIMEOUT_MS);

    try {
      const response = await this.rpc
        .getTokenAccountsByOwner(owner, { mint }, { encoding: "jsonParsed" })
        .send({ abortSignal: controller.signal });

      if (response.value.length === 0) return 0n;

      let total = 0n;
      for (const account of response.value) {
        const parsed = account.account.data as {
          parsed: { info: { tokenAmount: { amount: string } } };
        };
        total += BigInt(parsed.parsed.info.tokenAmount.amount);
      }
      return total;
    } catch (err) {
      throw new Error(
        `Failed to fetch Solana USDC balance: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private buildInfo(balance: bigint): SolanaBalanceInfo {
    const dollars = Number(balance) / 1_000_000;
    return {
      balance,
      balanceUSD: `$${dollars.toFixed(2)}`,
      isLow: balance < 1_000_000n,
      isEmpty: balance < 100n,
      walletAddress: this.walletAddress,
    };
  }
}
