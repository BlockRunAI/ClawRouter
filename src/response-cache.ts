/**
 * Response Cache for LLM Completions
 *
 * Caches LLM responses by request hash (model + messages + params).
 * Inspired by LiteLLM's caching system. Returns cached responses for
 * identical requests, saving both cost and latency.
 *
 * Features:
 * - TTL-based expiration (default 10 minutes)
 * - LRU eviction when cache is full
 * - Size limits per item (1MB max)
 * - Heap-based expiration tracking for efficient pruning
 */

import { createHash } from "node:crypto";

import { hashCanonicalForCache } from "./canonical-hash.js";

export type CachedLLMResponse = {
  body: Buffer;
  status: number;
  headers: Record<string, string>;
  model: string;
  cachedAt: number;
  expiresAt: number;
};

export type ResponseCacheConfig = {
  /** Maximum number of cached responses. Default: 200 */
  maxSize?: number;
  /** Default TTL in seconds. Default: 600 (10 minutes) */
  defaultTTL?: number;
  /** Maximum size per cached item in bytes. Default: 1MB */
  maxItemSize?: number;
  /** Enable/disable cache. Default: true */
  enabled?: boolean;
};

const DEFAULT_CONFIG: Required<ResponseCacheConfig> = {
  maxSize: 200,
  defaultTTL: 600,
  maxItemSize: 1_048_576, // 1MB
  enabled: true,
};

const NO_CACHE_HEADER_RE = /\bno-(?:cache|store)\b/i;
// Any JSON object with a top-level `"cache"` or `"no_cache"` property must contain
// either the literal ASCII sequence `cache"` or a `\uXXXX` unicode escape in the key.
const CACHE_KEY_HINT_RE = /cache"|\\u/;

type InternalCacheEntry = {
  value: CachedLLMResponse;
  seq: number;
};

type ExpirationEntry = {
  expiresAt: number;
  key: string;
  seq: number;
};

function isEarlierExpiration(a: ExpirationEntry, b: ExpirationEntry): boolean {
  if (a.expiresAt !== b.expiresAt) {
    return a.expiresAt < b.expiresAt;
  }
  return a.seq < b.seq;
}

export class ResponseCache {
  private cache = new Map<string, InternalCacheEntry>();
  private expirationHeap: ExpirationEntry[] = [];
  private nextSeq = 0;
  private config: Required<ResponseCacheConfig>;

  // Stats for monitoring
  private stats = {
    hits: 0,
    misses: 0,
    evictions: 0,
  };

  constructor(config: ResponseCacheConfig = {}) {
    // Filter out undefined values so they don't override defaults
    const filtered = Object.fromEntries(
      Object.entries(config).filter(([, v]) => v !== undefined),
    ) as ResponseCacheConfig;
    this.config = { ...DEFAULT_CONFIG, ...filtered };
  }

  /**
   * Generate cache key from request body.
   * Hashes: model + messages + temperature + max_tokens + other params
   */
  static generateKey(body: Buffer | string): string {
    const raw = typeof body === "string" ? body : body.toString();
    try {
      const parsed = JSON.parse(raw);
      return hashCanonicalForCache(parsed);
    } catch {
      // Fallback: hash raw body
      return createHash("sha256").update(raw).digest("hex").slice(0, 32);
    }
  }

  /**
   * Check if caching is enabled for an already-parsed request body.
   * Respects cache control headers and request params without re-parsing JSON.
   */
  shouldCacheParsed(parsed: unknown, headers?: Record<string, string>): boolean {
    if (!this.config.enabled) return false;

    // Respect Cache-Control: no-cache and no-store. Directives are case-insensitive.
    if (NO_CACHE_HEADER_RE.test(headers?.["cache-control"] ?? "")) {
      return false;
    }

    if (parsed !== null && typeof parsed === "object") {
      const obj = parsed as { cache?: unknown; no_cache?: unknown };
      if (obj.cache === false || obj.no_cache === true) {
        return false;
      }
    }

    return true;
  }

  /**
   * Check if caching is enabled for this request.
   * Respects cache control headers and request params.
   */
  shouldCache(body: Buffer | string, headers?: Record<string, string>): boolean {
    if (!this.config.enabled) return false;

    // Respect Cache-Control: no-cache and no-store. Directives are case-insensitive.
    if (NO_CACHE_HEADER_RE.test(headers?.["cache-control"] ?? "")) {
      return false;
    }

    // Fast pre-scan: skip full JSON.parse when no `"cache"` / `"no_cache"` key
    // (nor a `\uXXXX` unicode escape) can appear in the raw body.
    const hintInput = typeof body === "string" ? body : body.toString("latin1");
    if (!CACHE_KEY_HINT_RE.test(hintInput)) {
      return true;
    }

    // Check for explicit cache disable in body
    try {
      const parsed = JSON.parse(typeof body === "string" ? body : body.toString());
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        (parsed.cache === false || parsed.no_cache === true)
      ) {
        return false;
      }
    } catch {
      // Not JSON, allow caching
    }

