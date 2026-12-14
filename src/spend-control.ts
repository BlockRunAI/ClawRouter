/**
 * Spend Control - Time-windowed spending limits and counterparty policy
 *
 * Absorbed from @blockrun/clawwallet. Chain-agnostic (works for both EVM and Solana).
 *
 * Features:
 * - Per-request limits (e.g., max $0.10 per call)
 * - Hourly limits (e.g., max $3.00 per hour)
 * - Daily limits (e.g., max $20.00 per day)
 * - Session limits (e.g., max $5.00 per session)
 * - Rolling windows (last 1h, last 24h)
 * - Counterparty policy: payee allow/deny, network and asset allowlists
 * - Fail-closed enforcement before the signer, via the x402 pre-sign hook
 * - Persistent storage (~/.openclaw/blockrun/spending.json)
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { threadId } from "node:worker_threads";
import type { x402Client } from "@x402/fetch";
import { readTextFileSync } from "./fs-read.js";
import { CAIP2_ARC } from "./payment-chain.js";

const WALLET_DIR = path.join(homedir(), ".openclaw", "blockrun");

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const LOCK_WAIT_MS = 10;
const LOCK_GIVE_UP_WAITS = 300;

/** Lock tokens this thread holds right now. A lock naming this thread but none of these was left behind. */
const heldLockTokens = new Set<string>();

type LockOwner = { pid: number; thread: number; token: string };

/** Lock file contents: who holds it, so a waiter can tell a crashed owner from a slow one. */
function lockOwnerLine(token: string): string {
  return `${process.pid}:${threadId}:${token}`;
}

function parseLockOwner(raw: string | undefined): LockOwner | undefined {
  const m = raw === undefined ? null : /^(\d+):(\d+):([0-9a-f-]+)$/.exec(raw);
  return m ? { pid: Number(m[1]), thread: Number(m[2]), token: m[3] } : undefined;
}

/**
 * True only on positive evidence that the lock's owner is gone: its process
 * no longer exists, or it names this very thread and no update here holds it
 * (updates are synchronous, so this thread cannot be inside one). Anything
 * else, including a process we may not signal, counts as alive.
 */
function lockOwnerGone(owner: LockOwner): boolean {
  if (owner.pid === process.pid) {
    return owner.thread === threadId && !heldLockTokens.has(owner.token);
  }
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (err) {
    return (err as { code?: string })?.code === "ESRCH";
  }
}

export type SpendWindow = "perRequest" | "hourly" | "daily" | "session";

/**
 * Counterparty/network/asset allow-or-deny lists. Default-off: a list only
 * takes effect once configured via setPolicy(). `allowedPayees`/`blockedPayees`
 * are both supported (block always wins if both are set); network and asset
 * are allowlist-only, matching what a caller can realistically enumerate.
 */
export type PolicyList = "allowedPayees" | "blockedPayees" | "allowedNetworks" | "allowedAssets";

/** Base mainnet, as carried on x402 `selectedRequirements.network`. */
export const CAIP2_BASE = "eip155:8453";
/**
 * Solana mainnet, as carried on x402 `selectedRequirements.network`: the
 * 32-character genesis prefix, which is what @x402/svm and all three BlockRun
 * gateways send. This constant used to be the full genesis hash, which no live
 * quote carries — so allowlisting Solana refused every Solana payment, and the
 * id that would have matched was rejected by `/policy`.
 */
export const CAIP2_SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
/** The full-genesis spelling of the same network, still accepted on input. */
export const CAIP2_SOLANA_MAINNET_FULL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

/** One spelling per network: maps the full Solana genesis id to the short one. */
export function normalizeNetwork(value: string): string {
  return value === CAIP2_SOLANA_MAINNET_FULL ? CAIP2_SOLANA_MAINNET : value;
}
/** Circle's Arc mainnet, as carried on x402 `selectedRequirements.network`. */
export { CAIP2_ARC };

/**
 * Every network the proxy can pay on, as carried on x402
 * `selectedRequirements.network`. Single source of truth for surfaces that
 * validate `allowedNetworks` entries: an entry outside this set can never
 * match a quote and would only block payments.
 */
export const PAYABLE_NETWORKS: readonly string[] = [CAIP2_BASE, CAIP2_SOLANA_MAINNET, CAIP2_ARC];

export const POLICY_LISTS: readonly PolicyList[] = [
  "allowedPayees",
  "blockedPayees",
  "allowedNetworks",
  "allowedAssets",
];
/**
 * Lists whose entries are addresses. EVM addresses are case-insensitive hex,
 * so a checksummed entry must match a lowercase one and vice versa. `asset` is
 * a token contract address and belongs here too: on Base, USDC is quoted as
 * `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, and an operator who configures
 * the lowercase form would otherwise have every legitimate payment refused.
 * `allowedNetworks` is deliberately absent — CAIP-2 ids are case-sensitive.
 */
const ADDRESS_LISTS = ["allowedPayees", "blockedPayees", "allowedAssets"] as const;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** Lowercase a 20-byte EVM address; leave Solana base58 and other strings alone. */
export function normalizePayee(value: string): string {
  return EVM_ADDRESS.test(value) ? value.toLowerCase() : value;
}

function isAddressList(list: PolicyList): boolean {
  return (ADDRESS_LISTS as readonly string[]).includes(list);
}

/** Normalize a policy list's entries for storage and comparison. */
function normalizePolicyValues(list: PolicyList, values: readonly string[]): string[] {
  if (list === "allowedNetworks") return values.map(normalizeNetwork);
  return isAddressList(list) ? values.map(normalizePayee) : [...values];
}

/** Policy entries must be a non-empty array of non-empty strings. */
function isValidPolicyValues(values: unknown): values is string[] {
  return Array.isArray(values) && values.every((v) => typeof v === "string" && v.length > 0);
}

function isPolicyList(value: string): value is PolicyList {
  return (POLICY_LISTS as readonly string[]).includes(value);
}

/**
 * A policy list on disk is present but unusable. Thrown rather than swallowed:
 * silently dropping a corrupted allow/deny list would widen what the agent may
 * pay, which is the one direction this file must never fail in. Callers
 * classify on `instanceof`, not on the message text.
 */
/**
 * spending.json exists but could not be read or parsed. Distinct from "no file
 * yet" (load() returns null) so a reload can tell a failed read from an empty
 * store and refuse to widen what the agent may pay.
 */
export class UnreadableSpendPolicyError extends Error {
  constructor(cause: unknown) {
    super(`[ClawRouter] Failed to load spending data: ${cause}`);
    this.name = "UnreadableSpendPolicyError";
  }
}

export class MalformedSpendPolicyError extends Error {
  constructor(key: string) {
    super(
      `[ClawRouter] refusing to load spending.json: ${key} is malformed; a corrupted policy file must not widen what the agent may pay`,
    );
    this.name = "MalformedSpendPolicyError";
  }
}

export interface SpendLimits {
  perRequest?: number;
  hourly?: number;
  daily?: number;
  session?: number;
  allowedPayees?: string[];
  blockedPayees?: string[];
  /**
   * CAIP-2 identifiers matching x402 `selectedRequirements.network`
   * (e.g. `eip155:8453`, `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`).
   * Nicknames such as `base` or `solana` do not match and fail closed.
   */
  allowedNetworks?: string[];
  allowedAssets?: string[];
}

/** Defensive copy: the four policy fields are arrays, so a shallow `{...limits}` still shares them by reference. */
function cloneLimits(limits: SpendLimits): SpendLimits {
  const clone: SpendLimits = { ...limits };
  for (const key of POLICY_LISTS) {
    const val = limits[key];
    if (val !== undefined) {
      clone[key] = [...val];
    }
  }
  return clone;
}

