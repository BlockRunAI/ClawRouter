/**
 * Shared single-pass canonicalization and SHA-256 hashing helpers for
 * ResponseCache and RequestDeduplicator.
 *
 * Eliminates double-pass object-graph cloning (normalize/strip + canonicalize),
 * intermediate Buffer allocations, and redundant AST traversals when both cache
 * and dedup keys are derived from the same pre-parsed request body.
 */

import { createHash } from "node:crypto";

import { TIMESTAMP_PATTERN } from "./timestamp-strip.js";

function isCacheIgnoredTopKey(key: string): boolean {
  return key === "user" || key === "request_id" || key === "x-request-id";
}

type ExtraContentFlag = { changed: boolean };

/**
 * Fast-guarded leading OpenClaw timestamp strip.
 * TIMESTAMP_PATTERN is anchored at `^[`, so strings not starting with `[`
 * cannot match and skip the RegExp engine completely.
 */
function stripTimestampPrefix(str: string): string {
  return str.charCodeAt(0) === 91 /* '[' */ ? str.replace(TIMESTAMP_PATTERN, "") : str;
}

/** Check whether stripping a content array's first text block would alter text. */
function wouldStripLeadingTextBlock(blocks: unknown[]): boolean {
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (
      block !== null &&
      typeof block === "object" &&
      !Array.isArray(block) &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      const text = (block as { text: string }).text;
      return stripTimestampPrefix(text) !== text;
    }
  }
  return false;
}

/**
 * Recursively canonicalize a JSON value by sorting object keys without mutating
 * the input. Avoids allocating copies for primitive arrays and 0/1-key leaf objects.
 */
function canonicalizeValue(obj: unknown): unknown {
  if (obj === null || typeof obj !== "object") {
    return obj;
  }
  if (Array.isArray(obj)) {
    const len = obj.length;
    let out: unknown[] | undefined;
    for (let i = 0; i < len; i++) {
      const el = obj[i];
      if (el !== null && typeof el === "object") {
        const next = canonicalizeValue(el);
        if (next !== el) {
          if (!out) out = obj.slice();
          out[i] = next;
        }
      }
    }
    return out ?? obj;
  }

  const record = obj as Record<string, unknown>;
  const keys = Object.keys(record);
  const len = keys.length;
  if (len === 0) return obj;
  if (len === 1) {
    const k = keys[0];
    if (k === "__proto__") return {};
    const v = record[k];
    if (v === null || typeof v !== "object") return obj;
    const next = canonicalizeValue(v);
    if (next === v) return obj;
    const single: Record<string, unknown> = {};
    single[k] = next;
    return single;
  }

  keys.sort();
  const sorted: Record<string, unknown> = {};
  for (let i = 0; i < len; i++) {
    const k = keys[i];
    if (k === "__proto__") continue;
    const v = record[k];
    sorted[k] = v !== null && typeof v === "object" ? canonicalizeValue(v) : v;
  }
  return sorted;
}

/**
 * Same as canonicalizeValue, while detecting whether any nested `"content"`
 * property would be altered by RequestDeduplicator's recursive timestamp strip.
 */
function canonicalizeAndDetectDedup(obj: unknown, flag: ExtraContentFlag): unknown {
  if (obj === null || typeof obj !== "object") {
    return obj;
  }
  if (Array.isArray(obj)) {
    const len = obj.length;
    let out: unknown[] | undefined;
    for (let i = 0; i < len; i++) {
      const el = obj[i];
      if (el !== null && typeof el === "object") {
        const next = canonicalizeAndDetectDedup(el, flag);
        if (next !== el) {
          if (!out) out = obj.slice();
          out[i] = next;
        }
      }
    }
    return out ?? obj;
  }

  const record = obj as Record<string, unknown>;
  const keys = Object.keys(record);
  const len = keys.length;
  if (len === 0) return obj;
  if (len === 1) {
    const k = keys[0];
    if (k === "__proto__") return {};
    const v = record[k];
    if (k === "content" && !flag.changed) {
      if (typeof v === "string") {
        if (stripTimestampPrefix(v) !== v) flag.changed = true;
      } else if (Array.isArray(v) && wouldStripLeadingTextBlock(v)) {
        flag.changed = true;
      }
    }
    if (v === null || typeof v !== "object") return obj;
    const next = canonicalizeAndDetectDedup(v, flag);
    if (next === v) return obj;
    const single: Record<string, unknown> = {};
    single[k] = next;
    return single;
  }

  keys.sort();
  const sorted: Record<string, unknown> = {};
  for (let i = 0; i < len; i++) {
    const k = keys[i];
    if (k === "__proto__") continue;
    const v = record[k];
    if (k === "content" && !flag.changed) {
      if (typeof v === "string") {
        if (stripTimestampPrefix(v) !== v) flag.changed = true;
      } else if (Array.isArray(v) && wouldStripLeadingTextBlock(v)) {
        flag.changed = true;
      }
    }
    sorted[k] = v !== null && typeof v === "object" ? canonicalizeAndDetectDedup(v, flag) : v;
  }
  return sorted;
}

