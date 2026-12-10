import { describe, expect, it } from "vitest";

import { detectDegradedSuccessResponse } from "./proxy.js";

const FREE = { paid: false };
const PAID = { paid: true };

const chat = (content: string | null, finish_reason = "stop") =>
  JSON.stringify({ choices: [{ message: { role: "assistant", content }, finish_reason }] });

describe("detectDegradedSuccessResponse", () => {
  it("flags plain overload placeholder text", () => {
    const result = detectDegradedSuccessResponse(
      "The AI service is temporarily overloaded. Please try again in a moment.",
      FREE,
    );
    expect(result).toBeDefined();
  });

  it("flags overload placeholder inside successful chat response JSON", () => {
    const payload = JSON.stringify({
      choices: [
        {
          message: {
            role: "assistant",
            content: "The AI service is temporarily overloaded. Please try again in a moment.",
          },
        },
      ],
    });

    const result = detectDegradedSuccessResponse(payload, FREE);
    expect(result).toBeDefined();
  });

  it("flags known repetitive hallucination loop patterns", () => {
    const payload = JSON.stringify({
      choices: [
        {
          message: {
            role: "assistant",
            content: `The boxed is the response.

Yes.

The response is the text.

Yes.

The final answer is the boxed.

Yes.`,
          },
        },
      ],
    });

    const result = detectDegradedSuccessResponse(payload, FREE);
    expect(result).toBeDefined();
  });

  it("flags empty turn: no content and no tool_calls with finish_reason stop", () => {
    const payload = JSON.stringify({
      choices: [
        {
          message: { role: "assistant", content: "" },
          finish_reason: "stop",
        },
      ],
    });
    const result = detectDegradedSuccessResponse(payload, FREE);
    expect(result).toMatch(/empty turn/);
  });

  it("flags empty turn: null content, no tool_calls, finish_reason stop", () => {
    const payload = JSON.stringify({
      choices: [{ message: { role: "assistant", content: null }, finish_reason: "stop" }],
    });
    const result = detectDegradedSuccessResponse(payload, FREE);
    expect(result).toMatch(/empty turn/);
  });

  it("does not flag responses with tool_calls even if content is empty", () => {
    const payload = JSON.stringify({
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "read_file", arguments: "{}" } },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    });
    const result = detectDegradedSuccessResponse(payload, FREE);
    expect(result).toBeUndefined();
  });

  it("does not flag empty turn when finish_reason is not stop", () => {
    const payload = JSON.stringify({
      choices: [{ message: { role: "assistant", content: "" }, finish_reason: "length" }],
    });
    const result = detectDegradedSuccessResponse(payload, FREE);
    expect(result).toBeUndefined();
  });

  it.each([
    ["content parts", { role: "assistant", content: [{ type: "text", text: "hi" }] }],
    ["a refusal", { role: "assistant", content: null, refusal: "I can't help with that." }],
  ])("does not take %s for an empty turn", (_what, message) => {
    const payload = JSON.stringify({ choices: [{ message, finish_reason: "stop" }] });
    expect(detectDegradedSuccessResponse(payload, PAID)).toBeUndefined();
  });

  it("does not flag normal assistant responses", () => {
    const payload = JSON.stringify({
      choices: [
        {
          message: {
            role: "assistant",
            content: "Paris is the capital of France.",
          },
        },
      ],
    });

    const result = detectDegradedSuccessResponse(payload, FREE);
    expect(result).toBeUndefined();
  });
});

describe("empty choices array", () => {
  // A 200 with `choices: []` carries no answer at all, and used to pass through
  // to the caller as a success. Distinct from the empty-turn case (a choice
  // whose content is blank). This is the shape a relay produces when it reports
  // upstream congestion in the envelope rather than the body — blockrun #448
  // measured it at roughly 3 in 15 calls on nemotron-3-ultra-550b, which is
  // cascade rung 6.
  it("treats an empty choices array as degraded", () => {
    expect(detectDegradedSuccessResponse(JSON.stringify({ id: "x", choices: [] }), PAID)).toContain(
      "no choices",
    );
  });

  it("leaves responses without a choices key alone", () => {
    // Image, audio and embedding responses have no `choices` and must not be
    // swept up by this check.
    expect(
      detectDegradedSuccessResponse(
        JSON.stringify({ created: 1, data: [{ url: "http://x/y.png" }] }),
        FREE,
      ),
    ).toBeUndefined();
  });
});

describe("a paid attempt is judged on shape, never on words", () => {
  // A 200 on a paid attempt has settled, so it never falls back (the proxy
  // side: proxy.paid-empty-answer.test.ts). The assistant's text is whatever
  // the model was led to write (a quoted web page, a tool result), so it must
  // not be able to turn a paid answer into an error either.
  const placeholder = "The AI service is temporarily overloaded. Please try again in a moment.";
  const loop = `The boxed is the response.

Yes.

The response is the text.

Yes.

The final answer is the boxed.

Yes.`;

  it("ignores a placeholder in the assistant's text", () => {
    expect(detectDegradedSuccessResponse(chat(placeholder), PAID)).toBeUndefined();
    expect(
      detectDegradedSuccessResponse(chat(`The page says: "${placeholder}"`), PAID),
    ).toBeUndefined();
  });

  it("ignores a repetition loop in the assistant's text", () => {
    expect(detectDegradedSuccessResponse(chat(loop), PAID)).toBeUndefined();
  });

  it("ignores the words even when the placeholder sits in a tool call's arguments", () => {
    // The old raw-body match ran over the whole JSON string, arguments included.
    const payload = JSON.stringify({
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "c1",
                type: "function",
                function: { name: "save_note", arguments: JSON.stringify({ text: placeholder }) },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    });
    expect(detectDegradedSuccessResponse(payload, PAID)).toBeUndefined();
  });

  it("ignores a body that is not JSON", () => {
    expect(detectDegradedSuccessResponse(placeholder, PAID)).toBeUndefined();
  });

  it("still reports an error envelope, no choices, or an empty turn", () => {
    expect(
      detectDegradedSuccessResponse(
        JSON.stringify({ error: { message: "Service temporarily overloaded", code: 503 } }),
        PAID,
      ),
    ).toBeDefined();
    expect(detectDegradedSuccessResponse(JSON.stringify({ choices: [] }), PAID)).toContain(
      "no choices",
    );
    expect(detectDegradedSuccessResponse(chat(""), PAID)).toMatch(/empty turn/);
  });

  it("still reads the words of a free attempt, which costs nothing to repeat", () => {
    expect(detectDegradedSuccessResponse(chat(placeholder), FREE)).toBeDefined();
    expect(detectDegradedSuccessResponse(chat(loop), FREE)).toBeDefined();
  });
});