    return true;
  }

  /**
   * Get cached response if available and not expired.
   */
  get(key: string): CachedLLMResponse | undefined {
    const slot = this.cache.get(key);
    if (!slot) {
      this.stats.misses++;
      return undefined;
    }

    const entry = slot.value;
    // Check expiration
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      this.stats.misses++;
      return undefined;
    }

    this.stats.hits++;
    return entry;
  }

  /**
   * Cache a response with optional custom TTL.
   */
  set(
    key: string,
    response: {
      body: Buffer;
      status: number;
      headers: Record<string, string>;
      model: string;
    },
    ttlSeconds?: number,
  ): void {
    // Don't cache if disabled or maxSize is 0
    if (!this.config.enabled || this.config.maxSize <= 0) return;

    // Don't cache if item too large
    if (response.body.length > this.config.maxItemSize) {
      console.log(`[ResponseCache] Skipping cache - item too large: ${response.body.length} bytes`);
      return;
    }

    // Don't cache error responses
    if (response.status >= 400) {
      return;
    }

    // Evict if at capacity
    if (this.cache.size >= this.config.maxSize) {
      this.evict();
    }

    const now = Date.now();
    const rawTtl = ttlSeconds ?? this.config.defaultTTL;
    const ttl = Number.isNaN(rawTtl) ? this.config.defaultTTL : rawTtl;
    const expiresAt = now + ttl * 1000;
    const seq = ++this.nextSeq;

    const entry: CachedLLMResponse = {
      ...response,
      cachedAt: now,
      expiresAt,
    };

    this.cache.set(key, { value: entry, seq });
    this.heapPush({ expiresAt, key, seq });

    // Bound stale heap entries from repeated overwrites of existing keys
    const compactThreshold = Math.max(this.config.maxSize * 4, 1024);
    if (this.expirationHeap.length > compactThreshold) {
      this.compactHeap();
    }
  }

  private heapPush(entry: ExpirationEntry): void {
    const heap = this.expirationHeap;
    let i = heap.length;
    heap.push(entry);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!isEarlierExpiration(entry, heap[parent])) break;
      heap[i] = heap[parent];
      i = parent;
    }
    heap[i] = entry;
  }

  private heapPop(): ExpirationEntry | undefined {
    const heap = this.expirationHeap;
    const len = heap.length;
    if (len === 0) return undefined;
    const top = heap[0];
    const last = heap.pop()!;
    if (len > 1) {
      const n = len - 1;
      const half = n >> 1;
      let i = 0;
      while (i < half) {
        const left = (i << 1) + 1;
        const right = left + 1;
        let smallest = left;
        if (right < n && isEarlierExpiration(heap[right], heap[left])) {
          smallest = right;
        }
        if (!isEarlierExpiration(heap[smallest], last)) break;
        heap[i] = heap[smallest];
        i = smallest;
      }
      heap[i] = last;
    }
    return top;
  }

  /** Rebuild the min-heap from live cache entries in O(M) via Floyd heapify. */
  private compactHeap(): void {
    const heap: ExpirationEntry[] = [];
    for (const [key, slot] of this.cache) {
      heap.push({ expiresAt: slot.value.expiresAt, key, seq: slot.seq });
    }
    const n = heap.length;
    for (let start = (n >> 1) - 1; start >= 0; start--) {
      const item = heap[start];
      let i = start;
      const half = n >> 1;
      while (i < half) {
        const left = (i << 1) + 1;
        const right = left + 1;
        let smallest = left;
        if (right < n && isEarlierExpiration(heap[right], heap[left])) {
          smallest = right;
        }
        if (!isEarlierExpiration(heap[smallest], item)) break;
        heap[i] = heap[smallest];
        i = smallest;
      }
      heap[i] = item;
    }
    this.expirationHeap = heap;
  }

  /**
   * Evict expired and oldest entries to make room in O(log M) per eviction.
   */
  private evict(): void {
    const now = Date.now();

    // First pass: remove expired entries from the min-heap root
    while (this.expirationHeap.length > 0) {
      const oldest = this.expirationHeap[0];

      // Check if entry still exists and matches this heap node's generation
      const slot = this.cache.get(oldest.key);
      if (!slot || slot.seq !== oldest.seq) {
        // Stale heap entry, remove it
        this.heapPop();
        continue;
      }

      if (oldest.expiresAt <= now) {
        // Expired, remove both
        this.cache.delete(oldest.key);
        this.heapPop();
        this.stats.evictions++;
      } else {
        // Not expired, stop
        break;
      }
    }

    // Second pass: if still at capacity, evict earliest-expiring live entries
    while (this.cache.size >= this.config.maxSize && this.expirationHeap.length > 0) {
      const oldest = this.heapPop()!;
      const slot = this.cache.get(oldest.key);
      if (slot && slot.seq === oldest.seq) {
        this.cache.delete(oldest.key);
        this.stats.evictions++;
      }
    }
  }

  /**
   * Get cache statistics.
   */
  getStats(): {
    size: number;
    maxSize: number;
    hits: number;
    misses: number;
    evictions: number;
    hitRate: string;
  } {
    const total = this.stats.hits + this.stats.misses;
    const hitRate = total > 0 ? ((this.stats.hits / total) * 100).toFixed(1) + "%" : "0%";

    return {
      size: this.cache.size,
      maxSize: this.config.maxSize,
      hits: this.stats.hits,
      misses: this.stats.misses,
      evictions: this.stats.evictions,
      hitRate,
    };
  }

  /**
   * Clear all cached entries.
   */
  clear(): void {
    this.cache.clear();
    this.expirationHeap = [];
  }

  /**
   * Check if cache is enabled.
   */
  isEnabled(): boolean {
    return this.config.enabled;
  }
}
