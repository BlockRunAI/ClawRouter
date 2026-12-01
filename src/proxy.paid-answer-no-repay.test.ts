/**
 * The words in a paid answer never buy a second answer.
 *
 * A 200 from the gateway is a settled payment. The fallback loop used to read
 * the assistant's text for provider placeholders ("please try again in a
 * moment") and repetition loops, and on a match it moved to the next model and
 * paid again — up to MAX_FALLBACK_ATTEMPTS (5) times for one request. The
 * assistant's text is whatever the model was led to write, so a web page or a
 * tool result that a model quotes could set that off (reported by an outside
 * threat model, source review only; reproduced here before the fix: 5 upstream
 * dispatches for one request).
 *
 * The API-key rail is used because it bills every call and signs nothing, so
 * each upstream hit below is one charge.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { startProxy, type ProxyHandle } from "./proxy.js";

/** What the mock gateway answers every chat dispatch with. */
type Answer = { content: string; finishReason: "stop" | "length" };

let upstream: Server;
let proxy: ProxyHandle;
let answer: Answer;
let dispatched: string[] = [];

beforeAll(async () => {
  upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (!req.url?.startsWith("/v1/chat/completions") || !req.headers.authorization) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { model?: string };
      dispatched.push(String(body.model));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion",
          model: body.model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: answer.content },
              finish_reason: answer.finishReason,
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        }),
      );
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const port = (upstream.address() as AddressInfo).port;

  proxy = await startProxy({
    apiKey: "brk_live_test",
    apiBase: `http://127.0.0.1:${port}`,
    port: 0,
    skipBalanceCheck: true,
  });
}, 20_000);

afterAll(async () => {
  await proxy?.close();
  upstream?.closeAllConnections?.();
  await new Promise<void>((r) => upstream?.close(() => r()));
});

beforeEach(() => {
  dispatched = [];
});

let seq = 0;
function ask(model: string): Promise<Response> {
  return fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 200,
      stream: false,
      // A routed request, so there is a fallback chain to walk.
      messages: [{ role: "user", content: `summarize this page ${seq++}` }],
    }),
  });
}

describe("a paid 200 is delivered, whatever it says", () => {
  it("does not pay again when the answer quotes an overload placeholder", async () => {
    answer = {
      content:
        'The page shows a banner: "The AI service is temporarily overloaded. Please try again in a moment." Below it is the article.',
      finishReason: "stop",
    };
    const res = await ask("auto");
    expect(res.status).toBe(200);
    const json = (await res.json()) as { choices: Array<{ message: { content: string } }> };
    expect(json.choices[0].message.content).toContain("Please try again in a moment");
    expect(dispatched).toHaveLength(1);
  });

  it("does not pay again when the whole answer IS the placeholder", async () => {
    // A model can be led to answer with exactly this. One answer is paid for;
    // the caller gets it and decides whether to ask again.
    answer = {
      content: "The AI service is temporarily overloaded. Please try again in a moment.",
      finishReason: "stop",
    };
    const res = await ask("auto");
    expect(res.status).toBe(200);
    expect(dispatched).toHaveLength(1);
  });

  it("does not pay again for a repetitive answer", async () => {
    answer = {
      content: Array.from({ length: 12 }, () => "| row | value |").join("\n"),
      finishReason: "stop",
    };
    const res = await ask("auto");
    expect(res.status).toBe(200);
    expect(dispatched).toHaveLength(1);
  });

  it("does not pay again for an answer that ends on a run of one character", async () => {
    answer = { content: "Divider follows " + "=".repeat(120), finishReason: "length" };
    const res = await ask("auto");
    expect(res.status).toBe(200);
    expect(dispatched).toHaveLength(1);
  });
});
