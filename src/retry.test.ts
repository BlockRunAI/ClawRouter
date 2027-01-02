import { describe, expect, it, vi } from "vitest";
import { fetchWithRetry } from "./retry.js";

describe("fetchWithRetry abort and cleanup behavior", () => {
  it("throws immediately when signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const mockFetch = vi.fn<typeof fetch>();

    await expect(
      fetchWithRetry(
        mockFetch,
        "https://example.com/api",
        { signal: controller.signal },
        {
          maxRetries: 3,
          baseDelayMs: 50,
        },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("does not retry when fetch rejects with AbortError", async () => {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    const mockFetch = vi.fn(async () => {
      throw abortErr;
    });

    await expect(
      fetchWithRetry(mockFetch, "https://example.com/api", undefined, {
        maxRetries: 3,
        baseDelayMs: 50,
      }),
    ).rejects.toBe(abortErr);

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("cancels backoff sleep and skips retry when aborted during delay", async () => {
    const controller = new AbortController();
    const mockFetch = vi.fn(async () => new Response("rate limited", { status: 429 }));

    const start = Date.now();
    const promise = fetchWithRetry(
      mockFetch,
      "https://example.com/api",
      { signal: controller.signal },
      { maxRetries: 2, baseDelayMs: 5000 },
    );

    setTimeout(() => controller.abort(), 30);

    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(Date.now() - start).toBeLessThan(1000);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("cancels discarded response bodies before retrying", async () => {
    const cancelSpy = vi.fn(async () => {});
    const body = new ReadableStream<Uint8Array>({
      cancel: cancelSpy,
    });
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(body, { status: 503 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));

    const res = await fetchWithRetry(mockFetch, "https://example.com/api", undefined, {
      maxRetries: 1,
      baseDelayMs: 1,
    });

    expect(res.status).toBe(200);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it("does not cancel body of final retryable response", async () => {
    const cancelSpy = vi.fn(async () => {});
    const body = new ReadableStream<Uint8Array>({
      cancel: cancelSpy,
    });
    const mockFetch = vi.fn(async () => new Response(body, { status: 502 }));

    const res = await fetchWithRetry(mockFetch, "https://example.com/api", undefined, {
      maxRetries: 0,
      baseDelayMs: 1,
    });

    expect(res.status).toBe(502);
    expect(cancelSpy).not.toHaveBeenCalled();
  });

  it("clamps negative Retry-After seconds to 0", async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response("busy", { status: 429, headers: { "retry-after": "-5" } }),
      )
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));

    const start = Date.now();
    const res = await fetchWithRetry(mockFetch, "https://example.com/api", undefined, {
      maxRetries: 1,
      baseDelayMs: 2000,
    });

    expect(res.status).toBe(200);
    expect(Date.now() - start).toBeLessThan(500);
  });

  it("supports HTTP-date Retry-After header", async () => {
    const futureDate = new Date(Date.now() + 1200).toUTCString();
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response("busy", { status: 429, headers: { "retry-after": futureDate } }),
      )
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));

    const start = Date.now();
    const res = await fetchWithRetry(mockFetch, "https://example.com/api", undefined, {
      maxRetries: 1,
      baseDelayMs: 10,
    });

    expect(res.status).toBe(200);
    expect(Date.now() - start).toBeGreaterThanOrEqual(150);
  });

  it("throws the network error instead of returning a canceled retryable response", async () => {
    const networkErr = new Error("socket hang up");
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockRejectedValueOnce(networkErr);

    await expect(
      fetchWithRetry(mockFetch, "https://example.com/api", undefined, {
        maxRetries: 1,
        baseDelayMs: 1,
      }),
    ).rejects.toBe(networkErr);

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("does not block retry abort handling on an unread response clone during cleanup", async () => {
    const controller = new AbortController();
    const response = new Response("unavailable", { status: 503 });
    const retainedClone = response.clone();
    const mockFetch = vi.fn(async () => response);

    const start = Date.now();
    const promise = fetchWithRetry(
      mockFetch,
      "https://example.com/api",
      { signal: controller.signal },
      { maxRetries: 1, baseDelayMs: 5000 },
    );

    setTimeout(() => controller.abort(), 30);

    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(Date.now() - start).toBeLessThan(1000);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    await retainedClone.body?.cancel();
  });
});