/**
 * Canonicalize a content block object, optionally replacing its `"text"` field
 * (for the leading text block of an array-form `content`).
 */
function canonicalizeBlockObject(
  record: Record<string, unknown>,
  stripNestedDedup: boolean,
  extraFlag: ExtraContentFlag | undefined,
  overrideText: string | undefined,
): Record<string, unknown> {
  const keys = Object.keys(record);
  const len = keys.length;
  if (len > 1) keys.sort();
  const sorted: Record<string, unknown> = {};
  for (let i = 0; i < len; i++) {
    const k = keys[i];
    if (k === "__proto__") continue;
    if (k === "text" && overrideText !== undefined) {
      sorted[k] = overrideText;
      continue;
    }
    const v = record[k];
    if (stripNestedDedup) {
      if (k === "content" && typeof v === "string") {
        sorted[k] = stripTimestampPrefix(v);
      } else if (k === "content" && Array.isArray(v)) {
        sorted[k] = canonicalizeContentBlocks(v, true, undefined);
      } else {
        sorted[k] = v !== null && typeof v === "object" ? canonicalizeForDedupValue(v) : v;
      }
    } else if (extraFlag) {
      if (k === "content" && !extraFlag.changed) {
        if (typeof v === "string") {
          if (stripTimestampPrefix(v) !== v) extraFlag.changed = true;
        } else if (Array.isArray(v) && wouldStripLeadingTextBlock(v)) {
          extraFlag.changed = true;
        }
      }
      sorted[k] =
        v !== null && typeof v === "object" ? canonicalizeAndDetectDedup(v, extraFlag) : v;
    } else {
      sorted[k] = v !== null && typeof v === "object" ? canonicalizeValue(v) : v;
    }
  }
  return sorted;
}

/**
 * Canonicalize an array-form `content` value, stripping any injected OpenClaw
 * timestamp from the FIRST text block only.
 */
function canonicalizeContentBlocks(
  blocks: unknown[],
  stripNestedDedup: boolean,
  extraFlag: ExtraContentFlag | undefined,
): unknown[] {
  const len = blocks.length;
  let strippedFirstText = false;
  let out: unknown[] | undefined;

  for (let i = 0; i < len; i++) {
    const block = blocks[i];
    let next: unknown;
    if (
      !strippedFirstText &&
      block !== null &&
      typeof block === "object" &&
      !Array.isArray(block) &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      strippedFirstText = true;
      const b = block as Record<string, unknown>;
      const origText = b.text as string;
      const strippedText = stripTimestampPrefix(origText);
      next = canonicalizeBlockObject(
        b,
        stripNestedDedup,
        extraFlag,
        strippedText !== origText ? strippedText : undefined,
      );
    } else if (block !== null && typeof block === "object") {
      next = stripNestedDedup
        ? canonicalizeForDedupValue(block)
        : extraFlag
          ? canonicalizeAndDetectDedup(block, extraFlag)
          : canonicalizeValue(block);
    } else {
      next = block;
    }
    if (next !== block) {
      if (!out) out = blocks.slice();
      out[i] = next;
    }
  }
  return out ?? blocks;
}

/**
 * Single-pass recursive timestamp stripping + canonicalization matching
 * `canonicalize(stripTimestamps(obj))` in `RequestDeduplicator`.
 */
function canonicalizeForDedupValue(obj: unknown): unknown {
  if (obj === null || typeof obj !== "object") {
    return obj;
  }
  if (Array.isArray(obj)) {
    const len = obj.length;
    let out: unknown[] | undefined;
    for (let i = 0; i < len; i++) {
      const el = obj[i];
      if (el !== null && typeof el === "object") {
        const next = canonicalizeForDedupValue(el);
        if (next !== el) {
          if (!out) out = obj.slice();
          out[i] = next;
        }
      }
    }
    return out ?? obj;
  }

  const record = obj as Record<string, unknown>;
  const keys = Object.keys(record);
  const len = keys.length;
  if (len === 0) return obj;
  if (len === 1) {
    const k = keys[0];
    if (k === "__proto__") return {};
    const v = record[k];
    if (k === "content") {
      if (typeof v === "string") {
        const stripped = stripTimestampPrefix(v);
        return stripped === v ? obj : { content: stripped };
      }
      if (Array.isArray(v)) {
        const next = canonicalizeContentBlocks(v, true, undefined);
        return next === v ? obj : { content: next };
      }
    }
    if (v === null || typeof v !== "object") return obj;
    const next = canonicalizeForDedupValue(v);
    if (next === v) return obj;
    const single: Record<string, unknown> = {};
    single[k] = next;
    return single;
  }

  keys.sort();
  const sorted: Record<string, unknown> = {};
  for (let i = 0; i < len; i++) {
    const k = keys[i];
    if (k === "__proto__") continue;
    const v = record[k];
    if (k === "content" && typeof v === "string") {
      sorted[k] = stripTimestampPrefix(v);
    } else if (k === "content" && Array.isArray(v)) {
      sorted[k] = canonicalizeContentBlocks(v, true, undefined);
    } else {
      sorted[k] = v !== null && typeof v === "object" ? canonicalizeForDedupValue(v) : v;
    }
  }
  return sorted;
}

