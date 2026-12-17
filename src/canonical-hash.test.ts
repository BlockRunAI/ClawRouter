import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import {
  computeSharedRequestKeys,
  hashCanonicalForCache,
  hashCanonicalForDedup,
} from "./canonical-hash.js";
import { RequestDeduplicator } from "./dedup.js";
import { ResponseCache } from "./response-cache.js";
import { TIMESTAMP_PATTERN, stripLeadingTextBlockTimestamp } from "./timestamp-strip.js";

/**
 * Unmodified reference implementations mirroring the pre-optimization logic,
 * used to verify 100% bit-for-bit SHA-256 parity across edge cases.
 */
function refCanonicalize(obj: unknown): unknown {
  if (obj === null || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) return obj.map(refCanonicalize);
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    sorted[key] = refCanonicalize((obj as Record<string, unknown>)[key]);
  }
  return sorted;
}

function refCacheKey(body: Buffer | string): string {
  try {
    const parsed = JSON.parse(typeof body === "string" ? body : body.toString());
    const normalized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (["user", "request_id", "x-request-id"].includes(key)) continue;
      if (key === "messages" && Array.isArray(value)) {
        normalized[key] = value.map((msg: unknown) => {
          if (typeof msg === "object" && msg !== null) {
            const m = msg as Record<string, unknown>;
            if (typeof m.content === "string") {
              return { ...m, content: m.content.replace(TIMESTAMP_PATTERN, "") };
            }
            if (Array.isArray(m.content)) {
              return { ...m, content: stripLeadingTextBlockTimestamp(m.content) };
            }
          }
          return msg;
        });
      } else {
        normalized[key] = value;
      }
    }
    const keyContent = JSON.stringify(refCanonicalize(normalized));
    return createHash("sha256").update(keyContent).digest("hex").slice(0, 32);
  } catch {
    const content = typeof body === "string" ? body : body.toString();
    return createHash("sha256").update(content).digest("hex").slice(0, 32);
  }
}

function refStripTimestamps(obj: unknown): unknown {
  if (obj === null || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) return obj.map(refStripTimestamps);
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    if (key === "content" && typeof value === "string") {
      result[key] = value.replace(TIMESTAMP_PATTERN, "");
    } else if (key === "content" && Array.isArray(value)) {
      result[key] = stripLeadingTextBlockTimestamp(value.map(refStripTimestamps));
    } else {
      result[key] = refStripTimestamps(value);
    }
  }
  return result;
}

