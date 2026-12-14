/**
 * SpendControl tests — limits, recording, window expiry, persistence.
 */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";
import { x402Client } from "@x402/fetch";
import {
  SpendControl,
  InMemorySpendControlStorage,
  FileSpendControlStorage,
  formatDuration,
  registerSpendPolicyHook,
  assertSpendPolicyAllows,
  getSharedSpendControl,
  MalformedSpendPolicyError,
  UnreadableSpendPolicyError,
  setSharedSpendControl,
  SpendPolicyError,
  SpendFileBusyError,
  CAIP2_BASE,
  CAIP2_SOLANA_MAINNET,
  type JobPollScope,
} from "./spend-control.js";

/** Lets a test make one fs.unlinkSync or fs.linkSync call fail; every other call is the real one. */
const unlinkFault = vi.hoisted(() => ({
  before: undefined as ((file: string) => void) | undefined,
  beforeLink: undefined as ((file: string) => void) | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const unlinkSync = (file: fs.PathLike) => {
    unlinkFault.before?.(String(file));
    actual.unlinkSync(file);
  };
  const linkSync = (existing: fs.PathLike, file: fs.PathLike) => {
    unlinkFault.beforeLink?.(String(file));
    actual.linkSync(existing, file);
  };
  return {
    ...actual,
    default: { ...actual, unlinkSync, linkSync },
    unlinkSync,
    linkSync,
  };
});

function createControl(nowMs = Date.now()) {
  let clock = nowMs;
  const storage = new InMemorySpendControlStorage();
  const control = new SpendControl({ storage, now: () => clock });
  const advance = (ms: number) => {
    clock += ms;
  };
  return { control, storage, advance };
}

describe("SpendControl", () => {
  describe("per-request limit", () => {
    it("allows requests under the limit", () => {
      const { control } = createControl();
      control.setLimit("perRequest", 0.1);
      expect(control.check(0.05).allowed).toBe(true);
    });

    it("blocks requests over the limit", () => {
      const { control } = createControl();
      control.setLimit("perRequest", 0.1);
      const result = control.check(0.15);
      expect(result.allowed).toBe(false);
      expect(result.blockedBy).toBe("perRequest");
    });

    it("blocks requests exactly at the limit boundary", () => {
      const { control } = createControl();
      control.setLimit("perRequest", 0.1);
      // Exactly equal should pass
      expect(control.check(0.1).allowed).toBe(true);
      // Just over should fail
      expect(control.check(0.100001).allowed).toBe(false);
    });
  });

  describe("hourly limit", () => {
    it("accumulates spending within the hour", () => {
      const { control } = createControl();
      control.setLimit("hourly", 1.0);

      control.record(0.4);
      control.record(0.4);
      expect(control.check(0.25).allowed).toBe(false);
      expect(control.check(0.15).allowed).toBe(true);
    });

    it("resets after the hour window passes", () => {
      const { control, advance } = createControl();
      control.setLimit("hourly", 1.0);

      control.record(0.9);
      expect(control.check(0.2).allowed).toBe(false);

      // Advance past the 1-hour window
      advance(61 * 60 * 1000);
      expect(control.check(0.2).allowed).toBe(true);
    });

    it("provides resetIn seconds", () => {
      const { control } = createControl();
      control.setLimit("hourly", 0.5);

      control.record(0.5);
      const result = control.check(0.01);
      expect(result.allowed).toBe(false);
      expect(result.resetIn).toBeGreaterThan(0);
      expect(result.resetIn).toBeLessThanOrEqual(3600);
    });
  });

  describe("daily limit", () => {
    it("accumulates across hours within the day", () => {
      const { control, advance } = createControl();
      control.setLimit("daily", 5.0);

      control.record(2.0);
      advance(2 * 60 * 60 * 1000); // 2 hours later
      control.record(2.0);
      expect(control.check(1.5).allowed).toBe(false);
      expect(control.check(0.9).allowed).toBe(true);
    });

    it("resets after the day window passes", () => {
      const { control, advance } = createControl();
      control.setLimit("daily", 5.0);

      control.record(4.9);
      expect(control.check(0.2).allowed).toBe(false);

      advance(25 * 60 * 60 * 1000); // 25 hours
      expect(control.check(0.2).allowed).toBe(true);
    });
  });

  describe("session limit", () => {
    it("tracks spending within the session", () => {
      const { control } = createControl();
      control.setLimit("session", 2.0);

      control.record(1.5);
      expect(control.check(0.6).allowed).toBe(false);
      expect(control.check(0.4).allowed).toBe(true);
    });

    it("resetSession clears session spending", () => {
      const { control } = createControl();
      control.setLimit("session", 2.0);

      control.record(1.9);
      expect(control.check(0.2).allowed).toBe(false);

      control.resetSession();
      expect(control.check(0.2).allowed).toBe(true);
    });
  });

  describe("multiple limits", () => {
    it("checks all limits and reports the first violation", () => {
      const { control } = createControl();
      control.setLimit("perRequest", 0.5);
      control.setLimit("hourly", 2.0);

      // Over per-request limit
      const result = control.check(0.6);
      expect(result.allowed).toBe(false);
      expect(result.blockedBy).toBe("perRequest");
    });

    it("checks hourly after per-request passes", () => {
      const { control } = createControl();
      control.setLimit("perRequest", 1.0);
      control.setLimit("hourly", 2.0);

      control.record(1.8);
      const result = control.check(0.3);
      expect(result.allowed).toBe(false);
      expect(result.blockedBy).toBe("hourly");
    });
  });

  describe("getStatus", () => {
    it("returns current spending and remaining amounts", () => {
      const { control } = createControl();
      control.setLimit("hourly", 3.0);
      control.setLimit("daily", 10.0);

      control.record(1.0);
      control.record(0.5);

      const status = control.getStatus();
      expect(status.spending.hourly).toBeCloseTo(1.5);
      expect(status.spending.session).toBeCloseTo(1.5);
      expect(status.remaining.hourly).toBeCloseTo(1.5);
      expect(status.remaining.daily).toBeCloseTo(8.5);
      expect(status.calls).toBe(2);
    });
  });

  describe("getHistory", () => {
    it("returns records in reverse chronological order", () => {
      const { control, advance } = createControl();
      control.record(0.1, { model: "first" });
      advance(1000);
      control.record(0.2, { model: "second" });

      const history = control.getHistory();
      expect(history).toHaveLength(2);
      expect(history[0].model).toBe("second");
      expect(history[1].model).toBe("first");
    });

    it("respects limit parameter", () => {
      const { control, advance } = createControl();
      control.record(0.1);
      advance(100);
      control.record(0.2);
      advance(100);
      control.record(0.3);

      expect(control.getHistory(2)).toHaveLength(2);
    });
  });

  describe("clearLimit", () => {
    it("removes a specific limit", () => {
      const { control } = createControl();
      control.setLimit("perRequest", 0.01);
      expect(control.check(0.05).allowed).toBe(false);

      control.clearLimit("perRequest");
      expect(control.check(0.05).allowed).toBe(true);
    });
  });

  describe("persistence", () => {
    it("persists limits and history across instances via shared storage", () => {
      const storage = new InMemorySpendControlStorage();
      const clock = Date.now();

      const c1 = new SpendControl({ storage, now: () => clock });
      c1.setLimit("hourly", 5.0);
      c1.record(2.0);

      // New instance, same storage
      const c2 = new SpendControl({ storage, now: () => clock });
      expect(c2.getLimits().hourly).toBe(5.0);
      expect(c2.getSpending("hourly")).toBeCloseTo(2.0);
    });
  });

  describe("validation", () => {
    it("rejects non-positive limits", () => {
      const { control } = createControl();
      expect(() => control.setLimit("hourly", 0)).toThrow();
      expect(() => control.setLimit("hourly", -1)).toThrow();
    });

    it("rejects negative record amounts", () => {
      const { control } = createControl();
      expect(() => control.record(-0.5)).toThrow();
    });

    it("rejects non-finite values", () => {
      const { control } = createControl();
      expect(() => control.setLimit("hourly", Infinity)).toThrow();
      expect(() => control.setLimit("hourly", NaN)).toThrow();
    });
  });
});

describe("counterparty policy", () => {
  describe("payee allowlist/blocklist", () => {
    it("has no effect when not configured", () => {
      const { control } = createControl();
      expect(control.check(0.01, { payTo: "0xanything" }).allowed).toBe(true);
      expect(control.check(0.01).allowed).toBe(true);
    });

    it("allows a payee in the allowlist", () => {
      const { control } = createControl();
      control.setPolicy("allowedPayees", ["0xgood"]);
      expect(control.check(0.01, { payTo: "0xgood" }).allowed).toBe(true);
    });

    it("blocks a payee not in the allowlist", () => {
      const { control } = createControl();
      control.setPolicy("allowedPayees", ["0xgood"]);
      const result = control.check(0.01, { payTo: "0xother" });
      expect(result.allowed).toBe(false);
      expect(result.blockedByPolicy).toBe("allowedPayees");
    });

    it("blocks a payee on the blocklist", () => {
      const { control } = createControl();
      control.setPolicy("blockedPayees", ["0xbad"]);
      const result = control.check(0.01, { payTo: "0xbad" });
      expect(result.allowed).toBe(false);
      expect(result.blockedByPolicy).toBe("blockedPayees");
    });

    it("passes a payee not on the blocklist", () => {
      const { control } = createControl();
      control.setPolicy("blockedPayees", ["0xbad"]);
      expect(control.check(0.01, { payTo: "0xfine" }).allowed).toBe(true);
    });

    it("blocklist wins when a payee is on both lists", () => {
      const { control } = createControl();
      control.setPolicy("allowedPayees", ["0xboth"]);
      control.setPolicy("blockedPayees", ["0xboth"]);
      const result = control.check(0.01, { payTo: "0xboth" });
      expect(result.allowed).toBe(false);
      expect(result.blockedByPolicy).toBe("blockedPayees");
    });

    it("fails closed when policy is configured but no payTo is given", () => {
      const { control } = createControl();
      control.setPolicy("allowedPayees", ["0xgood"]);
      const result = control.check(0.01);
      expect(result.allowed).toBe(false);
      expect(result.blockedByPolicy).toBe("allowedPayees");
    });

    it("matches checksummed EVM denylist entries case-insensitively", () => {
      const { control } = createControl();
      const checksummed = "0xAbcDef0123456789AbcDef0123456789AbcDef01";
      control.setPolicy("blockedPayees", [checksummed]);
      const result = control.check(0.01, { payTo: checksummed.toLowerCase() });
      expect(result.allowed).toBe(false);
      expect(result.blockedByPolicy).toBe("blockedPayees");
    });

    it("leaves Solana base58 payees case-sensitive", () => {
      const { control } = createControl();
      control.setPolicy("blockedPayees", ["SoLanaPayee1111111111111111111111111111111"]);
      expect(
        control.check(0.01, { payTo: "SoLanaPayee1111111111111111111111111111111" }).allowed,
      ).toBe(false);
      expect(
        control.check(0.01, { payTo: "solanapayee1111111111111111111111111111111" }).allowed,
      ).toBe(true);
    });

    it("clearPolicy removes a configured list", () => {
      const { control } = createControl();
      control.setPolicy("allowedPayees", ["0xgood"]);
      control.clearPolicy("allowedPayees");
      expect(control.check(0.01, { payTo: "0xanything" }).allowed).toBe(true);
    });

    it("does not set blockedBy (SpendWindow) for a policy denial", () => {
      const { control } = createControl();
      control.setLimit("perRequest", 1000);
      control.setPolicy("blockedPayees", ["0xbad"]);
      const result = control.check(0.01, { payTo: "0xbad" });
      expect(result.allowed).toBe(false);
      expect(result.blockedByPolicy).toBe("blockedPayees");
      expect(result.blockedBy).toBeUndefined();
    });
  });

  describe("network allowlist", () => {
    it("has no effect when not configured", () => {
      const { control } = createControl();
      expect(control.check(0.01, { network: "anything" }).allowed).toBe(true);
    });

    it("allows a network in the allowlist", () => {
      const { control } = createControl();
      control.setPolicy("allowedNetworks", [CAIP2_BASE]);
      expect(control.check(0.01, { network: CAIP2_BASE }).allowed).toBe(true);
    });

    it("blocks a network not in the allowlist", () => {
      const { control } = createControl();
      control.setPolicy("allowedNetworks", [CAIP2_BASE]);
      const result = control.check(0.01, { network: CAIP2_SOLANA_MAINNET });
      expect(result.allowed).toBe(false);
      expect(result.blockedByPolicy).toBe("allowedNetworks");
    });

    it("does not treat the nickname 'base' as eip155:8453", () => {
      const { control } = createControl();
      control.setPolicy("allowedNetworks", [CAIP2_BASE]);
      const result = control.check(0.01, { network: "base" });
      expect(result.allowed).toBe(false);
      expect(result.blockedByPolicy).toBe("allowedNetworks");
    });

    it("fails closed when configured but no network is given", () => {
      const { control } = createControl();
      control.setPolicy("allowedNetworks", [CAIP2_BASE]);
      const result = control.check(0.01);
      expect(result.allowed).toBe(false);
      expect(result.blockedByPolicy).toBe("allowedNetworks");
    });
  });

  describe("asset allowlist", () => {
    it("allows an asset in the allowlist", () => {
      const { control } = createControl();
      control.setPolicy("allowedAssets", ["USDC"]);
      expect(control.check(0.01, { asset: "USDC" }).allowed).toBe(true);
    });

    it("blocks an asset not in the allowlist", () => {
      const { control } = createControl();
      control.setPolicy("allowedAssets", ["USDC"]);
      const result = control.check(0.01, { asset: "SOL" });
      expect(result.allowed).toBe(false);
      expect(result.blockedByPolicy).toBe("allowedAssets");
    });
  });

  describe("setPolicy validation", () => {
    it("rejects an empty list", () => {
      const { control } = createControl();
      expect(() => control.setPolicy("allowedPayees", [])).toThrow();
    });

    it("rejects non-string or empty-string entries", () => {
      const { control } = createControl();
      // @ts-expect-error deliberately invalid entry type, for a runtime validation test
      expect(() => control.setPolicy("allowedPayees", [123])).toThrow();
      expect(() => control.setPolicy("allowedPayees", [""])).toThrow();
    });

    it("rejects a SpendWindow name passed as a policy list, and does not touch that limit", () => {
      const { control } = createControl();
      control.setLimit("perRequest", 0.5);
      // @ts-expect-error deliberately invalid list, for a runtime validation test
      expect(() => control.setPolicy("perRequest", ["0xgood"])).toThrow();
      expect(control.getLimits().perRequest).toBe(0.5);
    });

    it("clearPolicy rejects a SpendWindow name and does not clear that limit", () => {
      const { control } = createControl();
      control.setLimit("hourly", 1.0);
      // @ts-expect-error deliberately invalid list, for a runtime validation test
      expect(() => control.clearPolicy("hourly")).toThrow();
      expect(control.getLimits().hourly).toBe(1.0);
    });
  });

  describe("defensive copies", () => {
    it("mutating the array returned by getLimits() does not affect live policy", () => {
      const { control } = createControl();
      control.setPolicy("allowedPayees", ["0xgood"]);
      const limits = control.getLimits();
      limits.allowedPayees?.push("0xsneaky");
      expect(control.check(0.01, { payTo: "0xsneaky" }).allowed).toBe(false);
      expect(control.getLimits().allowedPayees).toEqual(["0xgood"]);
    });

    it("mutating the array returned by getStatus().limits does not affect live policy", () => {
      const { control } = createControl();
      control.setPolicy("blockedPayees", ["0xbad"]);
      const status = control.getStatus();
      status.limits.blockedPayees?.push("0xalsogood");
      expect(control.check(0.01, { payTo: "0xalsogood" }).allowed).toBe(true);
    });
  });

  describe("amount checks still run after policy passes", () => {
    it("still enforces perRequest once payee policy passes", () => {
      const { control } = createControl();
      control.setPolicy("allowedPayees", ["0xgood"]);
      control.setLimit("perRequest", 0.1);
      const result = control.check(0.5, { payTo: "0xgood" });
      expect(result.allowed).toBe(false);
      expect(result.blockedBy).toBe("perRequest");
    });
  });
});

describe("FileSpendControlStorage persistence", () => {
  let tmpHome: string | undefined;
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;

  afterEach(() => {
    if (tmpHome) fs.rmSync(tmpHome, { recursive: true, force: true });
    tmpHome = undefined;
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalUserProfile !== undefined) process.env.USERPROFILE = originalUserProfile;
    else delete process.env.USERPROFILE;
  });

  it("round-trips policy lists, not just spend limits, across save/load", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "clawrouter-spend-"));
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    vi.resetModules();
    const mod = await import("./spend-control.js");
    const storage = new mod.FileSpendControlStorage();

    storage.save({
      limits: {
        perRequest: 0.5,
        allowedPayees: ["0xgood"],
        blockedPayees: ["0xbad"],
        allowedNetworks: [CAIP2_BASE],
        allowedAssets: ["USDC"],
      },
      history: [],
    });

    const loaded = storage.load();
    expect(loaded?.limits.perRequest).toBe(0.5);
    expect(loaded?.limits.allowedPayees).toEqual(["0xgood"]);
    expect(loaded?.limits.blockedPayees).toEqual(["0xbad"]);
    expect(loaded?.limits.allowedNetworks).toEqual([CAIP2_BASE]);
    expect(loaded?.limits.allowedAssets).toEqual(["USDC"]);
  });

  it("refuses to load when a policy list has a malformed entry", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "clawrouter-spend-"));
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    vi.resetModules();
    const mod = await import("./spend-control.js");
    const storage = new mod.FileSpendControlStorage();
    const spendingFile = path.join(tmpHome, ".openclaw", "blockrun", "spending.json");
    fs.mkdirSync(path.dirname(spendingFile), { recursive: true });
    fs.writeFileSync(
      spendingFile,
      JSON.stringify({ limits: { allowedPayees: ["ok", 123, ""] }, history: [] }),
    );

    expect(() => storage.load()).toThrow(/refusing to load spending.json/);
  });

  it("treats an empty policy array as cleared, not corrupted", async () => {
    // Hand-editing a list to [] is how an operator clears it. Refusing to load
    // would take the proxy down over a legal edit.
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "clawrouter-spend-"));
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    vi.resetModules();
    const mod = await import("./spend-control.js");
    const storage = new mod.FileSpendControlStorage();
    const spendingFile = path.join(tmpHome, ".openclaw", "blockrun", "spending.json");
    fs.mkdirSync(path.dirname(spendingFile), { recursive: true });
    fs.writeFileSync(
      spendingFile,
      JSON.stringify({ limits: { blockedPayees: [], hourly: 1 }, history: [] }),
    );

    const loaded = storage.load();
    expect(loaded?.limits.blockedPayees).toBeUndefined();
    expect(loaded?.limits.hourly).toBe(1);
  });

  it("normalizes persisted checksummed payees on load", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "clawrouter-spend-"));
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    vi.resetModules();
    const mod = await import("./spend-control.js");
    const storage = new mod.FileSpendControlStorage();
    const spendingFile = path.join(tmpHome, ".openclaw", "blockrun", "spending.json");
    fs.mkdirSync(path.dirname(spendingFile), { recursive: true });
    fs.writeFileSync(
      spendingFile,
      JSON.stringify({
        limits: { blockedPayees: ["0xAbcDef0123456789AbcDef0123456789AbcDef01"] },
        history: [],
      }),
    );

    expect(storage.load()?.limits.blockedPayees).toEqual([
      "0xabcdef0123456789abcdef0123456789abcdef01",
    ]);
  });

  it("recording spend does not overwrite a policy edit made on disk", async () => {
    // The proxy loads limits once at startup. Writing its in-memory copy back
    // on every payment would erase an operator's hand-edit seconds later.
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "clawrouter-spend-"));
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    vi.resetModules();
    const mod = await import("./spend-control.js");
    const spendingFile = path.join(tmpHome, ".openclaw", "blockrun", "spending.json");
    fs.mkdirSync(path.dirname(spendingFile), { recursive: true });
    fs.writeFileSync(spendingFile, JSON.stringify({ limits: {}, history: [] }));

    const control = new mod.SpendControl({ storage: new mod.FileSpendControlStorage() });

    // Operator blocks a payee while the proxy is already running.
    fs.writeFileSync(
      spendingFile,
      JSON.stringify({ limits: { blockedPayees: ["0xdead"] }, history: [] }),
    );

    control.record(0.01, { action: "x402 payment" });

    const onDisk = JSON.parse(fs.readFileSync(spendingFile, "utf8"));
    expect(onDisk.limits.blockedPayees).toEqual(["0xdead"]);
    expect(onDisk.history).toHaveLength(1);
  });
});