/**
 * Canonicalize the top-level `messages` array for ResponseCache.
 */
function canonicalizeCacheMessages(
  messages: unknown[],
  extraFlag: ExtraContentFlag | undefined,
): unknown[] {
  const len = messages.length;
  let out: unknown[] | undefined;

  for (let i = 0; i < len; i++) {
    const msg = messages[i];
    let next: unknown;
    if (msg !== null && typeof msg === "object" && !Array.isArray(msg)) {
      const m = msg as Record<string, unknown>;
      const keys = Object.keys(m);
      const klen = keys.length;
      if (klen === 0) {
        next = msg;
      } else {
        if (klen > 1) keys.sort();
        const sorted: Record<string, unknown> = {};
        for (let j = 0; j < klen; j++) {
          const k = keys[j];
          if (k === "__proto__") continue;
          const v = m[k];
          if (k === "content" && typeof v === "string") {
            sorted[k] = stripTimestampPrefix(v);
          } else if (k === "content" && Array.isArray(v)) {
            sorted[k] = canonicalizeContentBlocks(v, false, extraFlag);
          } else if (v !== null && typeof v === "object") {
            sorted[k] = extraFlag ? canonicalizeAndDetectDedup(v, extraFlag) : canonicalizeValue(v);
          } else {
            sorted[k] = v;
          }
        }
        next = sorted;
      }
    } else if (msg !== null && typeof msg === "object") {
      next = extraFlag ? canonicalizeAndDetectDedup(msg, extraFlag) : canonicalizeValue(msg);
    } else {
      next = msg;
    }

    if (next !== msg) {
      if (!out) out = messages.slice();
      out[i] = next;
    }
  }
  return out ?? messages;
}

/**
 * Hash a parsed JSON value for ResponseCache (32-char SHA-256 hex).
 * Throws on null/undefined so callers preserve raw-body fallback semantics.
 */
export function hashCanonicalForCache(parsed: unknown): string {
  if (parsed === null || parsed === undefined) {
    throw new TypeError("Cannot normalize null or undefined request body");
  }

  const canonicalRoot: Record<string, unknown> = {};
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    // Preserve exact Object.entries() behavior for non-plain-object roots (e.g. arrays/strings/numbers)
    const keys = Object.keys(parsed as object);
    if (keys.length > 1) keys.sort();
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === "__proto__" || isCacheIgnoredTopKey(k)) continue;
      const v = (parsed as Record<string, unknown>)[k];
      canonicalRoot[k] = v !== null && typeof v === "object" ? canonicalizeValue(v) : v;
    }
  } else {
    const record = parsed as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length > 1) keys.sort();
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === "__proto__" || isCacheIgnoredTopKey(k)) continue;
      const v = record[k];
      if (k === "messages" && Array.isArray(v)) {
        canonicalRoot[k] = canonicalizeCacheMessages(v, undefined);
      } else {
        canonicalRoot[k] = v !== null && typeof v === "object" ? canonicalizeValue(v) : v;
      }
    }
  }

  return createHash("sha256").update(JSON.stringify(canonicalRoot)).digest("hex").slice(0, 32);
}

/**
 * Hash a parsed JSON value for RequestDeduplicator (16-char SHA-256 hex).
 */
export function hashCanonicalForDedup(parsed: unknown): string {
  const canonical = canonicalizeForDedupValue(parsed);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 16);
}

export type SharedRequestKeys = {
  /** 32-char ResponseCache key (only populated when `needCacheKey` is true). */
  cacheKey?: string;
  /** Lazily returns the 16-char RequestDeduplicator key, reusing canonicalized subtrees. */
  getDedupKey: () => string;
};

/**
 * Compute ResponseCache and RequestDeduplicator keys from a pre-parsed plain
 * request object in a single AST canonicalization pass without mutating `parsed`.
 *
 * When `needCacheKey` is true, canonicalized subtrees (`messages`, `tools`, etc.)
 * are computed once and shared with `getDedupKey()`. When no cache-ignored top-level
 * keys (`user`, `request_id`, `x-request-id`) or non-message `content` timestamps
 * exist, both keys derive from the exact same SHA-256 digest.
 */