function refDedupHash(body: Buffer): string {
  let content = body;
  try {
    const parsed = JSON.parse(body.toString());
    const canonical = refCanonicalize(refStripTimestamps(parsed));
    content = Buffer.from(JSON.stringify(canonical));
  } catch {
    // Raw bytes fallback
  }
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

describe("canonical-hash bit-exact differential parity", () => {
  const rawCases: Array<[string, string]> = [
    [
      "standard chat with timestamps and ignored top keys",
      JSON.stringify({
        user: "u-1",
        request_id: "req-1",
        "x-request-id": "x-req-1",
        model: "anthropic/claude-sonnet-4.6",
        temperature: 0.2,
        stream: false,
        messages: [
          { role: "system", content: "You are helpful." },
          { role: "user", content: "[Mon 2026-12-14 10:30 PST] hello world" },
        ],
      }),
    ],
    [
      "standard chat WITHOUT ignored top keys (shared single-digest path)",
      JSON.stringify({
        model: "openai/gpt-5.5",
        max_tokens: 512,
        messages: [
          { role: "user", content: "[Mon 2026-12-14 10:30 PST] hello" },
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: "https://example.invalid/a.png" } },
              { type: "text", text: "[Mon 2026-12-14 10:31 PST] first text block" },
              { type: "text", text: "[Tue 2026-12-15 09:15 UTC] second text block preserved" },
            ],
          },
        ],
      }),
    ],
    [
      "double consecutive timestamps (must strip exactly once, never twice)",
      JSON.stringify({
        model: "gpt-4",
        messages: [
          {
            role: "user",
            content: "[Mon 2024-01-15 10:30 PST] [Tue 2024-01-16 11:00 UTC] hello",
          },
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "[Mon 2024-01-15 10:30 PST] [Tue 2024-01-16 11:00 UTC] multimodal",
              },
            ],
          },
        ],
      }),
    ],
    [
      "nested content timestamp outside messages[i].content (extraContentFlag fallback)",
      JSON.stringify({
        model: "gpt-4",
        user: "u-2",
        metadata: { content: "[Mon 2024-01-15 10:30 PST] metadata content" },
        messages: [{ role: "user", content: "[Mon 2024-01-15 10:30 PST] user content" }],
      }),
    ],
    [
      "top-level content field with timestamp",
      JSON.stringify({
        model: "gpt-4",
        content: "[Mon 2024-01-15 10:30 PST] top-level content",
        messages: [{ role: "user", content: "hi" }],
      }),
    ],
    [
      "content block with nested content field containing timestamp",
      JSON.stringify({
        model: "gpt-4",
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "[Mon 2024-01-15 10:30 PST] outer",
                content: "[Tue 2024-01-16 09:00 UTC] inner",
              },
            ],
          },
        ],
      }),
    ],
    [
      "ignored top-level user object containing timestamped content",
      JSON.stringify({
        model: "gpt-4",
        user: { content: "[Mon 2024-01-15 10:30 PST] user bio" },
        messages: [{ role: "user", content: "hi" }],
      }),
    ],
    [
      "numeric array-index keys mixed with symbols and letters",
      JSON.stringify({
        "10": "ten",
        "2": "two",
        "0": "zero",
        "!": "bang",
        z: "zed",
        a: "alpha",
        user: "ignored",
        nested: { "100": 1, "20": 2, "3": 3, "!": 4, b: 5, a: 6 },
        messages: [],
      }),
    ],
    [
      "__proto__ and constructor keys (no prototype pollution)",
      '{"__proto__":{"polluted":true},"constructor":{"prototype":{"evil":true}},"model":"gpt-4","messages":[{"role":"user","content":"hi","__proto__":{"deep":1}}]}',
    ],
    [
      "array-form message element inside messages",
      JSON.stringify({
        model: "gpt-4",
        messages: [
          ["raw", "array", { content: "[Mon 2024-01-15 10:30 PST] nested" }],
          null,
          { role: "user", content: { content: "[Mon 2024-01-15 10:30 PST] obj-content" } },
        ],
      }),
    ],
    ["empty object", "{}"],
    ["single-key object", '{"a":1}'],
    ["root JSON null", "null"],
    ["root JSON number", "12345"],
    ["root JSON boolean", "true"],
    ["root JSON string", '"hello"'],
    ["root JSON array", '[1,{"b":2,"a":1}]'],
    ["invalid JSON", "not valid json {{{"],
    ["empty string", ""],
  ];

  it.each(rawCases)("matches reference hashes bit-for-bit: %s", (_name, raw) => {
    const buf = Buffer.from(raw);
    const expectedCache = refCacheKey(buf);
    const expectedDedup = refDedupHash(buf);

    expect(ResponseCache.generateKey(raw)).toBe(expectedCache);
    expect(ResponseCache.generateKey(buf)).toBe(expectedCache);
    expect(RequestDeduplicator.hash(buf)).toBe(expectedDedup);

    let parsed: unknown;
    let isValidJson = true;
    try {
      parsed = JSON.parse(raw);
    } catch {
      isValidJson = false;
    }

    if (isValidJson) {
      deepFreeze(parsed);

      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const sharedBoth = computeSharedRequestKeys(record, true);
        expect(sharedBoth.cacheKey).toBe(expectedCache);
        expect(sharedBoth.getDedupKey()).toBe(expectedDedup);
        // Repeated call to getDedupKey returns same memoized digest
        expect(sharedBoth.getDedupKey()).toBe(expectedDedup);

        const sharedDedupOnly = computeSharedRequestKeys(record, false);
        expect(sharedDedupOnly.cacheKey).toBeUndefined();
        expect(sharedDedupOnly.getDedupKey()).toBe(expectedDedup);
      }
    }
  });

  it("preserves raw binary Buffer fallback in RequestDeduplicator.hash for invalid UTF-8", () => {
    const invalidUtf8 = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28]);
    expect(RequestDeduplicator.hash(invalidUtf8)).toBe(refDedupHash(invalidUtf8));
  });

  it("hashCanonicalForCache throws on nullish values so callers trigger raw fallback", () => {
    expect(() => hashCanonicalForCache(null)).toThrow(TypeError);
    expect(() => hashCanonicalForCache(undefined)).toThrow(TypeError);
    expect(hashCanonicalForDedup(null)).toBe(refDedupHash(Buffer.from("null")));
  });
});