describe("x402 onBeforePaymentCreation spend policy", () => {
  const blocked = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

  function payment(client: x402Client, amount: string, payTo = blocked) {
    return client.createPaymentPayload({
      x402Version: 2,
      resource: { url: "https://example.invalid/pay" },
      accepts: [
        {
          scheme: "exact",
          network: CAIP2_BASE,
          amount,
          asset: "USDC",
          payTo,
          maxTimeoutSeconds: 60,
          extra: {},
        },
      ],
    });
  }

  it("aborts before the scheme signer is invoked", async () => {
    let signerCalls = 0;
    const storage = new InMemorySpendControlStorage();
    const control = new SpendControl({ storage });
    control.setPolicy("blockedPayees", [blocked]);

    const client = new x402Client().setSpendControls(false); // as the proxy builds it: ClawRouter enforces its own limits
    registerSpendPolicyHook(client, control);
    client.register(CAIP2_BASE, {
      scheme: "exact",
      async createPaymentPayload() {
        signerCalls += 1;
        return { x402Version: 2, payload: {} };
      },
    });

    await expect(payment(client, "1000")).rejects.toThrow(/Payment creation aborted/);
    expect(signerCalls).toBe(0);
  });

  it("reserves aggregate budget before signing the next payment", async () => {
    let signerCalls = 0;
    const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
    control.setLimit("hourly", 0.015);
    const client = new x402Client().setSpendControls(false); // as the proxy builds it: ClawRouter enforces its own limits
    registerSpendPolicyHook(client, control);
    client.register(CAIP2_BASE, {
      scheme: "exact",
      async createPaymentPayload() {
        signerCalls += 1;
        return { x402Version: 2, payload: {} };
      },
    });

    await payment(client, "10000", "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    await expect(
      payment(client, "10000", "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
    ).rejects.toThrow(/Payment creation aborted/);
    expect(signerCalls).toBe(1);
    expect(control.getSpending("hourly")).toBe(0.01);
  });

  it("only one of two concurrent payments clears the same remaining budget", async () => {
    let signerCalls = 0;
    const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
    control.setLimit("hourly", 0.015);
    const client = new x402Client().setSpendControls(false); // as the proxy builds it: ClawRouter enforces its own limits
    registerSpendPolicyHook(client, control);
    client.register(CAIP2_BASE, {
      scheme: "exact",
      async createPaymentPayload() {
        signerCalls += 1;
        return { x402Version: 2, payload: {} };
      },
    });

    const payee = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const results = await Promise.allSettled([
      payment(client, "10000", payee),
      payment(client, "10000", payee),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(signerCalls).toBe(1);
  });

  describe("amount parsing is fail-closed", () => {
    // parseInt(v, 10) stops at the first non-decimal character while the EVM
    // scheme signs BigInt(v), which accepts radix prefixes:
    //   parseInt("0x1DCD6500", 10) === 0   BigInt("0x1DCD6500") === 500000000n
    // A gateway quoting hex would otherwise read as $0 against every cap and
    // still get a $500 authorization signed.
    const nonCanonical = ["0x1DCD6500", "0X10", "0b1010", "0o17", "1e9", "abc", "-1000", ""];

    for (const amount of nonCanonical) {
      it(`refuses to sign a quote of ${JSON.stringify(amount)} when a limit is set`, async () => {
        let signerCalls = 0;
        const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
        control.setLimit("perRequest", 0.01);
        const client = new x402Client().setSpendControls(false); // as the proxy builds it: ClawRouter enforces its own limits
        registerSpendPolicyHook(client, control);
        client.register(CAIP2_BASE, {
          scheme: "exact",
          async createPaymentPayload() {
            signerCalls += 1;
            return { x402Version: 2, payload: {} };
          },
        });

        await expect(
          payment(client, amount, "0xcccccccccccccccccccccccccccccccccccccccc"),
        ).rejects.toThrow(/no usable amount/);
        expect(signerCalls).toBe(0);
      });
    }

    it("still signs a canonical decimal quote", async () => {
      let signerCalls = 0;
      const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
      control.setLimit("perRequest", 0.02);
      const client = new x402Client().setSpendControls(false); // as the proxy builds it: ClawRouter enforces its own limits
      registerSpendPolicyHook(client, control);
      client.register(CAIP2_BASE, {
        scheme: "exact",
        async createPaymentPayload() {
          signerCalls += 1;
          return { x402Version: 2, payload: {} };
        },
      });

      await payment(client, "10000", "0xcccccccccccccccccccccccccccccccccccccccc");
      expect(signerCalls).toBe(1);
    });

    it("reads the v1 maxAmountRequired field, which carries no `amount`", () => {
      const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
      control.setLimit("perRequest", 0.005);

      // v1 quote for $0.01 — over the $0.005 cap, so it must be refused on
      // amount rather than sail through as an unparseable $0.
      expect(() =>
        assertSpendPolicyAllows(control, {
          payTo: "0xcccccccccccccccccccccccccccccccccccccccc",
          network: CAIP2_BASE,
          maxAmountRequired: "10000",
        }),
      ).toThrow(/Per-request limit exceeded/);
    });

    it("allows an unparseable amount through when no amount window is configured", () => {
      // Policy-only setups never compare an amount, so a missing quote is not
      // a reason to refuse — the payee allowlist still decides.
      const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
      control.setPolicy("allowedPayees", ["0xcccccccccccccccccccccccccccccccccccccccc"]);

      expect(() =>
        assertSpendPolicyAllows(control, {
          payTo: "0xCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
          network: CAIP2_BASE,
        }),
      ).not.toThrow();
    });
  });

  it("releases the reservation when the signer fails, instead of draining the window", async () => {
    const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
    control.setLimit("hourly", 0.015);
    const client = new x402Client().setSpendControls(false); // as the proxy builds it: ClawRouter enforces its own limits
    registerSpendPolicyHook(client, control);
    client.register(CAIP2_BASE, {
      scheme: "exact",
      async createPaymentPayload() {
        throw new Error("signer boom");
      },
    });

    await expect(
      payment(client, "10000", "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
    ).rejects.toThrow(/signer boom/);

    // Nothing was signed, so nothing was spent — a failed payment must not
    // consume budget, or a burst of failures locks the window with no money moved.
    expect(control.getSpending("hourly")).toBe(0);
    expect(control.getHistory()).toHaveLength(0);
  });

  it("throws a typed SpendPolicyError so callers can tell refusal from an upstream fault", async () => {
    const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
    control.setPolicy("blockedPayees", [blocked]);
    const client = new x402Client().setSpendControls(false); // as the proxy builds it: ClawRouter enforces its own limits
    registerSpendPolicyHook(client, control);
    client.register(CAIP2_BASE, {
      scheme: "exact",
      async createPaymentPayload() {
        return { x402Version: 2, payload: {} };
      },
    });

    const err = await payment(client, "1000").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SpendPolicyError);
    expect((err as SpendPolicyError).blockedByPolicy).toBe("blockedPayees");
  });

  describe("async-job status polls (#713)", () => {
    const payee = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const other = "0xcccccccccccccccccccccccccccccccccccccccc";

    // A client as the proxy builds it, with a per-request JobPollScope the
    // test drives the way `asJobPollDispatch` does.
    function setup(hourly = 0.025) {
      const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
      control.setLimit("hourly", hourly);
      const scope: JobPollScope = {};
      const client = new x402Client().setSpendControls(false);
      registerSpendPolicyHook(client, control, { jobScope: () => scope });
      const signer = { calls: 0 };
      client.register(CAIP2_BASE, {
        scheme: "exact",
        async createPaymentPayload() {
          signer.calls += 1;
          return { x402Version: 2, payload: {} };
        },
      });
      const poll = async (amount: string, payTo = payee) => {
        scope.jobPoll = true;
        try {
          return await payment(client, amount, payTo);
        } finally {
          scope.jobPoll = false;
        }
      };
      return { control, scope, client, signer, poll };
    }

    it("does not count polls covered by the submit against the windows", async () => {
      // A slow media job polls every ~3s for up to ~5min. Each poll gets its own
      // 402 and its own signature; counting every one drained the window and
      // refused the poll that would have collected an already-paid job.
      const { control, client, signer, poll } = setup();
      // The submit is the one billable signature: $0.01 of the $0.025 window.
      await payment(client, "10000", payee);
      expect(control.getSpending("hourly")).toBe(0.01);

      // Three polls would have pushed hourly spend to $0.04 and been refused.
      for (let i = 0; i < 3; i += 1) await poll("10000");
      expect(signer.calls).toBe(4);
      expect(control.getSpending("hourly")).toBe(0.01);
      expect(control.getHistory()).toHaveLength(1);

      // The window still governs real spend: a $0.03 billable quote does not
      // fit the $0.015 that remains and is refused before signing.
      await expect(payment(client, "30000", payee)).rejects.toThrow(/Payment creation aborted/);
      expect(signer.calls).toBe(4);
    });

    it("checks and counts a poll that asks for more than its submit", async () => {
      // Exempting every poll let a poll quote any amount past the windows:
      // the wallet would sign $1000 while history recorded only the submit.
      const { control, client, signer, poll } = setup();
      await payment(client, "10000", payee);
      await expect(poll("1000000000")).rejects.toThrow(/Payment creation aborted/);
      expect(signer.calls).toBe(1);

      // A larger poll that does fit the window is signed and counted, so the
      // windows hold every signature the job's submit did not cover.
      await poll("12000");
      expect(signer.calls).toBe(2);
      expect(control.getSpending("hourly")).toBeCloseTo(0.022, 6);
    });

    it("checks and counts a poll to another payee, network or asset", async () => {
      const { control, client, signer, poll } = setup(0.015);
      await payment(client, "10000", payee);
      // Same amount, different payee: not the job's terms, so the window
      // applies, and $0.01 more does not fit the $0.005 that remains.
      await expect(poll("10000", other)).rejects.toThrow(/Payment creation aborted/);
      expect(signer.calls).toBe(1);
      expect(control.getSpending("hourly")).toBe(0.01);
    });

    it("counts polls that have no counted submit to ride on", async () => {
      const { control, signer, poll } = setup();
      await poll("10000");
      await poll("10000");
      expect(signer.calls).toBe(2);
      expect(control.getSpending("hourly")).toBe(0.02);
      await expect(poll("10000")).rejects.toThrow(/Payment creation aborted/);
    });

    it("still applies the counterparty lists and per-request cap to a covered poll", async () => {
      const { control, client, signer, poll } = setup();
      await payment(client, "10000", payee);
      // The payee is blocked after the submit signed: the covered poll is
      // refused, not waved through on the strength of the submit.
      control.setPolicy("blockedPayees", [payee]);
      await expect(poll("10000")).rejects.toThrow(/Payment creation aborted/);
      control.clearPolicy("blockedPayees");

      control.setLimit("perRequest", 0.005);
      await expect(poll("10000")).rejects.toThrow(/Payment creation aborted/);
      expect(signer.calls).toBe(1);
    });

    it("gives polls no exemption from a submit the windows did not count", async () => {
      // No aggregate window when the submit signed: nothing was recorded, so a
      // window set afterwards must govern the job's polls in full.
      const { control, client, signer, poll } = setup();
      control.clearLimit("hourly");
      await payment(client, "10000", payee);
      control.setLimit("hourly", 0.005);
      await expect(poll("10000")).rejects.toThrow(/Payment creation aborted/);
      expect(signer.calls).toBe(1);
    });

    it("gives polls no exemption from a submit whose reservation expired", async () => {
      let now = 1_000_000;
      const control = new SpendControl({
        storage: new InMemorySpendControlStorage(),
        now: () => now,
      });
      control.setLimit("hourly", 0.015);
      const scope: JobPollScope = {};
      const client = new x402Client().setSpendControls(false);
      registerSpendPolicyHook(client, control, { jobScope: () => scope });
      // The signer outlives the reservation, and another payment's window read
      // expires it, so the signature settles nothing.
      client.register(CAIP2_BASE, {
        scheme: "exact",
        async createPaymentPayload() {
          now += 3 * 60 * 1000;
          control.getSpending("hourly");
          return { x402Version: 2, payload: {} };
        },
      });
      await payment(client, "10000", payee);
      expect(control.getHistory()).toHaveLength(0);
      expect(scope.countedTerms).toBeUndefined();
    });

    it("clears the terms when a later uncounted signature replaces the submit", async () => {
      const { control, client, scope } = setup();
      await payment(client, "10000", payee);
      expect(scope.countedTerms?.amountMicros).toBe(10000n);
      control.clearLimit("hourly");
      await payment(client, "10000", payee);
      expect(scope.countedTerms).toBeUndefined();
    });

    it("does not let a poll become the terms later polls are measured against", async () => {
      const { control, client, scope, poll } = setup(1);
      await payment(client, "10000", payee);
      // An uncovered (larger) poll is counted, but the job's terms stay the submit's.
      await poll("20000");
      expect(scope.countedTerms?.amountMicros).toBe(10000n);
      await poll("20000");
      expect(control.getSpending("hourly")).toBeCloseTo(0.05, 6);
    });
  });
});

describe("in-flight reservations under a live (non-frozen) clock", () => {
  // Every other test in this file injects a FROZEN clock (`now: () => clock`, see
  // createControl above): both clock reads inside a single check() return the same
  // value, so a reservation is always counted and the race below cannot surface.
  // Production uses Date.now(), which advances — when a millisecond ticks between
  // the `now` check() captures at its top and the second `this.now()` the window
  // helper used to read, the hourly/daily window silently dropped the pending
  // total. This live clock (each read 1ms later) models that sub-ms advance so the
  // concurrent-overspend path is actually exercised.
  const liveClock = (startMs = 1_000_000_000_000) => {
    let t = startMs;
    return () => (t += 1);
  };

  it("counts an in-flight reservation against the hourly window while the clock advances mid-check", () => {
    const control = new SpendControl({
      storage: new InMemorySpendControlStorage(),
      now: liveClock(),
    });
    control.setLimit("hourly", 1.0);

    // Payment A is signed-in-flight: it cleared check() and reserved its cost but
    // has not settled yet.
    control.reserve(0.8);

    // Payment B arrives concurrently. A's live $0.80 hold plus B's $0.80 is $1.60,
    // over the $1.00/hr cap — B must be refused, or the two together overspend.
    const result = control.check(0.8, {});
    expect(result.allowed).toBe(false);
    expect(result.blockedBy).toBe("hourly");
  });

  it("counts an in-flight reservation against the daily window while the clock advances mid-check", () => {
    const control = new SpendControl({
      storage: new InMemorySpendControlStorage(),
      now: liveClock(),
    });
    control.setLimit("daily", 1.0);
    control.reserve(0.8);

    const result = control.check(0.8, {});
    expect(result.allowed).toBe(false);
    expect(result.blockedBy).toBe("daily");
  });
});

describe("formatDuration", () => {
  it("formats seconds", () => {
    expect(formatDuration(30)).toBe("30s");
  });

  it("formats minutes", () => {
    expect(formatDuration(120)).toBe("2 min");
    expect(formatDuration(90)).toBe("2 min");
  });

  it("formats hours and minutes", () => {
    expect(formatDuration(3660)).toBe("1h 1m");
    expect(formatDuration(7200)).toBe("2h");
  });
});

describe("process-wide shared instance", () => {
  it("keeps the ledger on process, so a second module copy resolves the same one", () => {
    const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
    setSharedSpendControl(control);
    // Pins WHERE the instance lives rather than simulating a dual load: a
    // second copy of this module reads the same process slot, which is what
    // makes the ledger process-wide instead of module-wide.
    const host = process as NodeJS.Process & {
      __clawrouterSharedSpendControl?: SpendControl;
    };
    expect(host.__clawrouterSharedSpendControl).toBe(control);
    expect(getSharedSpendControl()).toBe(control);
  });

  it("hands every surface the same instance", () => {
    const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
    setSharedSpendControl(control);

    expect(getSharedSpendControl()).toBe(control);
    expect(getSharedSpendControl()).toBe(getSharedSpendControl());
  });

  it("a restart sees history from every surface because both recorded on ONE instance", () => {
    const storage = new InMemorySpendControlStorage();
    const clock = Date.now();
    setSharedSpendControl(new SpendControl({ storage, now: () => clock }));

    // The proxy's x402 hook settles with "x402 payment"; signUnderSpendPolicy
    // with "polymarket order". Both must land on the same instance.
    const control = getSharedSpendControl();
    control.settleReservation(control.reserve(2), { action: "x402 payment" });
    control.settleReservation(control.reserve(25), { action: "polymarket order" });
    expect(control.getSpending("hourly")).toBeCloseTo(27);

    // Restart: a fresh instance must see BOTH records — the old per-surface
    // shape last-writer-won the file and dropped the other surface's history.
    const restarted = new SpendControl({ storage, now: () => clock });
    expect(restarted.getSpending("hourly")).toBeCloseTo(27);
    const actions = restarted.getHistory().map((r) => r.action);
    expect(actions).toContain("x402 payment");
    expect(actions).toContain("polymarket order");
  });
});

// The singleton is process state; leave a fresh in-memory one behind so no
// test in this file can see another's instance.
afterEach(() => {
  setSharedSpendControl(new SpendControl({ storage: new InMemorySpendControlStorage() }));
});

describe("reloadLimits (in-process proxy restart)", () => {
  it("adopts an on-disk edit and keeps this instance's history and windows", () => {
    const storage = new InMemorySpendControlStorage();
    const clock = Date.now();
    const live = new SpendControl({ storage, now: () => clock });
    live.record(2, { action: "x402 payment" });

    // A CLI in another process (or a hand-edit) lands a new cap on disk.
    new SpendControl({ storage, now: () => clock }).setLimit("hourly", 5);
    expect(live.getLimits().hourly).toBeUndefined();

    live.reloadLimits();

    expect(live.getLimits().hourly).toBe(5);
    expect(live.getSpending("hourly")).toBeCloseTo(2);
    expect(live.check(4).allowed).toBe(false); // 2 recorded + 4 > 5: the window survived
  });

  it("a write after reloadLimits uses the reloaded state as its compare-and-swap baseline", () => {
    const storage = new InMemorySpendControlStorage();
    const live = new SpendControl({ storage });
    new SpendControl({ storage }).setLimit("hourly", 5); // lands behind live's back
    live.reloadLimits();

    // Without refreshing the baseline this would be refused as a conflict:
    // live's last-read limits would still be {} while disk holds {hourly:5}.
    expect(() => live.setLimit("daily", 2)).not.toThrow();
    expect(storage.load()?.limits).toEqual({ hourly: 5, daily: 2 });
  });

  it("keeps enforcing limits when an unreadable file makes load() return null", () => {
    let torn = false;
    class TornStorage extends InMemorySpendControlStorage {
      override load() {
        // What FileSpendControlStorage does for a JSON-parse or read error.
        if (torn) throw new UnreadableSpendPolicyError(new Error("Unexpected end of JSON input"));
        return super.load();
      }
    }
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const live = new SpendControl({ storage: new TornStorage() });
    live.setLimit("daily", 1);
    expect(live.check(5).allowed).toBe(false);

    torn = true;
    live.reloadLimits();
    // A torn file must not widen what the agent may pay. Before this fix the
    // reload reset limits to {} and the over-cap payment was allowed.
    expect(live.check(5).allowed).toBe(false);
    errors.mockRestore();
  });

  it("fails closed on a malformed file and recovers once it is repaired", () => {
    let broken = false;
    class FlakyStorage extends InMemorySpendControlStorage {
      override load() {
        if (broken) throw new MalformedSpendPolicyError("blockedPayees");
        return super.load();
      }
    }
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const live = new SpendControl({ storage: new FlakyStorage() });
    expect(live.check(0.01).allowed).toBe(true);

    broken = true;
    live.reloadLimits();
    expect(live.check(0.01).allowed).toBe(false);
    expect(live.getPolicyFileError()).toMatch(/blockedPayees/);

    broken = false;
    live.reloadLimits();
    expect(live.check(0.01).allowed).toBe(true);
    expect(live.getPolicyFileError()).toBeUndefined();
    errors.mockRestore();
  });

  it("fails closed and records policy file error when constructor encounters an unreadable policy file", () => {
    class AlwaysTornStorage extends InMemorySpendControlStorage {
      override load() {
        throw new UnreadableSpendPolicyError(new Error("EACCES: permission denied"));
        return super.load();
      }
    }
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const control = new SpendControl({ storage: new AlwaysTornStorage() });
    expect(control.getPolicyFileError()).toMatch(/EACCES: permission denied/);
    const result = control.check(0.01);
    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/Spend policy is unreadable, refusing all payments/);
    const amountResult = control.checkAmount(0.01);
    expect(amountResult.allowed).toBe(false);
    expect(amountResult.reason).toMatch(/Spend policy is unreadable, refusing all payments/);
    errors.mockRestore();
  });

  it("restores persisted history when recovering from an initial load failure via reloadLimits", () => {
    let broken = true;
    const now = Date.now();
    class RecoveringStorage extends InMemorySpendControlStorage {
      override load() {
        if (broken) {
          throw new UnreadableSpendPolicyError(new Error("EACCES: permission denied"));
        }
        return {
          limits: { daily: 10 },
          history: [{ timestamp: now - 1000, amount: 9 }],
        };
      }
    }
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const control = new SpendControl({
      storage: new RecoveringStorage(),
      now: () => now,
    });
    // Initially broken: payments refused
    expect(control.check(2).allowed).toBe(false);

    // Operator fixes file permissions and reloads
    broken = false;
    control.reloadLimits();
    expect(control.getPolicyFileError()).toBeUndefined();

    // Restored history had 9 spent out of daily 10 limit: 2 more exceeds 10
    const checkResult = control.check(2);
    expect(checkResult.allowed).toBe(false);
    expect(checkResult.reason).toMatch(/Daily/i);

    // 1 more is within remaining limit (9 + 1 <= 10)
    expect(control.check(1).allowed).toBe(true);
    errors.mockRestore();
  });

  it("preserves in-memory live history across ordinary limit reloads", () => {
    const now = Date.now();
    class NormalStorage extends InMemorySpendControlStorage {
      override load() {
        return {
          limits: { daily: 10 },
          history: [],
        };
      }
    }
    const control = new SpendControl({
      storage: new NormalStorage(),
      now: () => now,
    });
    // Record a payment live in memory
    control.record(8);
    expect(control.check(3).allowed).toBe(false); // 8 + 3 = 11 > 10

    // Reload limits (e.g. disk file still has history: [])
    control.reloadLimits();

    // Live history in memory must be preserved, not wiped back to empty
    expect(control.check(3).allowed).toBe(false);
    expect(control.check(1).allowed).toBe(true);
  });

  it("FileSpendControlStorage distinguishes ENOENT from permission errors", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clawrouter-test-"));
    try {
      const nonExistentFile = path.join(tmpDir, "non-existent-spending.json");
      const storage = new FileSpendControlStorage(nonExistentFile);

      // Clean start: file does not exist -> load() returns null
      expect(storage.load()).toBeNull();

      // Create a policy file with invalid JSON
      const tornFile = path.join(tmpDir, "torn-spending.json");
      fs.writeFileSync(tornFile, '{"limits": {');
      const tornStorage = new FileSpendControlStorage(tornFile);
      expect(() => tornStorage.load()).toThrow(UnreadableSpendPolicyError);

      // Create a valid policy file
      const validFile = path.join(tmpDir, "valid-spending.json");
      fs.writeFileSync(validFile, JSON.stringify({ limits: { daily: 5 }, history: [] }));
      const validStorage = new FileSpendControlStorage(validFile);
      const loaded = validStorage.load();
      expect(loaded).not.toBeNull();
      expect(loaded?.limits.daily).toBe(5);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

/**
 * GHSA-9xv2-9567-rxrw: separate proxy processes on one wallet share one
 * spending.json. Each SpendControl below stands in for one process: its own
 * in-memory ledger and reservations, the same file underneath.
 */
describe("hourly/daily windows across processes sharing spending.json", () => {
  let dir: string | undefined;
  afterEach(() => {
    vi.restoreAllMocks();
    unlinkFault.before = undefined;
    unlinkFault.beforeLink = undefined;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function sharedFile(limits: { hourly?: number; daily?: number }) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawrouter-xproc-"));
    const file = path.join(dir, "spending.json");
    fs.writeFileSync(file, JSON.stringify({ limits, history: [] }));
    const proc = () => new SpendControl({ storage: new FileSpendControlStorage(file) });
    const stored = () =>
      (JSON.parse(fs.readFileSync(file, "utf8")) as { history: { amount: number }[] }).history;
    return { proc, stored };
  }

  it("a process started before another one paid still sees that payment", () => {
    const { proc, stored } = sharedFile({ hourly: 1 });
    const [a, b, c, d] = [proc(), proc(), proc(), proc()];

    expect(a.check(0.6).allowed).toBe(true);
    a.record(0.6);

    // The report's fan-out: B, C and D were all started before A paid.
    for (const p of [b, c, d]) {
      const result = p.check(0.6);
      expect(result.allowed).toBe(false);
      expect(result.blockedBy).toBe("hourly");
    }
    expect(stored().map((r) => r.amount)).toEqual([0.6]);
  });

  it("each process's spend survives the other's write", () => {
    const { proc, stored } = sharedFile({ daily: 10 });
    const a = proc();
    const b = proc();

    a.record(0.25);
    b.record(0.5); // used to replace the file with B's ledger alone
    a.record(0.125);

    // Same-millisecond records have no meaningful order; compare as a set.
    expect(
      stored()
        .map((r) => r.amount)
        .sort(),
    ).toEqual([0.125, 0.25, 0.5]);
    expect(a.getSpending("daily")).toBeCloseTo(0.875);
    b.check(0); // a check re-reads the file
    expect(b.getSpending("daily")).toBeCloseTo(0.875);
  });

  it("a payment landing between another process's merge and write survives", () => {
    const { proc, stored } = sharedFile({ daily: 10 });
    const storage = new FileSpendControlStorage(path.join(dir!, "spending.json"));
    const a = new SpendControl({ storage });
    const b = proc();

    const load = storage.load.bind(storage);
    vi.spyOn(storage, "load").mockImplementationOnce(() => {
      const data = load();
      b.record(0.5);
      return data;
    });
    a.record(0.25);

    expect(
      stored()
        .map((r) => r.amount)
        .sort(),
    ).toEqual([0.25, 0.5]);
  });

  it("a lock left by a process that exited is taken over", () => {
    const { proc, stored } = sharedFile({ daily: 10 });
    const lockFile = path.join(dir!, "spending.json.lock");
    const exited = spawnSync(process.execPath, ["-e", ""]).pid;
    fs.writeFileSync(lockFile, `${exited}:0:${randomUUID()}`);

    proc().record(0.25);

    expect(stored().map((r) => r.amount)).toEqual([0.25]);
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  it("a lock held by a live process is never taken from it", { timeout: 15_000 }, () => {
    const { proc, stored } = sharedFile({ daily: 10 });
    const lockFile = path.join(dir!, "spending.json.lock");
    const live = `${process.ppid}:0:${randomUUID()}`;
    fs.writeFileSync(lockFile, live);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = proc();

    a.record(0.25); // waits, then skips the write rather than take the lock
    expect(fs.readFileSync(lockFile, "utf8")).toBe(live);
    expect(stored()).toEqual([]);
    expect(errors).toHaveBeenCalled();

    fs.unlinkSync(lockFile);
    a.record(0.5);
    expect(
      stored()
        .map((r) => r.amount)
        .sort(),
    ).toEqual([0.25, 0.5]);
  });

  it("a dead owner's lock stays while another waiter reclaims it", { timeout: 15_000 }, () => {
    const { proc, stored } = sharedFile({ daily: 10 });
    const lockFile = path.join(dir!, "spending.json.lock");
    const exited = spawnSync(process.execPath, ["-e", ""]).pid;
    const staleToken = randomUUID();
    const stale = `${exited}:0:${staleToken}`;
    fs.writeFileSync(lockFile, stale);
    fs.writeFileSync(`${lockFile}.reclaim-${staleToken}`, `${process.ppid}:0:${randomUUID()}`);
    vi.spyOn(console, "error").mockImplementation(() => {});

    proc().record(0.25);

    expect(fs.readFileSync(lockFile, "utf8")).toBe(stale);
    expect(stored()).toEqual([]);
  });

  it("a reclaimer that died mid-reclaim does not block the next one", () => {
    const { proc, stored } = sharedFile({ daily: 10 });
    const lockFile = path.join(dir!, "spending.json.lock");
    const exited = spawnSync(process.execPath, ["-e", ""]).pid;
    const staleToken = randomUUID();
    fs.writeFileSync(lockFile, `${exited}:0:${staleToken}`);
    const deadGuard = `${lockFile}.reclaim-${staleToken}`;
    fs.writeFileSync(deadGuard, `${exited}:0:${randomUUID()}`);

    proc().record(0.25);

    expect(stored().map((r) => r.amount)).toEqual([0.25]);
    expect(fs.existsSync(lockFile)).toBe(false);
    expect(fs.existsSync(deadGuard)).toBe(false);
  });

  it("a dead reclaimer's guard stays while the next one works", { timeout: 15_000 }, () => {
    const { proc, stored } = sharedFile({ daily: 10 });
    const lockFile = path.join(dir!, "spending.json.lock");
    const exited = spawnSync(process.execPath, ["-e", ""]).pid;
    const staleToken = randomUUID();
    const deadGuardToken = randomUUID();
    const stale = `${exited}:0:${staleToken}`;
    const deadGuard = `${lockFile}.reclaim-${staleToken}`;
    const deadGuardLine = `${exited}:0:${deadGuardToken}`;
    fs.writeFileSync(lockFile, stale);
    fs.writeFileSync(deadGuard, deadGuardLine);
    // A live waiter already holds the turn after the dead reclaimer.
    fs.writeFileSync(`${lockFile}.reclaim-${deadGuardToken}`, `${process.ppid}:0:${randomUUID()}`);
    vi.spyOn(console, "error").mockImplementation(() => {});

    proc().record(0.25);

    expect(fs.readFileSync(lockFile, "utf8")).toBe(stale);
    expect(fs.readFileSync(deadGuard, "utf8")).toBe(deadGuardLine);
    expect(stored()).toEqual([]);
  });

  it("a dead reclaimer's guard stays until the stale lock is really gone", () => {
    const { proc, stored } = sharedFile({ daily: 10 });
    const lockFile = path.join(dir!, "spending.json.lock");
    const exited = spawnSync(process.execPath, ["-e", ""]).pid;
    const staleToken = randomUUID();
    const deadGuard = `${lockFile}.reclaim-${staleToken}`;
    const deadGuardLine = `${exited}:0:${randomUUID()}`;
    fs.writeFileSync(lockFile, `${exited}:0:${staleToken}`);
    fs.writeFileSync(deadGuard, deadGuardLine);
    // The first removal of the stale lock fails. Until a later one succeeds,
    // the dead guard must stay exactly as it was: were it removed, a second
    // reclaimer could take a fresh guard by that name and race the first.
    const guardAtUnlink: (string | undefined)[] = [];
    unlinkFault.before = (file) => {
      if (file !== lockFile) return;
      guardAtUnlink.push(fs.existsSync(deadGuard) ? fs.readFileSync(deadGuard, "utf8") : undefined);
      if (guardAtUnlink.length === 1) {
        throw Object.assign(new Error("EPERM: injected"), { code: "EPERM" });
      }
    };

    proc().record(0.25);

    expect(guardAtUnlink.slice(0, 2)).toEqual([deadGuardLine, deadGuardLine]);
    expect(stored().map((r) => r.amount)).toEqual([0.25]);
    expect(fs.existsSync(lockFile)).toBe(false);
    expect(fs.existsSync(deadGuard)).toBe(false);
  });

  it(
    "reclaimers overlapping a failed removal leave a new writer's lock alone",
    { timeout: 30_000 },
    () => {
      const { proc, stored } = sharedFile({ daily: 10 });
      const lockFile = path.join(dir!, "spending.json.lock");
      const exited = spawnSync(process.execPath, ["-e", ""]).pid;
      const staleToken = randomUUID();
      const deadGuardToken = randomUUID();
      const stale = `${exited}:0:${staleToken}`;
      fs.writeFileSync(lockFile, stale);
      fs.writeFileSync(`${lockFile}.reclaim-${staleToken}`, `${exited}:0:${deadGuardToken}`);
      // A takes its turn through the guard named after the dead reclaimer.
      const turnGuard = `${lockFile}.reclaim-${deadGuardToken}`;
      const newWriter = `${process.ppid}:0:${randomUUID()}`;
      const a = proc();
      const b = proc();
      vi.spyOn(console, "error").mockImplementation(() => {});

      let lockUnlinks = 0;
      let lockDuringOverlap: string | undefined;
      unlinkFault.before = (file) => {
        if (file === lockFile) {
          lockUnlinks += 1;
          // A's removal of the stale lock fails.
          if (lockUnlinks === 1) {
            throw Object.assign(new Error("EPERM: injected"), { code: "EPERM" });
          }
          return;
        }
        if (file !== turnGuard || lockDuringOverlap !== undefined) return;
        // A has failed and is about to clean up its guard. B reclaims the same
        // stale lock meanwhile, then a new writer owns the path before A goes on.
        lockDuringOverlap = fs.readFileSync(lockFile, "utf8");
        b.record(0.5);
        fs.writeFileSync(lockFile, newWriter);
      };

      a.record(0.25);
      b.record(0.125);

      expect(lockDuringOverlap).toBe(stale);
      expect(fs.readFileSync(lockFile, "utf8")).toBe(newWriter);
      const amounts = stored().map((r) => r.amount);
      expect(amounts).not.toContain(0.25);
      expect(amounts).not.toContain(0.125);
    },
  );

  it("a policy write is refused when no lock can be created", () => {
    const { proc, stored } = sharedFile({ daily: 10 });
    const file = path.join(dir!, "spending.json");
    const lockFile = `${file}.lock`;
    unlinkFault.beforeLink = (target) => {
      if (target === lockFile) throw Object.assign(new Error("EPERM: injected"), { code: "EPERM" });
    };
    const a = proc();
    const storedDaily = () =>
      (JSON.parse(fs.readFileSync(file, "utf8")) as { limits: { daily?: number } }).limits.daily;

    expect(() => a.setLimit("daily", 1)).toThrow(SpendFileBusyError);
    expect(a.getLimits().daily).toBe(10);
    expect(storedDaily()).toBe(10);

    // Recorded spend is still written: dropping it would reopen the window.
    a.record(0.25);
    expect(stored().map((r) => r.amount)).toEqual([0.25]);
  });

  it("a stale lock that cannot be removed ends in a skipped write",{ timeout: 15_000 }, () => {
    const { proc, stored } = sharedFile({ daily: 10 });
    const lockFile = path.join(dir!, "spending.json.lock");
    const exited = spawnSync(process.execPath, ["-e", ""]).pid;
    const stale = `${exited}:0:${randomUUID()}`;
    fs.writeFileSync(lockFile, stale);
    unlinkFault.before = (file) => {
      if (file === lockFile) throw Object.assign(new Error("EPERM: injected"), { code: "EPERM" });
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    proc().record(0.25); // returns after the bounded wait instead of looping

    expect(fs.readFileSync(lockFile, "utf8")).toBe(stale);
    expect(stored()).toEqual([]);
    expect(errors).toHaveBeenCalled();
  });

  it("a policy write that cannot take the lock changes nothing", { timeout: 15_000 }, () => {
    const { proc } = sharedFile({ daily: 10 });
    const file = path.join(dir!, "spending.json");
    const lockFile = `${file}.lock`;
    fs.writeFileSync(lockFile, `${process.ppid}:0:${randomUUID()}`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const a = proc();
    const storedDaily = () =>
      (JSON.parse(fs.readFileSync(file, "utf8")) as { limits: { daily?: number } }).limits.daily;

    expect(() => a.setLimit("daily", 1)).toThrow(SpendFileBusyError);
    expect(a.getLimits().daily).toBe(10);
    expect(storedDaily()).toBe(10);

    // Once the lock is free, the same edit lands without a false conflict.
    fs.unlinkSync(lockFile);
    a.setLimit("daily", 1);
    expect(storedDaily()).toBe(1);
  });

  it("records written before ids existed merge without double-counting", () => {
    const { proc, stored } = sharedFile({ hourly: 1 });
    const legacy = { timestamp: Date.now() - 1000, amount: 0.3 };
    const file = path.join(dir!, "spending.json");
    fs.writeFileSync(file, JSON.stringify({ limits: { hourly: 1 }, history: [legacy] }));

    const a = proc();
    a.record(0.2);
    a.check(0);
    expect(stored().map((r) => r.amount)).toEqual([0.3, 0.2]);
    expect(a.getSpending("hourly")).toBeCloseTo(0.5);
  });

  it("identical legacy records in one ledger stay separate payments", () => {
    const { proc, stored } = sharedFile({ hourly: 1 });
    const legacy = { timestamp: Date.now() - 1000, amount: 0.3 };
    const file = path.join(dir!, "spending.json");
    fs.writeFileSync(file, JSON.stringify({ limits: { hourly: 1 }, history: [legacy, legacy] }));

    const a = proc();
    // $0.60 already spent: $0.50 more would pass the $1 cap.
    expect(a.check(0.5).allowed).toBe(false);
    a.record(0.1);
    expect(stored().map((r) => r.amount)).toEqual([0.3, 0.3, 0.1]);
    expect(a.getSpending("hourly")).toBeCloseTo(0.7);
  });
});

describe("allowedNetworks matches the Solana id live quotes carry", () => {
  // Live gateways and @x402/svm send the 32-character genesis prefix. The
  // constant used to be the full hash, so allowlisting Solana refused every
  // Solana payment.
  const LIVE_SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
  const FULL_SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

  it("CAIP2_SOLANA_MAINNET is the spelling quotes carry", () => {
    expect(CAIP2_SOLANA_MAINNET).toBe(LIVE_SOLANA);
  });

  it.each([LIVE_SOLANA, FULL_SOLANA])(
    "an allowlist written as %s lets a live quote through",
    (entry) => {
      const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
      control.setPolicy("allowedNetworks", [entry]);
      expect(control.check(0.01, { network: LIVE_SOLANA }).allowed).toBe(true);
      expect(control.check(0.01, { network: FULL_SOLANA }).allowed).toBe(true);
      expect(control.check(0.01, { network: "eip155:8453" }).allowed).toBe(false);
    },
  );
});

describe("allowedNetworks from a storage that does not normalize", () => {
  it("a full Solana id saved straight into storage still matches a live quote", () => {
    const storage = new InMemorySpendControlStorage();
    storage.save({
      limits: { allowedNetworks: ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"] },
      history: [],
    });
    const control = new SpendControl({ storage });
    expect(
      control.check(0.01, { network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }).allowed,
    ).toBe(true);
    expect(control.check(0.01, { network: "eip155:8453" }).allowed).toBe(false);
  });
});
