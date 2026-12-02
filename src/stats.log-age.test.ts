import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

/**
 * The logger writes one usage file per UTC day, and only on days with a request.
 * The stats windows used to take the newest N files, so a router that sat idle
 * showed old files as "last 24h" (doctor) or "last 7 days" (/stats, logs).
 */
describe("usage log age window", () => {
  let home: string;
  let logs: string;

  const entry = (model: string, day: string) =>
    JSON.stringify({
      timestamp: `${day}T12:00:00.000Z`,
      model,
      tier: "CHEAP",
      cost: 0.01,
      baselineCost: 0.02,
      savings: 0.5,
      latencyMs: 100,
    });

  const addLog = (day: string, model: string) =>
    writeFile(join(logs, `usage-${day}.jsonl`), entry(model, day));

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-30T09:00:00.000Z"));
    home = await mkdtemp(join(tmpdir(), "clawrouter-log-age-"));
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => home };
    });
    logs = join(home, ".openclaw", "blockrun", "logs");
    await mkdir(logs, { recursive: true });
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.doUnmock("node:os");
    await rm(home, { recursive: true, force: true });
  });

  it("does not count a weeks-old file as the last day", async () => {
    await addLog("2026-11-05", "old-model");
    const { getStats, formatRecentLogs } = await import("./stats.js");

    const stats = await getStats(1);
    expect(stats.totalRequests).toBe(0);
    expect(stats.period).toBe("last 24 hours");

    const out = await formatRecentLogs(1);
    expect(out).toContain("No requests found");
    expect(out).not.toContain("old-model");
  });

  it("skips files older than the window even when fewer than N files exist", async () => {
    await addLog("2026-10-01", "ancient-model");
    await addLog("2026-11-20", "stale-model");
    await addLog("2026-11-29", "recent-model");
    const { getStats } = await import("./stats.js");

    const stats = await getStats(7);
    expect(Object.keys(stats.byModel)).toEqual(["recent-model"]);
    expect(stats.totalRequests).toBe(1);
  });

  it("keeps yesterday's file for the last day when today has no file yet, and the file at the window edge", async () => {
    await addLog("2026-11-29", "yesterday-model");
    await addLog("2026-11-23", "edge-model");
    const { getStats } = await import("./stats.js");

    expect(Object.keys((await getStats(1)).byModel)).toEqual(["yesterday-model"]);
    expect(Object.keys((await getStats(7)).byModel).sort()).toEqual([
      "edge-model",
      "yesterday-model",
    ]);
  });

  // A rolling window of N days spans N+1 UTC dates: the boundary file holds
  // requests on both sides of it, so the cut is by entry timestamp.
  const at = (model: string, iso: string) =>
    JSON.stringify({
      timestamp: iso,
      model,
      tier: "CHEAP",
      cost: 0.01,
      baselineCost: 0.02,
      savings: 0.5,
      latencyMs: 100,
    });
  const addEntries = (day: string, ...lines: string[]) =>
    writeFile(join(logs, `usage-${day}.jsonl`), lines.join("\n"));

  it("counts every request in the last 24 hours across the date boundary", async () => {
    // now = 2026-11-30T09:00Z: both requests are inside the last 24 hours.
    await addEntries("2026-11-29", at("late-yesterday", "2026-11-29T10:00:00.000Z"));
    await addEntries("2026-11-30", at("early-today", "2026-11-30T08:00:00.000Z"));
    const { getStats, formatRecentLogs } = await import("./stats.js");

    const stats = await getStats(1);
    expect(stats.totalRequests).toBe(2);
    expect(Object.keys(stats.byModel).sort()).toEqual(["early-today", "late-yesterday"]);
    const out = await formatRecentLogs(1);
    expect(out).toContain("late-yesterday");
    expect(out).toContain("early-today");
  });

  it("leaves out requests in the boundary file that are older than the window", async () => {
    await addEntries(
      "2026-11-29",
      at("too-old", "2026-11-29T08:59:59.000Z"),
      at("inside", "2026-11-29T09:00:01.000Z"),
    );
    const { getStats, formatRecentLogs } = await import("./stats.js");

    const stats = await getStats(1);
    expect(Object.keys(stats.byModel)).toEqual(["inside"]);
    expect(stats.totalRequests).toBe(1);
    const out = await formatRecentLogs(1);
    expect(out).toContain("inside");
    expect(out).not.toContain("too-old");
  });

  it("leaves out entries stamped in the future or with no readable time", async () => {
    await addEntries(
      "2026-11-30",
      at("ok", "2026-11-30T08:00:00.000Z"),
      at("future", "2026-11-30T10:00:00.000Z"),
      at("garbled", "not-a-time"),
    );
    const { getStats, formatRecentLogs } = await import("./stats.js");

    expect(Object.keys((await getStats(1)).byModel)).toEqual(["ok"]);
    const out = await formatRecentLogs(1);
    expect(out).not.toContain("future");
    expect(out).not.toContain("garbled");
  });

  it("applies the same rolling cut to a multi-day window", async () => {
    await addEntries(
      "2026-11-28",
      at("outside-2d", "2026-11-28T08:00:00.000Z"),
      at("inside-2d", "2026-11-28T10:00:00.000Z"),
    );
    await addEntries("2026-11-29", at("b-model", "2026-11-29T12:00:00.000Z"));
    await addEntries("2026-11-30", at("c-model", "2026-11-30T08:00:00.000Z"));
    const { getStats } = await import("./stats.js");

    expect(Object.keys((await getStats(2)).byModel).sort()).toEqual([
      "b-model",
      "c-model",
      "inside-2d",
    ]);
  });
});