/**
 * Counterparty details for a pending payment, passed to check() alongside
 * the estimated cost. EVM `payTo` values matching `0x` + 40 hex are compared
 * case-insensitively; anything else (including Solana base58) is exact-match.
 */
/** Options for `SpendControl.check` / `checkAmount`. */
export type AmountCheckOptions = {
  /**
   * `false` skips the hourly / daily / session windows; the policy file, the
   * counterparty lists and the per-request cap still apply. Only for a payment
   * whose amount the windows have already counted (see `JobPollScope`).
   */
  windows?: boolean;
};

export interface CounterpartyInfo {
  payTo?: string;
  network?: string;
  asset?: string;
}

export interface SpendRecord {
  timestamp: number;
  amount: number;
  model?: string;
  action?: string;
  /**
   * Unique per record, so ledgers written by separate processes sharing one
   * spending.json can be merged without double-counting. Absent on records
   * written before it existed; those merge on their content.
   */
  id?: string;
}

/**
 * Union of two ledgers, each record once, oldest first.
 *
 * Records with an id merge on it. Records without one (written before ids
 * existed) merge on their content, but two identical ones in the same ledger
 * are two payments, not one: each content key is kept as many times as the
 * ledger holding the most copies of it has it.
 */
export function mergeSpendHistory(a: SpendRecord[], b: SpendRecord[]): SpendRecord[] {
  const merged: SpendRecord[] = [];
  const ids = new Set<string>();
  const legacyKept = new Map<string, number>();
  for (const ledger of [a, b]) {
    const legacySeen = new Map<string, number>();
    for (const r of ledger) {
      if (r.id !== undefined) {
        if (!ids.has(r.id)) {
          ids.add(r.id);
          merged.push(r);
        }
        continue;
      }
      const key = `${r.timestamp}|${r.amount}|${r.model ?? ""}|${r.action ?? ""}`;
      const nth = (legacySeen.get(key) ?? 0) + 1;
      legacySeen.set(key, nth);
      if (nth > (legacyKept.get(key) ?? 0)) {
        legacyKept.set(key, nth);
        merged.push(r);
      }
    }
  }
  return merged.sort((x, y) => x.timestamp - y.timestamp);
}

export interface SpendingStatus {
  limits: SpendLimits;
  spending: {
    hourly: number;
    daily: number;
    session: number;
  };
  remaining: {
    hourly: number | null;
    daily: number | null;
    session: number | null;
  };
  calls: number;
}

export interface CheckResult {
  allowed: boolean;
  blockedBy?: SpendWindow;
  blockedByPolicy?: PolicyList;
  remaining?: number;
  reason?: string;
  resetIn?: number;
}

export interface SpendControlStorage {
  load(): { limits: SpendLimits; history: SpendRecord[] } | null;
  save(data: { limits: SpendLimits; history: SpendRecord[] }): void;
  /**
   * Optional: persist history without touching stored limits. Implement it to
   * keep recorded spend from overwriting an operator's policy edits. Falls
   * back to save() when absent.
   */
  saveHistory?(history: SpendRecord[]): void;
  /**
   * Optional: persist limits without touching stored history — the mirror of
   * saveHistory(). A policy edit from a second process (the CLI) must not
   * write its own stale history snapshot back over spend the proxy recorded
   * since, which would reopen a rolling window. Falls back to save() when
   * absent.
   */
  saveLimits?(limits: SpendLimits, expect?: SpendLimits): void;
}

/** Stored limits as one comparable string: key order does not matter, list order does (setPolicy normalizes it). */
export function canonicalLimits(limits: SpendLimits): string {
  return JSON.stringify(
    Object.fromEntries(Object.entries(limits).sort(([a], [b]) => (a < b ? -1 : 1))),
  );
}

/**
 * Thrown by a compare-and-swap limits write when the stored limits no longer
 * match what the writer last read: another writer landed in between, and
 * replacing the whole object would silently drop their change. Nothing is
 * written; the caller re-reads and decides.
 */
export class SpendPolicyConflictError extends Error {
  constructor() {
    super("spending.json limits changed underneath this write; nothing was written");
    this.name = "SpendPolicyConflictError";
  }
}

/**
 * Thrown by a limits write that could not take the spending.json lock in
 * time: another process holds it. Nothing was written; the caller retries.
 */
export class SpendFileBusyError extends Error {
  constructor() {
    super("spending.json is locked by another process; nothing was written");
    this.name = "SpendFileBusyError";
  }
}

export class FileSpendControlStorage implements SpendControlStorage {
  private readonly spendingFile: string;

  constructor(spendingFile?: string) {
    this.spendingFile = spendingFile ?? path.join(WALLET_DIR, "spending.json");
  }

  load(): { limits: SpendLimits; history: SpendRecord[] } | null {
    let raw: string;
    try {
      raw = readTextFileSync(this.spendingFile);
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return null;
      }
      throw new UnreadableSpendPolicyError(err);
    }