describe("ResponseCache.shouldCache and shouldCacheParsed edge cases", () => {
  it("detects unicode-escaped cache and no_cache keys despite fast pre-scan", () => {
    const cache = new ResponseCache();
    expect(cache.shouldCache('{"model":"gpt-4","\\u0063ache":false}')).toBe(false);
    expect(cache.shouldCache(Buffer.from('{"model":"gpt-4","\\u0063ache":false}'))).toBe(false);
    expect(cache.shouldCache('{"model":"gpt-4","no_\\u0063ache":true}')).toBe(false);
    expect(cache.shouldCache('{"model":"gpt-4","\\u0063ache":true}')).toBe(true);
  });

  it("returns true for prose containing the word cache without false rejections", () => {
    const cache = new ResponseCache();
    const body = Buffer.from(
      JSON.stringify({
        model: "gpt-4",
        messages: [{ role: "user", content: "Explain response cache and cache-control headers" }],
      }),
    );
    expect(cache.shouldCache(body)).toBe(true);
    expect(cache.shouldCacheParsed(JSON.parse(body.toString()))).toBe(true);
  });

  it("matches shouldCache and shouldCacheParsed across headers and body values", () => {
    const cache = new ResponseCache();
    const samples: Array<[string, Record<string, string> | undefined, boolean]> = [
      ['{"model":"gpt-4"}', undefined, true],
      ['{"model":"gpt-4","cache":false}', undefined, false],
      ['{"model":"gpt-4","no_cache":true}', undefined, false],
      ['{"model":"gpt-4"}', { "cache-control": "no-store" }, false],
      ['{"model":"gpt-4"}', { "cache-control": "NO-CACHE" }, false],
      ['{"model":"gpt-4"}', { "cache-control": "max-age=60" }, true],
      ["null", undefined, true],
      ["123", undefined, true],
    ];
    for (const [raw, headers, expected] of samples) {
      expect(cache.shouldCache(raw, headers)).toBe(expected);
      expect(cache.shouldCache(Buffer.from(raw), headers)).toBe(expected);
      expect(cache.shouldCacheParsed(JSON.parse(raw), headers)).toBe(expected);
    }
  });
});

