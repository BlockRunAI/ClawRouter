/**
 * Retry Logic for ClawRouter
 *
 * Provides fetch wrapper with exponential backoff for transient errors.
 * Retries on 429 (rate limit), 502, 503, 504 (server errors).
 */

/** Configuration for retry behavior */
export type RetryConfig = {
  /** Maximum number of retries (default: 2) */
  maxRetries: number;
  /** Base delay in ms for exponential backoff (default: 500) */
  baseDelayMs: number;
  /** HTTP status codes that trigger a retry (default: [429, 502, 503, 504]) */
  retryableCodes: number[];
};

/** Default retry configuration */
export const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: 2,
  baseDelayMs: 500,
  retryableCodes: [429, 502, 503, 504],
};

function createAbortError(signal?: AbortSignal | null): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" ? reason : "The operation was aborted.");
  err.name = "AbortError";
  return err;
}

function isAbortError(err: unknown, signal?: AbortSignal | null): boolean {
  if (signal?.aborted) return true;
  return err instanceof Error && err.name === "AbortError";
}

function parseRetryAfterMs(retryAfter: string, fallbackMs: number): number {
  const trimmed = retryAfter.trim();
  if (/^-?\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return seconds > 0 ? seconds * 1000 : 0;
  }
  const targetMs = Date.parse(trimmed);
  if (!Number.isNaN(targetMs)) {
    return Math.max(0, targetMs - Date.now());
  }
  return fallbackMs;
}

/** Sleep for a given number of milliseconds, aborting early if signal fires. */
function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  if (signal.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Wrap a fetch-like function with retry logic and exponential backoff.
 *
 * @param fetchFn - The fetch function to wrap (can be standard fetch or x402 payFetch)
 * @param url - URL to fetch
 * @param init - Fetch init options
 * @param config - Retry configuration (optional, uses defaults)
 * @returns Response from successful fetch or last failed attempt
 *
 * @example
 * ```typescript
 * const response = await fetchWithRetry(
 *   fetch,
 *   "https://api.example.com/endpoint",
 *   { method: "POST", body: JSON.stringify(data) },
 *   { maxRetries: 3 }
 * );
 * ```
 */
export async function fetchWithRetry(
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>,
  url: string,
  init?: RequestInit,
  config?: Partial<RetryConfig>,
): Promise<Response> {
  const cfg: RetryConfig = {
    ...DEFAULT_RETRY_CONFIG,
    ...config,
  };
  const signal = init?.signal;

  let lastError: Error | undefined;
  let lastResponse: Response | undefined;

  for (let attempt = 0; attempt <= cfg.maxRetries; attempt++) {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    try {
      const response = await fetchFn(url, init);

      // Success or non-retryable status — return immediately
      if (!cfg.retryableCodes.includes(response.status)) {
        return response;
      }

      // Retryable status — save response and maybe retry
      lastResponse = response;

      // Only retry if we have attempts left
      if (attempt < cfg.maxRetries) {
        // Release the discarded response body without blocking retries or caller
        // abort handling (an unread clone can leave cancel() pending).
        void response.body?.cancel().catch(() => {});
        lastResponse = undefined;

        const fallbackDelay = cfg.baseDelayMs * Math.pow(2, attempt);
        const retryAfter = response.headers.get("retry-after");
        const delay = retryAfter ? parseRetryAfterMs(retryAfter, fallbackDelay) : fallbackDelay;

        await sleep(delay, signal);
      }
    } catch (err) {
      // Never retry caller-initiated aborts.
      if (isAbortError(err, signal)) {
        throw err instanceof Error ? err : createAbortError(signal);
      }

      lastError = err instanceof Error ? err : new Error(String(err));

      // Network errors are retryable
      if (attempt < cfg.maxRetries) {
        const delay = cfg.baseDelayMs * Math.pow(2, attempt);
        await sleep(delay, signal);
      }
    }
  }

  // All retries exhausted — return last response or throw last error
  if (lastResponse) {
    return lastResponse;
  }

  throw lastError ?? new Error("Max retries exceeded");
}

/**
 * Check if an error or response indicates a retryable condition.
 */
export function isRetryable(
  errorOrResponse: Error | Response,
  config?: Partial<RetryConfig>,
): boolean {
  const retryableCodes = config?.retryableCodes ?? DEFAULT_RETRY_CONFIG.retryableCodes;

  if (errorOrResponse instanceof Response) {
    return retryableCodes.includes(errorOrResponse.status);
  }

  // Network errors are generally retryable
  const message = errorOrResponse.message.toLowerCase();
  return (
    message.includes("network") ||
    message.includes("timeout") ||
    message.includes("econnreset") ||
    message.includes("econnrefused") ||
    message.includes("socket hang up")
  );
}