    try {
      const data = JSON.parse(raw);
      const rawLimits = data.limits ?? {};
      const rawHistory = data.history ?? [];

      const limits: SpendLimits = {};
      for (const key of ["perRequest", "hourly", "daily", "session"] as const) {
        const val = rawLimits[key];
        if (typeof val === "number" && val > 0 && Number.isFinite(val)) {
          limits[key] = val;
        }
      }
      for (const key of POLICY_LISTS) {
        if (!Object.prototype.hasOwnProperty.call(rawLimits, key)) continue;
        const val = rawLimits[key];
        if (!isValidPolicyValues(val)) {
          throw new MalformedSpendPolicyError(key);
        }
        // An empty array is how an operator clears a list by hand. Treat it
        // as "not configured" rather than corruption — refusing to start
        // over an empty array would brick the proxy on a legal edit.
        if (val.length === 0) continue;
        limits[key] = normalizePolicyValues(key, val);
      }

      const history: SpendRecord[] = [];
      if (Array.isArray(rawHistory)) {
        for (const r of rawHistory) {
          if (
            typeof r?.timestamp === "number" &&
            typeof r?.amount === "number" &&
            Number.isFinite(r.timestamp) &&
            Number.isFinite(r.amount) &&
            r.amount >= 0
          ) {
            history.push({
              timestamp: r.timestamp,
              amount: r.amount,
              model: typeof r.model === "string" ? r.model : undefined,
              action: typeof r.action === "string" ? r.action : undefined,
              ...(typeof r.id === "string" && r.id !== "" ? { id: r.id } : {}),
            });
          }
        }
      }

      return { limits, history };
    } catch (err) {
      if (err instanceof MalformedSpendPolicyError) {
        throw err;
      }
      // A torn or unparseable file loses history, which is safe. It must not
      // also silently drop configured policy lists. Callers decide: the
      // constructor starts fresh and says so loudly, a reload keeps enforcing
      // what it already has.
      throw new UnreadableSpendPolicyError(err);
    }
  }

  save(data: { limits: SpendLimits; history: SpendRecord[] }): void {
    try {
      if (!fs.existsSync(WALLET_DIR)) {
        fs.mkdirSync(WALLET_DIR, { recursive: true, mode: 0o700 });
      }
      // Write-then-rename: a crash mid-write must not leave truncated JSON.
      // Torn JSON parses as a failure, which drops configured policy lists on
      // the next start — fail-open on exactly the file that must not do that.
      const tmp = `${this.spendingFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.spendingFile);
    } catch (err) {
      console.error(`[ClawRouter] Failed to save spending data: ${err}`);
    }
  }

  /**
   * Persist history while leaving the stored limits exactly as they are on
   * disk. Recording spend must not rewrite policy: the proxy reads limits once
   * at startup, so writing its in-memory copy back on every payment would
   * erase an operator's hand-edit to spending.json seconds after they made it.
   */
  saveHistory(history: SpendRecord[]): void {
    this.withLock(true, () => {
      let storedLimits: SpendLimits = {};
      let storedHistory: SpendRecord[] = [];
      try {
        const current = this.load();
        if (current) {
          storedLimits = current.limits;
          const cutoff = Date.now() - DAY_MS;
          storedHistory = current.history.filter((r) => r.timestamp >= cutoff);
        }
      } catch {
        // A malformed policy list on disk: leave the file alone rather than
        // overwrite it with a version that drops what we could not parse.
        return;
      }
      this.save({ limits: storedLimits, history: mergeSpendHistory(storedHistory, history) });
    });
  }

  /**
   * Persist limits while leaving the stored history exactly as it is on disk.
   * With `expect`, refuse when the stored limits are no longer the ones the
   * writer read — a stale instance must not replace another writer's edit.
   * The re-read happens immediately before the atomic rename, so the race
   * window is the write itself, not the whole command.
   */
  saveLimits(limits: SpendLimits, expect?: SpendLimits): void {
    const ran = this.withLock(false, () => {
      let current: { limits: SpendLimits; history: SpendRecord[] } | null;
      try {
        current = this.load();
      } catch {
        return; // malformed policy on disk: leave the file alone, as saveHistory does
      }
      if (
        expect !== undefined &&
        canonicalLimits(current?.limits ?? {}) !== canonicalLimits(expect)
      ) {
        throw new SpendPolicyConflictError();
      }
      this.save({ limits, history: current?.history ?? [] });
    });
    // History is merged in again on the next save, a policy edit is not: say so.
    if (!ran) throw new SpendFileBusyError();
  }

  /**
   * Create `file` holding `line`, only if it does not exist yet. The contents
   * are written first and hard-linked into place, so a reader never sees the
   * lock without its owner. Returns "exists" when someone else holds it.
   */
  private static createExclusive(file: string, line: string): "created" | "exists" | "failed" {
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, line, { flag: "wx", mode: 0o600 });
      fs.linkSync(tmp, file);
      return "created";
    } catch (err) {
      return (err as { code?: string })?.code === "EEXIST" ? "exists" : "failed";
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // Never created.
      }
    }
  }

  private static readOwnerLine(file: string): string | undefined {
    try {
      return readTextFileSync(file);
    } catch {
      return undefined;
    }
  }

  /**
   * Remove the lock whose contents were `stale`, and nothing else. Reclaimers
   * of one stale lock take turns through a guard file named after it, and the
   * winner re-reads the lock inside it, so one waiter can never delete the
   * lock another waiter just took over. A guard is never removed while the
   * lock it guards may still be there: if its owner died inside it, the next
   * turn goes through a guard named after that owner instead. Returns true
   * only once the stale lock is known to be gone, false when another
   * reclaimer has the turn or removal could not be confirmed.
   */
  private static reclaimLock(lockFile: string, stale: string, key: string): boolean {
    const guard = `${lockFile}.reclaim-${key}`;
    const token = randomUUID();
    const line = lockOwnerLine(token);
    const created = FileSpendControlStorage.createExclusive(guard, line);
    if (created !== "created") {
      const held = FileSpendControlStorage.readOwnerLine(guard);
      const owner = parseLockOwner(held);
      if (created !== "exists" || !owner || !lockOwnerGone(owner)) return false;
      if (!FileSpendControlStorage.reclaimLock(lockFile, stale, owner.token)) return false;
      // The stale lock is gone now and never comes back, so its guard can go too.
      try {
        if (FileSpendControlStorage.readOwnerLine(guard) === held) fs.unlinkSync(guard);
      } catch {
        // Already gone.
      }
      return true;
    }
    heldLockTokens.add(token);
    let gone = false;
    try {
      // Anything else at the path is a newer lock: the stale one is gone either way.
      if (readTextFileSync(lockFile) === stale) fs.unlinkSync(lockFile);
      gone = true;
    } catch (err) {
      // Only "no such file" proves it is gone. After any other failure it may
      // still be there, so the caller must keep its guards and wait.
      gone = (err as { code?: string })?.code === "ENOENT";
    } finally {
      heldLockTokens.delete(token);
      try {
        fs.unlinkSync(guard);
      } catch {
        // Left behind: this thread, or any process once this one exits, takes the next turn.
      }
    }
    return gone;
  }

  /**
   * Run `update` under the lock. Returns false when `update` never ran: the
   * lock stayed held, or it could not be created and `unlockedOk` is false.
   */
  private withLock(unlockedOk: boolean, update: () => void): boolean {
    const lockFile = `${this.spendingFile}.lock`;
    const token = randomUUID();
    const line = lockOwnerLine(token);

    let lastHolder: string | undefined;
    let waits = 0;
    for (;;) {
      const created = FileSpendControlStorage.createExclusive(lockFile, line);
      if (created === "created") break;
      // No lock can be created here. Spend is still recorded, since dropping
      // it would reopen a window, but a policy edit is refused rather than
      // reported as written without the lock.
      if (created === "failed") {
        if (unlockedOk) break;
        return false;
      }
      const current = FileSpendControlStorage.readOwnerLine(lockFile);
      const owner = parseLockOwner(current);
      if (
        current !== undefined &&
        owner &&
        lockOwnerGone(owner) &&
        FileSpendControlStorage.reclaimLock(lockFile, current, owner.token)
      ) {
        continue;
      }
      if (current !== lastHolder) {
        lastHolder = current;
        waits = 0;
      } else if (waits >= LOCK_GIVE_UP_WAITS) {
        // The holder is alive, or we cannot tell. Taking the lock from it
        // could let its older snapshot overwrite ours, so skip this write.
        // Recorded history is merged in again on the next save.
        console.error(
          `[ClawRouter] ${lockFile} is held by another process; spending data not saved this time`,
        );
        return false;
      }
      waits += 1;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_WAIT_MS);
    }

    heldLockTokens.add(token);
    try {
      update();
      return true;
    } finally {
      heldLockTokens.delete(token);
      // Only a dead owner's lock is ever reclaimed, and we are alive, so the
      // lock at this path is still ours unless it could not be created.
      try {
        if (FileSpendControlStorage.readOwnerLine(lockFile) === line) fs.unlinkSync(lockFile);
      } catch {
        // Left behind: this thread or a later process clears it.
      }
    }
  }
}

export class InMemorySpendControlStorage implements SpendControlStorage {
  private data: { limits: SpendLimits; history: SpendRecord[] } | null = null;

  load(): { limits: SpendLimits; history: SpendRecord[] } | null {
    return this.data
      ? {
          limits: cloneLimits(this.data.limits),
          history: this.data.history.map((r) => ({ ...r })),
        }
      : null;
  }

  save(data: { limits: SpendLimits; history: SpendRecord[] }): void {
    this.data = {
      limits: cloneLimits(data.limits),
      history: data.history.map((r) => ({ ...r })),
    };
  }

  saveLimits(limits: SpendLimits, expect?: SpendLimits): void {
    if (
      expect !== undefined &&
      canonicalLimits(this.data?.limits ?? {}) !== canonicalLimits(expect)
    ) {
      throw new SpendPolicyConflictError();
    }
    this.data = {
      limits: cloneLimits(limits),
      history: this.data?.history.map((r) => ({ ...r })) ?? [],
    };
  }
}

export interface SpendControlOptions {
  storage?: SpendControlStorage;
  now?: () => number;
}

/**
 * How long an unsettled pre-sign reservation holds budget. Longer than any
 * payment round trip, short enough that a process killed mid-payment does not
 * leave the window shut for the rest of the hour.
 */
const RESERVATION_TTL_MS = 2 * 60 * 1000;

export class SpendControl {
  private limits: SpendLimits = {};
  private history: SpendRecord[] = [];
  private sessionSpent: number = 0;
  private sessionCalls: number = 0;
  private pending = new Map<string, { amount: number; expiresAt: number }>();
  private reservationSeq = 0;
  /** Limits we loaded and have not changed; history-only saves must not clobber operator edits. */
  private limitsDirty = false;
  /** The limits this instance last read from or wrote to storage — the compare-and-swap baseline. */
  private diskLimits: SpendLimits = {};
  /** Set when spending.json held an unusable policy list: refuse every payment. */
  private policyFileBroken?: string;
  /** Whether persisted history loaded successfully; when false, recovery from an initial failure restores history. */
  private initialHistoryLoaded = false;
  private readonly storage: SpendControlStorage;
  private readonly now: () => number;

  constructor(options?: SpendControlOptions) {
    this.storage = options?.storage ?? new FileSpendControlStorage();
    this.now = options?.now ?? (() => Date.now());
    this.load();
  }

  setLimit(window: SpendWindow, amount: number): void {
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error("Limit must be a finite positive number");
    }
    this.limits[window] = amount;
    this.limitsDirty = true;
    this.save();
  }

  clearLimit(window: SpendWindow): void {
    delete this.limits[window];
    this.limitsDirty = true;
    this.save();
  }

  setPolicy(list: PolicyList, values: string[]): void {
    if (!isPolicyList(list)) {
      throw new Error(`Unknown policy list: ${String(list)}`);
    }
    if (!isValidPolicyValues(values) || values.length === 0) {
      throw new Error("Policy list must be a non-empty array of non-empty strings");
    }
    this.limits[list] = normalizePolicyValues(list, values);
    this.limitsDirty = true;
    this.save();
  }

  clearPolicy(list: PolicyList): void {
    if (!isPolicyList(list)) {
      throw new Error(`Unknown policy list: ${String(list)}`);
    }
    delete this.limits[list];
    this.limitsDirty = true;
    this.save();
  }

  getLimits(): SpendLimits {
    return cloneLimits(this.limits);
  }

  /**
   * Why spending.json could not be loaded, or undefined when it is usable.
   * While set, every setter mutates memory only: save() refuses to rewrite a
   * file it could not fully parse, so callers must check this before
   * reporting a change as applied.
   */
  getPolicyFileError(): string | undefined {
    return this.policyFileBroken;
  }

  /**
   * Re-read limits from storage, keeping this instance's history and open
   * reservations. Used on an in-process proxy restart so a hand-edit to
   * spending.json made while the process was running still applies, without
   * resetting the rolling windows. Fails closed exactly like the constructor:
   * a malformed file refuses every payment until repaired, and a repaired
   * file clears that refusal.
   */
  reloadLimits(): void {
    let data: { limits: SpendLimits; history: SpendRecord[] } | null;
    try {
      data = this.storage.load();
    } catch (err) {
      if (err instanceof UnreadableSpendPolicyError) {
        // Dropping the live limits here would widen what the agent may pay
        // because a read failed. Keep enforcing what is already loaded and
        // leave any refusal state alone.
        console.error(`${err.message}: keeping the limits already in effect`);
        return;
      }
      if (!(err instanceof MalformedSpendPolicyError)) throw err;
      this.policyFileBroken = err.message;
      console.error(`[ClawRouter] ${err.message}`);
      return;
    }
    if (!this.initialHistoryLoaded) {
      if (data) {
        this.history = data.history;
        this.cleanup();
      }
      this.initialHistoryLoaded = true;
    }
    this.policyFileBroken = undefined;
    this.limits = data ? cloneLimits(data.limits) : {};
    this.diskLimits = cloneLimits(this.limits); // the CAS baseline follows what was just read
    this.limitsDirty = false;
  }

  check(
    estimatedCost: number,
    counterparty?: CounterpartyInfo,
    options?: AmountCheckOptions,
  ): CheckResult {
    if (this.policyFileBroken !== undefined) {
      return {
        allowed: false,
        reason: `Spend policy is unreadable, refusing all payments: ${this.policyFileBroken}`,
      };
    }
    const payeePolicySet =
      (this.limits.blockedPayees && this.limits.blockedPayees.length > 0) ||
      (this.limits.allowedPayees && this.limits.allowedPayees.length > 0);
    if (payeePolicySet) {
      if (counterparty?.payTo === undefined) {
        return {
          allowed: false,
          blockedByPolicy: this.limits.blockedPayees?.length ? "blockedPayees" : "allowedPayees",
          reason: "Payee policy is configured but no payTo was provided to check()",
        };
      }
      const payTo = normalizePayee(counterparty.payTo);
      if (this.limits.blockedPayees?.includes(payTo)) {
        return {
          allowed: false,
          blockedByPolicy: "blockedPayees",
          reason: `Payee is blocked by policy: ${counterparty.payTo}`,
        };
      }
      if (
        this.limits.allowedPayees &&
        this.limits.allowedPayees.length > 0 &&
        !this.limits.allowedPayees.includes(payTo)
      ) {
        return {
          allowed: false,
          blockedByPolicy: "allowedPayees",
          reason: `Payee is not in the configured allowlist: ${counterparty.payTo}`,
        };
      }
    }

    if (this.limits.allowedNetworks && this.limits.allowedNetworks.length > 0) {
      if (counterparty?.network === undefined) {
        return {
          allowed: false,
          blockedByPolicy: "allowedNetworks",
          reason: "Network policy is configured but no network was provided to check()",
        };
      }
      // Both sides: a custom SpendControlStorage may hand back stored entries
      // in the full Solana spelling without going through load()'s normalization.
      const quoted = normalizeNetwork(counterparty.network);
      if (!this.limits.allowedNetworks.some((n) => normalizeNetwork(n) === quoted)) {
        return {
          allowed: false,
          blockedByPolicy: "allowedNetworks",
          reason: `Network is not in the configured allowlist: ${counterparty.network}`,
        };
      }
    }

    if (this.limits.allowedAssets && this.limits.allowedAssets.length > 0) {
      if (counterparty?.asset === undefined) {
        return {
          allowed: false,
          blockedByPolicy: "allowedAssets",
          reason: "Asset policy is configured but no asset was provided to check()",
        };
      }
      if (!this.limits.allowedAssets.includes(normalizePayee(counterparty.asset))) {
        return {
          allowed: false,
          blockedByPolicy: "allowedAssets",
          reason: `Asset is not in the configured allowlist: ${counterparty.asset}`,
        };
      }
    }

    return this.checkAmount(estimatedCost, options);
  }

  /**
   * The amount windows alone, with no counterparty to inspect.
   *
   * `perRequest` / `hourly` / `daily` / `session` are denominated in USD and
   * say nothing about how the money moves, so they are the part of the policy
   * that means the same thing on the API-key rail as on the wallet rail — a
   * daily cap is as sensible against account credit as against USDC, and both
   * are read from the same `spending.json` (#329). The counterparty lists are
   * the part that does NOT translate: `blockedPayees`, `allowedPayees`,
   * `blockedNetworks` and `allowedAssets` presuppose a payee, a network and an
   * asset, and on the key rail there is one counterparty and no on-chain asset.
   * They are vacuous there rather than missing, which is why `check()` layers
   * them on top of this instead of the other way round.
   */
  checkAmount(estimatedCost: number, options?: AmountCheckOptions): CheckResult {
    // Repeated from `check()` so this stays fail-closed when called directly:
    // a policy we could not read is not a policy that allows everything.
    if (this.policyFileBroken !== undefined) {
      return {
        allowed: false,
        reason: `Spend policy is unreadable, refusing all payments: ${this.policyFileBroken}`,
      };
    }

    const now = this.now();

    if (this.limits.hourly !== undefined || this.limits.daily !== undefined) {
      this.syncHistory();
    }

    if (this.limits.perRequest !== undefined) {
      if (estimatedCost > this.limits.perRequest) {
        return {
          allowed: false,
          blockedBy: "perRequest",
          remaining: this.limits.perRequest,
          reason: `Per-request limit exceeded: $${estimatedCost.toFixed(4)} > $${this.limits.perRequest.toFixed(2)} max`,
        };
      }
    }

    // A payment the windows already counted (an async job's status poll, see
    // registerSpendPolicyHook) is held to the policy file and the per-request
    // cap, never to the windows a second time.
    if (options?.windows === false) return { allowed: true };

    if (this.limits.hourly !== undefined) {
      const hourlySpent = this.getSpendingInWindow(now - HOUR_MS, now, now);
      const remaining = this.limits.hourly - hourlySpent;
      if (estimatedCost > remaining) {
        const oldestInWindow = this.history.find((r) => r.timestamp >= now - HOUR_MS);
        const resetIn = oldestInWindow
          ? Math.ceil((oldestInWindow.timestamp + HOUR_MS - now) / 1000)
          : 0;
        return {
          allowed: false,
          blockedBy: "hourly",
          remaining,
          reason: `Hourly limit exceeded: $${(hourlySpent + estimatedCost).toFixed(2)} > $${this.limits.hourly.toFixed(2)} max`,
          resetIn,
        };
      }
    }

    if (this.limits.daily !== undefined) {
      const dailySpent = this.getSpendingInWindow(now - DAY_MS, now, now);
      const remaining = this.limits.daily - dailySpent;
      if (estimatedCost > remaining) {
        const oldestInWindow = this.history.find((r) => r.timestamp >= now - DAY_MS);
        const resetIn = oldestInWindow
          ? Math.ceil((oldestInWindow.timestamp + DAY_MS - now) / 1000)
          : 0;
        return {
          allowed: false,
          blockedBy: "daily",
          remaining,
          reason: `Daily limit exceeded: $${(dailySpent + estimatedCost).toFixed(2)} > $${this.limits.daily.toFixed(2)} max`,
          resetIn,
        };
      }
    }

    if (this.limits.session !== undefined) {
      const sessionSpent = this.sessionSpent + this.pendingTotal();
      const remaining = this.limits.session - sessionSpent;
      if (estimatedCost > remaining) {
        return {
          allowed: false,
          blockedBy: "session",
          remaining,
          reason: `Session limit exceeded: $${(sessionSpent + estimatedCost).toFixed(2)} > $${this.limits.session.toFixed(2)} max`,
        };
      }
    }

    return { allowed: true };
  }

  record(amount: number, metadata?: { model?: string; action?: string }): void {
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error("Record amount must be a non-negative finite number");
    }
    const record: SpendRecord = {
      timestamp: this.now(),
      amount,
      model: metadata?.model,
      action: metadata?.action,
      id: randomUUID(),
    };

    this.history.push(record);
    this.sessionSpent += amount;
    this.sessionCalls += 1;

    this.cleanup();
    this.save();
  }

  /** True when any window that this module can compare an amount against is set. */
  hasAmountLimits(): boolean {
    return (
      this.limits.perRequest !== undefined ||
      this.limits.hourly !== undefined ||
      this.limits.daily !== undefined ||
      this.limits.session !== undefined
    );
  }

  /** True when a window spans more than one request, so reservations matter. */
  hasAggregateLimits(): boolean {
    return (
      this.limits.hourly !== undefined ||
      this.limits.daily !== undefined ||
      this.limits.session !== undefined
    );
  }

  /**
   * Hold `amount` against the aggregate windows before a payment is signed.
   *
   * Reservations live in memory only and are never persisted: an unsettled
   * reservation is not spend, and writing it to disk is what made a failed
   * signer permanently consume budget. They expire on their own so a caller
   * that never settles or releases (process killed mid-payment, a transport
   * that hangs past the payment timeout) cannot wedge the window shut.
   */
  reserve(amount: number): string {
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error("Reservation amount must be a non-negative finite number");
    }
    const id = `${this.now()}-${(this.reservationSeq += 1)}`;
    this.pending.set(id, { amount, expiresAt: this.now() + RESERVATION_TTL_MS });
    return id;
  }

  /** Convert a reservation into recorded spend (the payment was signed). */
  /**
   * Turn a reservation into recorded spend. Returns false when there was
   * nothing left to settle (already released, settled, or expired), so the
   * windows did NOT count this payment.
   */
  settleReservation(id: string, metadata?: { model?: string; action?: string }): boolean {
    const held = this.pending.get(id);
    if (!held) return false; // already released, settled, or expired
    this.pending.delete(id);
    this.record(held.amount, metadata);
    return true;
  }

  /** Drop a reservation without recording spend (the payment was never signed). */
  releaseReservation(id: string): void {
    this.pending.delete(id);
  }

  /** Total currently held but not yet settled. */
  private pendingTotal(): number {
    this.expireReservations();
    let total = 0;
    for (const held of this.pending.values()) {
      total += held.amount;
    }
    return total;
  }

  private expireReservations(): void {
    const now = this.now();
    for (const [id, held] of this.pending) {
      if (held.expiresAt <= now) {
        this.pending.delete(id);
      }
    }
  }

  // `now` is the single clock reading the caller already took to build the
  // window; it must be passed in, not re-read here. In-flight reservations are
  // "now" holds, so they count only against a window that reaches the present
  // (`to >= now`). The bug this guards against: reading the clock a SECOND time
  // inside this method (the old `to >= this.now()`) could land a millisecond
  // after the caller's `now`, flip the guard false, and silently drop the
  // pending total from the hourly/daily check — letting two concurrent payments
  // both clear the same remaining budget. Threading the caller's `now` keeps the
  // guard meaningful (a genuinely historical window with `to < now` still
  // excludes live holds) without a second, racing read. Every existing test
  // injects a frozen clock (`now: () => clock`), so the two reads always matched
  // and the sub-ms window went uncaught; see the live-clock test in
  // spend-control.test.ts.
  private getSpendingInWindow(from: number, to: number, now: number): number {
    const recorded = this.history
      .filter((r) => r.timestamp >= from && r.timestamp <= to)
      .reduce((sum, r) => sum + r.amount, 0);
    return recorded + (to >= now ? this.pendingTotal() : 0);
  }

  getSpending(window: "hourly" | "daily" | "session"): number {
    const now = this.now();
    switch (window) {
      case "hourly":
        return this.getSpendingInWindow(now - HOUR_MS, now, now);
      case "daily":
        return this.getSpendingInWindow(now - DAY_MS, now, now);
      case "session":
        return this.sessionSpent + this.pendingTotal();
    }
  }

  getRemaining(window: "hourly" | "daily" | "session"): number | null {
    const limit = this.limits[window];
    if (limit === undefined) return null;
    return Math.max(0, limit - this.getSpending(window));
  }

  getStatus(): SpendingStatus {
    const now = this.now();
    const hourlySpent = this.getSpendingInWindow(now - HOUR_MS, now, now);
    const dailySpent = this.getSpendingInWindow(now - DAY_MS, now, now);

    return {
      limits: cloneLimits(this.limits),
      spending: {
        hourly: hourlySpent,
        daily: dailySpent,
        session: this.sessionSpent,
      },
      remaining: {
        hourly: this.limits.hourly !== undefined ? this.limits.hourly - hourlySpent : null,
        daily: this.limits.daily !== undefined ? this.limits.daily - dailySpent : null,
        session:
          this.limits.session !== undefined
            ? this.limits.session - (this.sessionSpent + this.pendingTotal())
            : null,
      },
      calls: this.sessionCalls,
    };
  }

  getHistory(limit?: number): SpendRecord[] {
    const records = [...this.history].reverse();
    return limit ? records.slice(0, limit) : records;
  }

  /**
   * Reset the session window. `sessionSpent`/`sessionCalls` are instance state
   * that is never persisted, so this used to happen implicitly: every
   * startProxy() built a fresh SpendControl. The process-wide ledger outlives
   * an in-process proxy restart, which would silently redefine `session` as
   * "since the gateway booted" — docs/configuration.md and the /policy help
   * both promise "session resets on restart". The restart path in index.ts
   * calls this to keep that promise. History and the rolling hourly/daily
   * windows are deliberately untouched.
   */
  resetSession(): void {
    this.sessionSpent = 0;
    this.sessionCalls = 0;
  }

  /**
   * Fold in spend that other processes recorded to the same spending.json.
   *
   * The hourly and daily windows are per wallet, not per process, but each
   * process used to read the file once at startup and then trust its own copy:
   * N proxies started on one wallet each let the full window through, and the
   * last writer's history replaced the others' on disk (GHSA-9xv2-9567-rxrw).
   * Re-reading before every amount check and every write closes that for
   * anything not signed in the same instant. Two processes checking within
   * one signing round trip of each other can still both pass; reservations
   * are per process by design (see reserve()).
   *
   * A read failure keeps the ledger this instance already has: a file we
   * cannot read is no reason to forget spend we know about.
   */
  private syncHistory(): void {
    let data: { limits: SpendLimits; history: SpendRecord[] } | null;
    try {
      data = this.storage.load();
    } catch {
      return;
    }
    if (!data || data.history.length === 0) return;
    this.history = mergeSpendHistory(this.history, data.history);
    this.cleanup();
  }

  private cleanup(): void {
    const cutoff = this.now() - DAY_MS;
    this.history = this.history.filter((r) => r.timestamp >= cutoff);
  }

  private save(): void {
    if (this.policyFileBroken !== undefined) {
      return; // never rewrite a file we could not fully parse
    }
    if (!this.limitsDirty && this.storage.saveHistory) {
      // Merge first: writing this instance's ledger alone would drop what
      // another process recorded since this one last read the file.
      this.syncHistory();
      this.storage.saveHistory([...this.history]);
      return;
    }
    if (this.limitsDirty && this.storage.saveLimits) {
      // Limits changed: write them without this instance's history snapshot,
      // and only if storage still holds what this instance last read — a
      // whole-object replace from a stale copy would drop another writer's
      // edit. On conflict, adopt what landed and let the caller decide;
      // nothing of this instance's change reaches disk.
      try {
        this.storage.saveLimits(cloneLimits(this.limits), cloneLimits(this.diskLimits));
      } catch (err) {
        if (err instanceof SpendPolicyConflictError) {
          // Adopt what actually landed. load() can now throw (the file went
          // unreadable between the conflict check and here), and reconciling
          // against nothing would clear the limits and report the wrong error
          // to /policy. Leave this instance as it is and let the conflict
          // surface — the caller re-reads and retries either way.
          try {
            const current = this.storage.load();
            this.limits = cloneLimits(current?.limits ?? {});
            this.diskLimits = cloneLimits(this.limits);
            this.limitsDirty = false;
          } catch {
            /* keep the in-memory limits; the conflict below is still the right answer */
          }
        } else if (err instanceof SpendFileBusyError) {
          // Nothing reached disk: go back to what this instance last read, so
          // the baseline stays true and a retry does not falsely conflict.
          this.limits = cloneLimits(this.diskLimits);
          this.limitsDirty = false;
        }
        throw err;
      }
      this.diskLimits = cloneLimits(this.limits);
      this.limitsDirty = false;
      return;
    }
    this.storage.save({
      limits: cloneLimits(this.limits),
      history: [...this.history],
    });
  }

  private load(): void {
    let data: { limits: SpendLimits; history: SpendRecord[] } | null;
    try {
      data = this.storage.load();
    } catch (err) {
      if (err instanceof UnreadableSpendPolicyError || err instanceof MalformedSpendPolicyError) {
        // Refuse every paid request rather than either (a) running with the
        // policy silently dropped on restart or an unreadable file, or (b)
        // throwing out of the constructor and taking the whole proxy down,
        // which would kill free models too, for a file that only governs
        // payments.
        this.policyFileBroken = err.message;
        console.error(`[ClawRouter] ${err.message}`);
        console.error(
          "[ClawRouter] All paid requests will be refused until spending.json is repaired. Free models are unaffected.",
        );
        return;
      }
      throw err;
    }
    if (data) {
      this.limits = cloneLimits(data.limits);
      this.diskLimits = cloneLimits(data.limits);
      this.history = data.history;
      this.cleanup();
    }
    this.initialHistoryLoaded = true;
  }
}

export type SpendPolicyAbort = { abort: true; reason: string };

/**
 * The ledger lives on `process`, not in a module variable, for the same reason
 * `__clawrouterProxyStarted` and the other startup flags in index.ts do: a
 * global install and an npm-projects install can both be resolved in one
 * gateway, and two module copies each holding their own `sharedControl` would
 * enforce every window twice over -- once per copy -- which is exactly the
 * per-surface split this singleton exists to end.
 */
type ProcessWithSharedSpendControl = NodeJS.Process & {
  __clawrouterSharedSpendControl?: SpendControl;
};

const sharedControlHost = (): ProcessWithSharedSpendControl =>
  process as ProcessWithSharedSpendControl;

/**
 * The process-wide SpendControl instance: ONE ledger for every signing surface
 * (the proxy's x402 hook, the Polymarket tools, doctor). Per-surface instances
 * enforced each window once per surface and last-writer-won spending.json
 * history — aggregate caps only hold against a single shared instance.
 */
export function getSharedSpendControl(): SpendControl {
  const host = sharedControlHost();
  host.__clawrouterSharedSpendControl ??= new SpendControl();
  return host.__clawrouterSharedSpendControl;
}

/** Replace the shared instance. Tests inject in-memory storage here. */
export function setSharedSpendControl(control: SpendControl): void {
  sharedControlHost().__clawrouterSharedSpendControl = control;
}

/**
 * Thrown from the pre-sign hook when policy or an amount window refuses.
 *
 * A deliberate refusal must never be mistaken for a transient upstream fault:
 * the proxy's fallback loop retries provider errors across every paid model
 * and then silently lands on a free one, which would hide the denial from the
 * caller entirely. Callers classify on `instanceof` (see `proxy.ts`), so the
 * message text is free to change. It keeps the `Payment creation aborted:`
 * prefix that `@x402/core` uses for its own aborts so existing log greps and
 * error matchers still see a familiar string.
 */
export class SpendPolicyError extends Error {
  readonly blockedBy?: SpendWindow;
  readonly blockedByPolicy?: PolicyList;

  constructor(reason: string, blocked?: { blockedBy?: SpendWindow; blockedByPolicy?: PolicyList }) {
    super(`Payment creation aborted: ${reason}`);
    this.name = "SpendPolicyError";
    this.blockedBy = blocked?.blockedBy;
    this.blockedByPolicy = blocked?.blockedByPolicy;
  }
}

/** Server-quoted amounts are canonical decimal micro-USDC strings, nothing else. */
const CANONICAL_AMOUNT = /^\d+$/;

/**
 * Read the payment amount the signer is about to authorize, in USD.
 *
 * `Number.parseInt(v, 10)` is NOT safe here. `@x402/core` validates `amount`
 * as a non-empty string with no digit-format check, while the EVM exact scheme
 * signs `BigInt(value)` off the same raw string — and the two disagree on every
 * radix prefix `BigInt` accepts:
 *
 *   parseInt("0x1DCD6500", 10) === 0   BigInt("0x1DCD6500") === 500000000n
 *
 * A gateway quoting hex therefore reads as $0.000000 against every cap while
 * the wallet authorizes the full amount. Returns undefined for anything that
 * is not a canonical decimal integer so the caller can fail closed.
 *
 * x402 v1 carries the cost in `maxAmountRequired`; v2 renamed it to `amount`.
 */
/**
 * The same quoted amount in USDC micros, exact (no float), for callers that
 * keep integer ledgers. Undefined for anything non-canonical — fail closed.
 */
export function parseQuotedAmountMicros(selected: {
  amount?: string;
  maxAmountRequired?: string;
}): bigint | undefined {
  const raw = selected.amount ?? selected.maxAmountRequired;
  if (typeof raw !== "string" || !CANONICAL_AMOUNT.test(raw)) return undefined;
  return BigInt(raw);
}

export function parseQuotedAmountUsd(selected: {
  amount?: string;
  maxAmountRequired?: string;
}): number | undefined {
  const raw = selected.amount ?? selected.maxAmountRequired;
  if (typeof raw !== "string" || !CANONICAL_AMOUNT.test(raw)) {
    return undefined;
  }
  const micros = Number(raw);
  if (!Number.isSafeInteger(micros)) {
    return undefined;
  }
  return micros / 1_000_000;
}

/** Requirements as they reach the pre-sign hook (v2 `amount`, v1 `maxAmountRequired`). */
export type QuotedRequirements = {
  payTo?: string;
  network?: string;
  asset?: string;
  amount?: string;
  maxAmountRequired?: string;
};

/**
 * Evaluate policy and amount windows for a pending payment.
 *
 * Returns a reservation id when the payment may proceed and an aggregate
 * window is configured; the caller must settle or release it. Throws
 * `SpendPolicyError` when the payment must not be signed.
 */
export function assertSpendPolicyAllows(
  control: SpendControl,
  selected: QuotedRequirements,
): string | undefined {
  const quoted = parseQuotedAmountUsd(selected);
  if (quoted === undefined && control.hasAmountLimits()) {
    // Fail closed: we cannot compare an amount we could not parse against a
    // cap the operator configured.
    throw new SpendPolicyError(
      `Payment quote carries no usable amount (${JSON.stringify(
        selected.amount ?? selected.maxAmountRequired,
      )}); refusing to sign against a configured spend limit`,
    );
  }
  const estimatedCost = quoted ?? 0;
  const result = control.check(estimatedCost, {
    payTo: selected.payTo,
    network: selected.network,
    asset: selected.asset,
  });
  if (!result.allowed) {
    throw new SpendPolicyError(result.reason ?? "blocked by spend policy", {
      blockedBy: result.blockedBy,
      blockedByPolicy: result.blockedByPolicy,
    });
  }
  if (!control.hasAggregateLimits()) {
    return undefined;
  }
  // Reserve synchronously — no await between check() and reserve() — so two
  // concurrent payments cannot both clear the same remaining budget.
  return control.reserve(estimatedCost);
}

/**
 * The terms one signature was counted against the amount windows at: the
 * payee, network, asset and raw amount it authorized.
 */
export type CountedTerms = {
  payTo: string;
  network: string;
  asset: string;
  amountMicros: bigint;
};

/**
 * Per-request state that lets an async media job's status polls ride on the
 * count its submit already made (#713). The proxy keeps one per request (its
 * `paymentStore`) and hands it to `registerSpendPolicyHook`.
 */
export type JobPollScope = {
  /** True while the dispatch in flight is a status poll of an async job. */
  jobPoll?: boolean;
  /**
   * Terms of the last non-poll signature signed in this request, set only when
   * the windows counted it (undefined otherwise): for a poll, the job's
   * submit. Written by the hook, read back for the polls.
   */
  countedTerms?: CountedTerms;
};

/** The terms a quote names, or undefined when any of them is missing or unreadable. */
function quotedTerms(selected: QuotedRequirements): CountedTerms | undefined {
  const raw = selected.amount ?? selected.maxAmountRequired;
  if (typeof raw !== "string" || !CANONICAL_AMOUNT.test(raw)) return undefined;
  if (!selected.payTo || !selected.network || !selected.asset) return undefined;
  return {
    payTo: normalizePayee(selected.payTo),
    network: normalizeNetwork(selected.network),
    asset: normalizePayee(selected.asset),
    amountMicros: BigInt(raw),
  };
}

/**
 * True when a poll's quote asks for nothing beyond what its job's submit was
 * counted at: same payee, network and asset, and no more money.
 */
function coveredByCountedTerms(selected: QuotedRequirements, counted: CountedTerms): boolean {
  const quoted = quotedTerms(selected);
  return (
    quoted !== undefined &&
    quoted.payTo === counted.payTo &&
    quoted.network === counted.network &&
    quoted.asset === counted.asset &&
    quoted.amountMicros <= counted.amountMicros
  );
}

/**
 * Register the fail-closed spend-policy hook on an x402 client.
 *
 * Reservations are keyed on the `selectedRequirements` object, which
 * `@x402/core` passes by reference to the before / after / failure hooks of
 * the same `createPaymentPayload` call, so concurrent payments never settle
 * each other's reservation. That holds only while every call signs its own
 * terms object: `selectedRequirements` is an element of the `accepts` array
 * the caller passed in, so a caller that reuses one `PaymentRequired` across
 * calls (the pre-auth cache) must hand each call a copy.
 *
 * `options.jobScope` returns the request's `JobPollScope`. It exists for the
 * status polls of an async media job, which are NOT new charges: each pending
 * poll gets its own 402 and its own signature, while the gateway settles once,
 * on the completing poll. Counting every poll charged a slow job once per
 * pending poll (a ~5 minute job polled every 3s, ~100 times), and later polls
 * were refused before they could collect a job that was already paid for
 * (#713). The API-key rail gets the same exemption from `withSpendPolicy`,
 * which treats an unpublished dispatch (a status poll) as non-billable.
 *
 * The exemption is narrow. A poll skips only the hourly / daily / session
 * windows, and only when its quote is covered by the terms its submit was
 * counted at (same payee, network and asset, no larger amount). It still goes
 * through the policy file, the counterparty lists and the per-request cap. A
 * poll that is not covered, or that has no counted submit to ride on, is
 * checked and counted like any other payment, so the windows are never
 * exceeded by a poll.
 */
export function registerSpendPolicyHook(
  x402: x402Client,
  control: SpendControl,
  options?: { jobScope?: () => JobPollScope | undefined },
): void {
  const pending = new WeakMap<
    object,
    { reservationId?: string; scope?: JobPollScope; terms?: CountedTerms }
  >();

  x402.onBeforePaymentCreation(async (ctx) => {
    const key = ctx.selectedRequirements as unknown as object;
    const selected = ctx.selectedRequirements as unknown as QuotedRequirements;
    const scope = options?.jobScope?.();

    if (
      scope?.jobPoll &&
      scope.countedTerms !== undefined &&
      control.hasAggregateLimits() &&
      coveredByCountedTerms(selected, scope.countedTerms)
    ) {
      // Covered, so the amount parses (quotedTerms checked it).
      const result = control.check(
        parseQuotedAmountUsd(selected) ?? 0,
        { payTo: selected.payTo, network: selected.network, asset: selected.asset },
        { windows: false },
      );
      if (!result.allowed) {
        throw new SpendPolicyError(result.reason ?? "blocked by spend policy", {
          blockedBy: result.blockedBy,
          blockedByPolicy: result.blockedByPolicy,
        });
      }
      // No reservation: the submit's count stands for the whole job.
      return;
    }

    const reservationId = assertSpendPolicyAllows(control, selected);
    // A poll never becomes the terms later polls are measured against; every
    // other signature replaces them (see the after-hook).
    const jobScope = scope && !scope.jobPoll ? scope : undefined;
    if (reservationId !== undefined || jobScope !== undefined) {
      pending.set(key, { reservationId, scope: jobScope, terms: quotedTerms(selected) });
    }
  });

  // Signed: the wallet has authorized this payment, so the reservation becomes
  // real spend. Conservative by design — a payment that is signed but never
  // settles upstream still counts against the window.
  x402.onAfterPaymentCreation(async (ctx) => {
    const key = ctx.selectedRequirements as unknown as object;
    const entry = pending.get(key);
    if (entry === undefined) return;
    pending.delete(key);
    const counted =
      entry.reservationId !== undefined &&
      control.settleReservation(entry.reservationId, { action: "x402 payment" });
    // Only a signature the windows really counted can cover its job's polls.
    // One that was not (no aggregate window when it signed, or its reservation
    // expired before it did) clears the terms, so neither it nor an earlier
    // submit lends polls an exemption nothing paid for.
    if (entry.scope) entry.scope.countedTerms = counted ? entry.terms : undefined;
  });

  // Never signed: release, or the window drains on failures that cost nothing.
  x402.onPaymentCreationFailure(async (ctx) => {
    const key = ctx.selectedRequirements as unknown as object;
    const entry = pending.get(key);
    if (entry === undefined) return;
    pending.delete(key);
    if (entry.reservationId !== undefined) control.releaseReservation(entry.reservationId);
  });
}

type PayFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/**
 * The gateway's settled charge for a response, in USD, or undefined.
 *
 * Absent is NOT zero: BlockRun writes a genuine zero charge as "0.000000" and
 * omits the header when nothing has settled yet (the chat path commits the
 * charge after the response). A caller must fall back to its own estimate
 * rather than record $0 against a call that really was billed.
 */
function settledChargeUsd(response: Response): number | undefined {
  const raw = response.headers.get("x-blockrun-cost-usd");
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined; // Number("") is 0, not NaN
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Enforce the amount windows on a rail that never signs anything (#329).
 *
 * On the wallet rail the policy lives inside the signer: `registerSpendPolicyHook`
 * refuses before a USDC authorization is created. The API-key rail has no
 * signature to refuse — `createApiKeyFetch` sets a bearer header and dispatches
 * — so a `daily=5` written while on a wallet went on reading like a $5/day cap
 * after `clawrouter login`, while the real ceiling was the account balance.
 *
 * This moves the same windows to that rail's only equivalent choke point: the
 * fetch itself, which every paid call goes through, so there is no per-endpoint
 * site to forget. The counterparty lists stay wallet-only on purpose — see
 * `checkAmount`.
 *
 * `consumeEstimateUsd` returns what the caller published for the dispatch it is
 * about to make, and CONSUMES it, which is what distinguishes a billable call
 * from the follow-ups it spawns:
 *
 *   - a published number (0 when ClawRouter cannot price the route locally)
 *     means "this call gets billed": it is checked against the windows, held
 *     against the aggregate ones for the duration, and recorded afterwards
 *   - undefined means "not a billable dispatch" — the status polls of an async
 *     image, audio or video job. Those are neither checked nor recorded, so a
 *     job cannot be charged once at submit and again on the poll that finishes
 *     it, and a long poll loop cannot drain a daily window on its own.
 *
 * Two things differ from the signing hook, both in the operator's favour:
 *
 *   - what gets recorded is what the gateway actually charged
 *     (`x-blockrun-cost-usd`) when it says so; the estimate is the fallback for
 *     chat and async media, which settle after the response
 *   - a failed call records nothing. The wallet rail is conservative because a
 *     signed payment can settle even if the request then fails; account credit
 *     is not debited for a request the gateway rejected.
 *
 * A policy file that could not be read refuses every billable call, as it does
 * on the wallet rail. A failed load leaves no limits in memory, so "no amount
 * window" is only believed when the file was read. `cannotBill` is how the
 * caller keeps free models and free reads working through that state: a
 * published 0 does not prove a call is free (an unpriced partner route
 * publishes 0 too), so without it every published dispatch is refused.
 */
export function withSpendPolicy(
  inner: PayFetch,
  control: SpendControl,
  consumeEstimateUsd: () => number | undefined,
  cannotBill?: (input: RequestInfo | URL, init?: RequestInit) => boolean,
): PayFetch {
  return async (input, init) => {
    const published = consumeEstimateUsd();
    if (published === undefined) return inner(input, init);
    const passesUnchecked =
      control.getPolicyFileError() === undefined
        ? !control.hasAmountLimits()
        : (cannotBill?.(input, init) ?? false);
    if (passesUnchecked) return inner(input, init);

    const estimate = Number.isFinite(published) && published > 0 ? published : 0;

    const result = control.checkAmount(estimate);
    if (!result.allowed) {
      throw new SpendPolicyError(result.reason ?? "blocked by spend policy", {
        blockedBy: result.blockedBy,
      });
    }

    // Reserve synchronously — no await between checkAmount() and reserve() —
    // so two concurrent calls cannot both clear the same remaining budget.
    const reservationId = control.hasAggregateLimits() ? control.reserve(estimate) : undefined;

    let response: Response;
    try {
      response = await inner(input, init);
    } catch (err) {
      if (reservationId !== undefined) control.releaseReservation(reservationId);
      throw err;
    }

    const settled = settledChargeUsd(response);
    // A rejected request is not a charge. When the gateway does report one on a
    // non-2xx (a partial, or a job that settled and then failed), believe it.
    const charged = response.ok ? (settled ?? estimate) : (settled ?? 0);

    if (reservationId !== undefined) control.releaseReservation(reservationId);
    if (charged > 0) control.record(charged, { action: "BlockRun account charge" });

    return response;
  };
}

export function formatDuration(seconds: number): string {
  if (seconds < 60) {
    return `${seconds}s`;
  } else if (seconds < 3600) {
    const mins = Math.ceil(seconds / 60);
    return `${mins} min`;
  } else {
    const hours = Math.floor(seconds / 3600);
    const mins = Math.ceil((seconds % 3600) / 60);
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
}