describe("ResponseCache min-heap eviction regressions", () => {
  const mkResp = (label: string) => ({
    body: Buffer.from(label),
    status: 200,
    headers: {},
    model: "gpt-4",
  });

  it("evicts equal-TTL entries in deterministic FIFO insertion order", () => {
    vi.useFakeTimers();
    try {
      const cache = new ResponseCache({ maxSize: 3, defaultTTL: 600 });
      cache.set("k1", mkResp("1"));
      cache.set("k2", mkResp("2"));
      cache.set("k3", mkResp("3"));
      // All three share the exact same expiresAt; adding k4 must evict k1 first.
      cache.set("k4", mkResp("4"));

      expect(cache.get("k1")).toBeUndefined();
      expect(cache.get("k2")?.body.toString()).toBe("2");
      expect(cache.get("k3")?.body.toString()).toBe("3");
      expect(cache.get("k4")?.body.toString()).toBe("4");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not evict a live key due to a stale heap node from a TTL upgrade", () => {
    vi.useFakeTimers();
    try {
      const cache = new ResponseCache({ maxSize: 3, defaultTTL: 600 });
      cache.set("upgraded", mkResp("v1"), 10);
      cache.set("medium", mkResp("m"), 50);
      cache.set("upgraded", mkResp("v2"), 1000); // stale heap node at t+10s remains
      cache.set("third", mkResp("t"), 200);

      // At capacity (3). Inserting "fourth" must skip stale "upgraded"@10s and evict "medium"@50s!
      cache.set("fourth", mkResp("f"), 300);

      expect(cache.get("medium")).toBeUndefined();
      expect(cache.get("upgraded")?.body.toString()).toBe("v2");
      expect(cache.get("third")?.body.toString()).toBe("t");
      expect(cache.get("fourth")?.body.toString()).toBe("f");
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles same-millisecond overwrites with identical TTL without evicting the live entry", () => {
    vi.useFakeTimers();
    try {
      const cache = new ResponseCache({ maxSize: 2, defaultTTL: 60 });
      cache.set("hot", mkResp("v1"), 60);
      cache.set("hot", mkResp("v2"), 60); // same expiresAt, newer seq
      cache.set("other", mkResp("o"), 60);

      // Capacity is 2 (hot + other). Adding "new" must evict "other" or "hot" strictly once
      // and never double-delete "hot" via its stale seq=1 entry.
      cache.set("new", mkResp("n"), 60);

      expect(cache.getStats().size).toBe(2);
      expect(cache.get("new")?.body.toString()).toBe("n");
    } finally {
      vi.useRealTimers();
    }
  });

  it("compacts stale heap entries cleanly under repeated single-key overwrites", () => {
    vi.useFakeTimers();
    try {
      const cache = new ResponseCache({ maxSize: 10, defaultTTL: 600 });
      for (let i = 0; i < 3000; i++) {
        cache.set("same-key", mkResp(`v-${i}`), 10 + (i % 500));
      }
      expect(cache.getStats().size).toBe(1);
      expect(cache.getStats().evictions).toBe(0);
      expect(cache.get("same-key")?.body.toString()).toBe("v-2999");

      // Filling to maxSize still evicts properly after heap compaction
      for (let i = 0; i < 15; i++) {
        cache.set(`fill-${i}`, mkResp(`f-${i}`), 600);
      }
      expect(cache.getStats().size).toBe(10);
      expect(cache.getStats().evictions).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores NaN TTL by falling back to defaultTTL without poisoning the min-heap", () => {
    vi.useFakeTimers();
    try {
      const cache = new ResponseCache({ maxSize: 2, defaultTTL: 60 });
      cache.set("nan-key", mkResp("v-nan"), Number.NaN);
      cache.set("short-key", mkResp("v-short"), 5);
      vi.advanceTimersByTime(10_000);
      cache.set("fresh-key", mkResp("v-fresh"), 60);

      expect(cache.get("short-key")).toBeUndefined();
      expect(cache.get("nan-key")?.body.toString()).toBe("v-nan");
      expect(cache.get("fresh-key")?.body.toString()).toBe("v-fresh");
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back safely to raw-body hashing on pathologically deep JSON without throwing", () => {
    const deepJson = `${'{"a":'.repeat(12_000)}1${"}".repeat(12_000)}`;
    const buf = Buffer.from(deepJson);
    expect(ResponseCache.generateKey(buf)).toMatch(/^[0-9a-f]{32}$/);
    expect(RequestDeduplicator.hash(buf)).toMatch(/^[0-9a-f]{16}$/);
  });
});