export function computeSharedRequestKeys(
  parsed: Record<string, unknown>,
  needCacheKey: boolean,
): SharedRequestKeys {
  if (!needCacheKey) {
    return {
      getDedupKey: () => hashCanonicalForDedup(parsed),
    };
  }

  const keys = Object.keys(parsed);
  if (keys.length > 1) keys.sort();

  const extraFlag: ExtraContentFlag = { changed: false };
  const cacheRoot: Record<string, unknown> = {};
  let hasIgnoredTopKey = false;
  let ignoredEntries: Array<[string, unknown]> | undefined;

  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k === "__proto__") continue;
    const v = parsed[k];
    if (isCacheIgnoredTopKey(k)) {
      hasIgnoredTopKey = true;
      if (!ignoredEntries) ignoredEntries = [];
      ignoredEntries.push([k, v]);
      continue;
    }
    if (k === "messages" && Array.isArray(v)) {
      cacheRoot[k] = canonicalizeCacheMessages(v, extraFlag);
    } else {
      if (k === "content" && !extraFlag.changed) {
        if (typeof v === "string") {
          if (stripTimestampPrefix(v) !== v) extraFlag.changed = true;
        } else if (Array.isArray(v) && wouldStripLeadingTextBlock(v)) {
          extraFlag.changed = true;
        }
      }
      cacheRoot[k] =
        v !== null && typeof v === "object" ? canonicalizeAndDetectDedup(v, extraFlag) : v;
    }
  }

  if (!extraFlag.changed && !hasIgnoredTopKey) {
    // Identical canonical JSON for both ResponseCache and RequestDeduplicator.
    const cacheDigestHex = createHash("sha256").update(JSON.stringify(cacheRoot)).digest("hex");
    const cacheKey = cacheDigestHex.slice(0, 32);
    const dedupKey = cacheDigestHex.slice(0, 16);
    return {
      cacheKey,
      getDedupKey: () => dedupKey,
    };
  }

  if (extraFlag.changed) {
    const cacheKey = createHash("sha256")
      .update(JSON.stringify(cacheRoot))
      .digest("hex")
      .slice(0, 32);
    let cachedDedupKey: string | undefined;
    return {
      cacheKey,
      getDedupKey: () => {
        if (cachedDedupKey === undefined) {
          cachedDedupKey = hashCanonicalForDedup(parsed);
        }
        return cachedDedupKey;
      },
    };
  }

  // Only top-level cache-ignored keys differ: serialize each shared top-level
  // property value ONCE and reuse those serialized chunks if getDedupKey() runs.
  // Populate a lightweight key-order object so V8 produces exact ECMA-262
  // OwnPropertyKeys order (array indices ascending, then lexicographical keys).
  const keyOrderObj: Record<string, true> = {};
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k !== "__proto__") keyOrderObj[k] = true;
  }
  const orderedKeys = Object.keys(keyOrderObj);
  const ignoredMap = new Map(ignoredEntries);

  const cacheParts: string[] = [];
  const dedupParts: Array<string | null> = new Array(orderedKeys.length);
  for (let i = 0; i < orderedKeys.length; i++) {
    const k = orderedKeys[i];
    if (ignoredMap.has(k)) {
      dedupParts[i] = null;
      continue;
    }
    const serializedVal = JSON.stringify(cacheRoot[k]);
    if (serializedVal === undefined) {
      dedupParts[i] = "";
      continue;
    }
    const pair = `${JSON.stringify(k)}:${serializedVal}`;
    cacheParts.push(pair);
    dedupParts[i] = pair;
  }

  const cacheKey = createHash("sha256")
    .update(`{${cacheParts.join(",")}}`)
    .digest("hex")
    .slice(0, 32);

  let cachedDedupKey: string | undefined;
  return {
    cacheKey,
    getDedupKey: () => {
      if (cachedDedupKey !== undefined) return cachedDedupKey;
      const finalParts: string[] = [];
      for (let i = 0; i < orderedKeys.length; i++) {
        const part = dedupParts[i];
        if (part === null) {
          const k = orderedKeys[i];
          const rawVal = ignoredMap.get(k);
          const canonVal =
            rawVal !== null && typeof rawVal === "object"
              ? canonicalizeForDedupValue(rawVal)
              : rawVal;
          const serializedVal = JSON.stringify(canonVal);
          if (serializedVal !== undefined) {
            finalParts.push(`${JSON.stringify(k)}:${serializedVal}`);
          }
        } else if (part.length > 0) {
          finalParts.push(part);
        }
      }
      cachedDedupKey = createHash("sha256")
        .update(`{${finalParts.join(",")}}`)
        .digest("hex")
        .slice(0, 16);
      return cachedDedupKey;
    },
  };
}
