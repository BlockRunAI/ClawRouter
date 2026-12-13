import { describe, expect, it } from "vitest";

import { DEFAULT_MODEL_CAPABILITIES } from "@blockrun/router-core";

import {
  BLOCKRUN_MODELS,
  MODEL_ALIASES,
  OPENCLAW_MODELS,
  VISIBLE_OPENCLAW_MODELS,
  resolveModelAlias,
} from "./models.js";
import { TOP_MODELS } from "./top-models.js";

describe("resolveModelAlias", () => {
  it("maps Claude aliases to current flagship versions", () => {
    // Sonnet → 5.5, Opus → 5.5 (generation refresh 2026-11-27), Haiku → 4.5
    expect(resolveModelAlias("claude")).toBe("anthropic/claude-sonnet-5.5");
    expect(resolveModelAlias("br-sonnet")).toBe("anthropic/claude-sonnet-5.5");
    expect(resolveModelAlias("sonnet")).toBe("anthropic/claude-sonnet-5.5");
    expect(resolveModelAlias("anthropic/sonnet")).toBe("anthropic/claude-sonnet-5.5");
    expect(resolveModelAlias("anthropic/claude")).toBe("anthropic/claude-sonnet-5.5");
    expect(resolveModelAlias("opus")).toBe("anthropic/claude-opus-5.5");
    // Promoted 2026-12-05: 5.5 is a tenth of 4.5's price with a larger envelope.
    expect(resolveModelAlias("haiku")).toBe("anthropic/claude-haiku-5.5");
    expect(resolveModelAlias("anthropic/haiku")).toBe("anthropic/claude-haiku-5.5");
    // Version pins stay on 4.5.
    expect(resolveModelAlias("haiku-4")).toBe("anthropic/claude-haiku-4.5");
    expect(resolveModelAlias("haiku-4.5")).toBe("anthropic/claude-haiku-4.5");
    expect(resolveModelAlias("anthropic/claude-haiku-4-5")).toBe("anthropic/claude-haiku-4.5");
  });

  it("maps gpt5 shorthand to the stable GPT-5.6 Terra tier (not the flaky Sol tier — #202)", () => {
    expect(resolveModelAlias("gpt5")).toBe("openai/gpt-5.6-terra");
    expect(resolveModelAlias("gpt-5.6")).toBe("openai/gpt-5.6-terra");
    expect(resolveModelAlias("openai/gpt-5.6")).toBe("openai/gpt-5.6-terra");
  });

  it("keeps explicit GPT-5.6 tier pins routable to their exact tier", () => {
    expect(resolveModelAlias("gpt-5.6-sol")).toBe("openai/gpt-5.6-sol");
    expect(resolveModelAlias("gpt-5.6-terra")).toBe("openai/gpt-5.6-terra");
    expect(resolveModelAlias("gpt-5.6-luna")).toBe("openai/gpt-5.6-luna");
  });

  it("maps bare Gemini Pro shorthands to the current Pro model", () => {
    expect(resolveModelAlias("gemini-pro")).toBe("google/gemini-3.1-pro");
    expect(resolveModelAlias("gemini-3-pro")).toBe("google/gemini-3.1-pro");
    expect(resolveModelAlias("gemini-3.1-pro")).toBe("google/gemini-3.1-pro");
    // The delisted -preview ids keep redirecting rather than 400ing
    expect(resolveModelAlias("gemini-3-pro-preview")).toBe("google/gemini-3.1-pro");
    expect(resolveModelAlias("google/gemini-3-pro-preview")).toBe("google/gemini-3.1-pro");
  });

  it("keeps the canonical Gemini Pro catalog entry unshadowed by the bare alias", () => {
    // Bare alias keys are advertised as their own /v1/models rows; slash-prefixed
    // ones shadow the catalog entry. `gemini-3.1-pro` is bare, so the real
    // `google/gemini-3.1-pro` entry (with its true pricing) must survive.
    const ids = OPENCLAW_MODELS.map((m) => m.id);
    expect(ids).toContain("google/gemini-3.1-pro");
    expect(ids).toContain("gemini-3.1-pro");
    expect(BLOCKRUN_MODELS.some((m) => m.id === "google/gemini-3.1-pro")).toBe(true);
  });

  // grok → 4.5 was a deliberate cost decision over 4.3: it buys a direct-xAI SKU; 4.3 is
  // OpenRouter-only and silently drops Live Search. grok → 4.7 (2026-11-27) is
  // cost-neutral: same $2/$6 and the same 500K/16K envelope as 4.5.
  it("maps the generic grok shorthand to the 4.7 flagship, with 4.5 and 4.3 still pinnable", () => {
    const price = (id: string) => BLOCKRUN_MODELS.find((m) => m.id === id)!;
    expect(price("xai/grok-4.7")).toMatchObject({
      inputPrice: price("xai/grok-4.5").inputPrice,
      outputPrice: price("xai/grok-4.5").outputPrice,
      contextWindow: price("xai/grok-4.5").contextWindow,
      maxOutput: price("xai/grok-4.5").maxOutput,
    });
    expect(resolveModelAlias("grok")).toBe("xai/grok-4.7");
    expect(resolveModelAlias("grok-4.5")).toBe("xai/grok-4.5");
    expect(resolveModelAlias("grok-4-5")).toBe("xai/grok-4.5");
    expect(resolveModelAlias("grok-4.3")).toBe("xai/grok-4.3");
  });

  it("resolves aliases even when sent with blockrun/ prefix", () => {
    expect(resolveModelAlias("blockrun/claude")).toBe("anthropic/claude-sonnet-5.5");
    expect(resolveModelAlias("blockrun/sonnet-4.6")).toBe("anthropic/claude-sonnet-4.6");
    expect(resolveModelAlias("blockrun/opus")).toBe("anthropic/claude-opus-5.5");
  });

  it("keeps explicit version pins routable, promotes generic opus-4 to 4-series flagship 4.8", () => {
    expect(resolveModelAlias("anthropic/claude-sonnet-4")).toBe("anthropic/claude-sonnet-4.6");
    // `opus-4` names the 4-series generation, so it stays on 4.8 even though the
    // bare `opus` alias has moved on to Opus 5.5 (the gateway's MODEL_REDIRECTS
    // sends claude-opus-4 to 4.8 too). Same for `sonnet-4` → 4.6.
    expect(resolveModelAlias("sonnet-4")).toBe("anthropic/claude-sonnet-4.6");
    expect(resolveModelAlias("anthropic/claude-opus-4")).toBe("anthropic/claude-opus-4.8");
    expect(resolveModelAlias("opus-4")).toBe("anthropic/claude-opus-4.8");
    expect(resolveModelAlias("opus-4.8")).toBe("anthropic/claude-opus-4.8");
    expect(resolveModelAlias("anthropic/claude-opus-4-8")).toBe("anthropic/claude-opus-4.8");
    // Explicit version pins must stay on their version, not upgrade to the flagship.
    expect(resolveModelAlias("opus-4.7")).toBe("anthropic/claude-opus-4.7");
    expect(resolveModelAlias("anthropic/claude-opus-4-7")).toBe("anthropic/claude-opus-4.7");
    // 4.5 is a distinct model in blockrun (200K context, smaller than 4.6/4.7/4.8's 1M);
    // the explicit pin must be preserved end-to-end, not silently upgraded.
    expect(resolveModelAlias("anthropic/claude-opus-4.5")).toBe("anthropic/claude-opus-4.5");
    expect(resolveModelAlias("anthropic/claude-opus-4-5")).toBe("anthropic/claude-opus-4.5");
    expect(resolveModelAlias("anthropic/claude-opus-4-6")).toBe("anthropic/claude-opus-4.6");
  });

  it("strips openai/ prefix from virtual routing profiles (issue #78)", () => {
    // OpenClaw sends virtual profiles as "openai/eco", "openai/auto", etc.
    expect(resolveModelAlias("openai/eco")).toBe("eco");
    expect(resolveModelAlias("openai/free")).toBe("free/nemotron-3.5-lightning"); // "free" is an alias, not a virtual profile
    expect(resolveModelAlias("openai/auto")).toBe("auto");
    expect(resolveModelAlias("openai/premium")).toBe("premium");
  });

  it("strips openai/ prefix from aliases", () => {
    expect(resolveModelAlias("openai/claude")).toBe("anthropic/claude-sonnet-5.5");
    expect(resolveModelAlias("openai/sonnet")).toBe("anthropic/claude-sonnet-5.5");
  });

  it("redirects delisted grok-code-fast-1 IDs to deepseek", () => {
    expect(resolveModelAlias("xai/grok-code-fast-1")).toBe("deepseek/deepseek-chat");
    expect(resolveModelAlias("blockrun/xai/grok-code-fast-1")).toBe("deepseek/deepseek-chat");
    expect(resolveModelAlias("grok-code-fast-1")).toBe("deepseek/deepseek-chat");
  });

  it("promotes bare opus to Opus 5.5 while every 5 and 4.x pin stays routable", () => {
    // Opus 5.5 takes the bare alias because the move can only lower a quote:
    // $4/$20 against Opus 5's $5/$25, with the same 1M/128K envelope — so no
    // per-call-cap wallet can be pushed through its cap. (Opus 4.8 → 5 was
    // cost-neutral on the same argument.) Contrast `kimi`, deliberately left on
    // K2.7 because K3 is ~5x the price.
    const opus5 = BLOCKRUN_MODELS.find((m) => m.id === "anthropic/claude-opus-5")!;
    const opus55 = BLOCKRUN_MODELS.find((m) => m.id === "anthropic/claude-opus-5.5")!;
    expect(opus55.inputPrice).toBeLessThanOrEqual(opus5.inputPrice);
    expect(opus55.outputPrice).toBeLessThanOrEqual(opus5.outputPrice);
    expect(opus55.contextWindow).toBe(opus5.contextWindow);
    expect(opus55.maxOutput).toBe(opus5.maxOutput);

    for (const alias of ["opus", "anthropic/opus", "blockrun/opus", "openai/opus"]) {
      expect(resolveModelAlias(alias), alias).toBe("anthropic/claude-opus-5.5");
    }
    // Explicit Opus 5 pins keep naming Opus 5.
    for (const alias of [
      "opus-5",
      "opus-5.0",
      "opus-5-0",
      "anthropic/claude-opus-5.0",
      "anthropic/claude-opus-5-0",
    ]) {
      expect(resolveModelAlias(alias), alias).toBe("anthropic/claude-opus-5");
    }
    // The catalog id must survive resolution untouched — it is not an alias key.
    expect(resolveModelAlias("anthropic/claude-opus-5")).toBe("anthropic/claude-opus-5");

    // Cost-stability callers pinned to a 4.x version keep that version.
    expect(resolveModelAlias("opus-4.8")).toBe("anthropic/claude-opus-4.8");
    expect(resolveModelAlias("anthropic/claude-opus-4-8")).toBe("anthropic/claude-opus-4.8");
    expect(resolveModelAlias("opus-4.7")).toBe("anthropic/claude-opus-4.7");
    expect(resolveModelAlias("opus-4.6")).toBe("anthropic/claude-opus-4.6");
    expect(resolveModelAlias("anthropic/claude-opus-4.5")).toBe("anthropic/claude-opus-4.5");
  });

  it("keeps sonnet-4.5 and sonnet-4.6 as distinct pins while bare sonnet moves to 5.5", () => {
    // BlockRun hosts 4.5 as a separate public model ($3/$15) — the pin must
    // not silently upgrade to 4.6.
    expect(resolveModelAlias("sonnet-4.5")).toBe("anthropic/claude-sonnet-4.5");
    expect(resolveModelAlias("anthropic/claude-sonnet-4-5")).toBe("anthropic/claude-sonnet-4.5");
    expect(BLOCKRUN_MODELS.some((m) => m.id === "anthropic/claude-sonnet-4.5")).toBe(true);
    expect(resolveModelAlias("sonnet-4.6")).toBe("anthropic/claude-sonnet-4.6");
    expect(resolveModelAlias("sonnet-4-6")).toBe("anthropic/claude-sonnet-4.6");
    expect(resolveModelAlias("anthropic/claude-sonnet-4-6")).toBe("anthropic/claude-sonnet-4.6");
    // Sonnet 5.5 is cheaper than 4.6 with the same 1M/128K envelope, so the
    // bare-alias move can only lower a quote.
    const s46 = BLOCKRUN_MODELS.find((m) => m.id === "anthropic/claude-sonnet-4.6")!;
    const s55 = BLOCKRUN_MODELS.find((m) => m.id === "anthropic/claude-sonnet-5.5")!;
    expect(s55.inputPrice).toBeLessThanOrEqual(s46.inputPrice);
    expect(s55.outputPrice).toBeLessThanOrEqual(s46.outputPrice);
    expect(s55.contextWindow).toBe(s46.contextWindow);
    expect(s55.maxOutput).toBe(s46.maxOutput);
    expect(resolveModelAlias("sonnet")).toBe("anthropic/claude-sonnet-5.5");
  });

  it("registers Qwen3.7 Max with its public aliases and gateway pricing", () => {
    const qwen = BLOCKRUN_MODELS.find((model) => model.id === "qwen/qwen3.7-max");

    // Full-shape equality, not toMatchObject — a subset match cannot fail on a
    // stray `deprecated` / `fallbackModel` / `flatPrice` sneaking onto the entry.
    expect(qwen).toEqual({
      id: "qwen/qwen3.7-max",
      name: "Qwen3.7 Max",
      version: "3.7-max",
      inputPrice: 1.475,
      outputPrice: 4.425,
      contextWindow: 1_000_000,
      maxOutput: 65_536,
      reasoning: true,
      agentic: true,
      toolCalling: true,
    });

    // Every advertised pin resolves, including both punctuation conventions.
    expect(resolveModelAlias("qwen3.7-max")).toBe("qwen/qwen3.7-max");
    expect(resolveModelAlias("qwen-3.7-max")).toBe("qwen/qwen3.7-max");
    expect(resolveModelAlias("qwen3-7-max")).toBe("qwen/qwen3.7-max");
  });

  it("leaves bare `qwen` unbound so it cannot silently bill a free-tier caller", () => {
    // Every other qwen* shorthand is FREE. Binding the shortest name to the
    // $1.475/$4.425 flagship would re-price callers who typed it expecting the
    // free tier — same precedent as generic `kimi`, which stays on K2.7.
    expect(resolveModelAlias("qwen")).toBe("qwen");
    for (const alias of ["qwen-coder", "qwen-thinking", "qwen3-next", "qwen3.5-122b"]) {
      expect(resolveModelAlias(alias)).toMatch(/^free\//);
    }
  });

  it("advertises Qwen3.7 Max in the picker", () => {
    expect(TOP_MODELS).toContain("qwen/qwen3.7-max");
    expect(VISIBLE_OPENCLAW_MODELS.map((m) => m.id)).toContain("qwen/qwen3.7-max");
  });

  it("registers GPT-5.5 Pro with gateway pricing and the max-compute shape", () => {
    // Full-shape equality — a subset match cannot fail on a stray flag.
    expect(BLOCKRUN_MODELS.find((m) => m.id === "openai/gpt-5.5-pro")).toEqual({
      id: "openai/gpt-5.5-pro",
      name: "GPT-5.5 Pro",
      version: "5.5",
      inputPrice: 30.0,
      outputPrice: 180.0,
      contextWindow: 1_050_000,
      maxOutput: 128_000,
      reasoning: true,
      vision: true,
      toolCalling: true,
    });
    expect(resolveModelAlias("gpt-5.5-pro")).toBe("openai/gpt-5.5-pro");
    // Catalog id is not an alias key — it must survive resolution untouched.
    expect(resolveModelAlias("openai/gpt-5.5-pro")).toBe("openai/gpt-5.5-pro");
    // Pro tier is deliberately NOT `agentic` (mirrors gpt-5.4-pro): max-compute
    // latency makes it a poor multi-step autonomous pick.
    expect(BLOCKRUN_MODELS.find((m) => m.id === "openai/gpt-5.5-pro")?.agentic).toBeUndefined();
    expect(TOP_MODELS).toContain("openai/gpt-5.5-pro");
  });

  it("registers ChatGPT Instant under the rolling chat-latest id", () => {
    expect(BLOCKRUN_MODELS.find((m) => m.id === "openai/chat-latest")).toEqual({
      id: "openai/chat-latest",
      name: "ChatGPT Instant (GPT-5.5)",
      version: "5.5",
      inputPrice: 5.0,
      outputPrice: 30.0,
      contextWindow: 128_000,
      maxOutput: 128_000,
      vision: true,
      toolCalling: true,
    });
    expect(resolveModelAlias("chat-latest")).toBe("openai/chat-latest");
    expect(resolveModelAlias("chatgpt")).toBe("openai/chat-latest");
    expect(resolveModelAlias("openai/chat-latest")).toBe("openai/chat-latest");
    // Chat/vision only upstream — claiming reasoning would mis-route it into the
    // REASONING tier and inflate its per-model timeout.
    const instant = BLOCKRUN_MODELS.find((m) => m.id === "openai/chat-latest");
    expect(instant?.reasoning).toBeUndefined();
    expect(instant?.agentic).toBeUndefined();
    // Deliberately NOT in the picker: a rolling alias is a pin-on-purpose model,
    // not a curated default (same treatment as sonnet-4.5 / opus-4.6).
    expect(TOP_MODELS).not.toContain("openai/chat-latest");
  });
});

describe("capability flags vs blockrun's catalog", () => {
  // `vision` gates filterByVision() — an under-claim drops the model from the
  // candidate pool on image requests; an over-claim routes an image to a model
  // that cannot read it. `reasoning` enrolls the id in REASONING_MODEL_IDS,
  // which triples the per-model timeout (60s -> 180s) on a hung upstream.
  // Both were silently drifting from blockrun's categories until the 2026-07-25
  // audit, so the resolved set is pinned here rather than left to drift again.

  it("marks every max-compute Pro tier vision-capable", () => {
    // Missing on 5.2-pro/5.4-pro until 2026-07-25 — blockrun lists vision on
    // both, so image requests were skipping them for no reason.
    for (const id of ["openai/gpt-5.2-pro", "openai/gpt-5.4-pro", "openai/gpt-5.5-pro"]) {
      expect(BLOCKRUN_MODELS.find((m) => m.id === id)?.vision).toBe(true);
    }
  });

  it("marks thinking-capable models as reasoning so they get the 180s timeout", () => {
    for (const id of [
      "google/gemini-3-flash-preview",
      "free/nemotron-3.5-lightning",
      "free/nemotron-3-nano-omni-30b-a3b-reasoning",
      "free/nemotron-3-ultra-550b",
      "free/north-mini-code",
      "zai/glm-5.3",
      "zai/glm-5.3-flash",
      "zai/glm-5",
      "zai/glm-5.1",
      "zai/glm-5.2",
      "zai/glm-5-turbo",
    ]) {
      expect(BLOCKRUN_MODELS.find((m) => m.id === id)?.reasoning).toBe(true);
    }
  });

  it("keeps vision on gemini-2.5-flash-lite, which blockrun does not tag", () => {
    // 3 of 3 proxy probes on 2026-08-31 with a 64x64 solid-red PNG answered
    // "Red", served as itself. This is the cheapest paid model in the catalog
    // and router-core's eco SIMPLE cheapest-paid rung, so without the flag
    // filterByVision() pushed every image request past it to something dearer.
    expect(BLOCKRUN_MODELS.find((m) => m.id === "google/gemini-2.5-flash-lite")?.vision).toBe(true);
  });

  it("keeps vision on Claude models that blockrun's catalog under-claims", () => {
    // blockrun lists haiku-4.5 as chat+coding and sonnet-4.6 as
    // chat+coding+reasoning — neither carries `vision`. That is an upstream
    // catalog bug, not a ClawRouter over-claim: a live gateway probe on
    // 2026-07-25 sent an image to claude-haiku-4.5 and it answered correctly.
    // Dropping the flag to "match" blockrun would break image routing to the
    // premium REASONING and agentic COMPLEX/REASONING primaries.
    for (const id of ["anthropic/claude-haiku-4.5", "anthropic/claude-sonnet-4.6"]) {
      expect(BLOCKRUN_MODELS.find((m) => m.id === id)?.vision).toBe(true);
    }
  });

  it("claims vision on only the free model that proved it — the flag routes real image turns", () => {
    // 2026-08-31. Both gateways' catalogs advertise vision on the free tier and
    // blockrun #448 cites an 8x8 PNG answering "Red", but a properly-sized
    // 64x64 solid-red probe does not hold up: nano-omni was 1 of 4 correct on
    // Base and answered "white" twice on sol (once with the response's own
    // `model` field showing a silent fallback to a text model), and
    // llama-3.2-11b-vision said "I'm unable to see the image" on 3 of 3 while a
    // plain-text control passed. Independently confirmed on Solana by the
    // blockrun-sol owner.
    //
    // This is not cosmetic: `vision` is what filterByVision() uses to AIM image
    // turns at a model. An HTTP 200 carrying a confident wrong colour is worse
    // than having no free vision, because there is no error to branch on. If a
    // future probe comes back correct on both chains, restore the flag with the
    // probe recorded here — do not restore it from a catalog `categories` list.
    //
    // 2026-11-05: free/nemotron-3.5-bolt passed that bar, 8 of 8 on 64x64 PNGs
    // across Base and Solana, each answered by Bolt itself.
    const freeWithVision = BLOCKRUN_MODELS.filter((m) => m.inputPrice === 0 && m.vision);
    //
    // 2026-12-05: free/step-5-preview passed the same bar, 8 of 8 (red, blue,
    // green, yellow on Base and Solana), every response's `model` field naming
    // Step 5 itself.
    expect(freeWithVision.map((m) => m.id).sort()).toEqual([
      "free/nemotron-3.5-bolt",
      "free/step-5-preview",
    ]);
  });

  it("marks MiniMax M3 vision-capable so image_url requests reach it", () => {
    // blockrun's catalog lists M3 as chat+reasoning+coding with no `vision`
    // category, but that is an upstream under-claim (same class as the Claude
    // models above): a live gateway probe on 2026-08-02 sent a two-color image
    // to minimax/minimax-m3 and it described both colors and their positions
    // correctly. Without the flag, filterByVision() excluded M3 whenever a
    // request carried an image_url content part. M2.7 is text-only upstream
    // and must stay without the flag.
    expect(BLOCKRUN_MODELS.find((m) => m.id === "minimax/minimax-m3")?.vision).toBe(true);
    expect(BLOCKRUN_MODELS.find((m) => m.id === "minimax/minimax-m2.7")?.vision).toBeUndefined();
  });
});

describe("OPENCLAW_MODELS integrity", () => {
  it("contains no duplicate ids (alias-shadowed catalog entries are excluded)", () => {
    const ids = OPENCLAW_MODELS.map((m) => m.id);
    const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
    expect(dupes).toEqual([]);
  });

  it("shows exactly one truthful `free` picker entry", () => {
    const freeEntries = VISIBLE_OPENCLAW_MODELS.filter((m) => m.id === "free");
    expect(freeEntries).toHaveLength(1);
    // The `free` alias resolves to nemotron-3.5-lightning; the picker label must
    // agree (the retired "Nemotron Ultra 253B" label shadowed it until v0.12.206,
    // "GPT-OSS 120B" outlived that model's death by two weeks until v0.12.250,
    // and "Step 3.7 Flash" outlived NVIDIA's 2026-08-30 sweep until v0.12.258).
    expect(freeEntries[0]!.name).toContain("Nemotron 3.5 Lightning");
  });

  it("advertises visible models in top-models order", () => {
    expect(VISIBLE_OPENCLAW_MODELS).toHaveLength(TOP_MODELS.length);
    expect(VISIBLE_OPENCLAW_MODELS.map((m) => m.id)).toEqual(TOP_MODELS);
  });
});

describe("2026-10 gateway catalog sync (blockrun #781)", () => {
  // Rates, context and max output from blockrun.ai/api/v1/models on 2026-10-02
  // (identical on sol.blockrun.ai). estimateAmount() returns undefined for an
  // id this catalog does not carry, which skips the balance pre-check and the
  // maxCostPerRun gate — so a gateway model missing here is a cost-cap hole.
  const expected: Array<[string, number, number, number, number]> = [
    ["openai/gpt-6-astra", 10, 50, 1_050_000, 128_000],
    ["openai/gpt-6-sol", 2, 10, 1_050_000, 128_000],
    ["openai/gpt-6-luna", 0.1, 0.5, 1_050_000, 128_000],
    ["openai/gpt-5.1", 1.25, 10, 400_000, 128_000],
    ["anthropic/claude-fable-5.1", 10, 50, 1_000_000, 128_000],
    ["anthropic/claude-opus-5.5", 4, 20, 1_000_000, 128_000],
    ["anthropic/claude-sonnet-5.5", 2, 10, 1_000_000, 128_000],
    ["xai/grok-4.6", 2, 6, 500_000, 16_384],
    ["xai/grok-4.7", 2, 6, 500_000, 16_384],
  ];

  it.each(expected)("carries %s at gateway pricing", (id, input, output, ctx, maxOut) => {
    const m = BLOCKRUN_MODELS.find((x) => x.id === id);
    expect(m).toBeDefined();
    expect(m).toMatchObject({
      inputPrice: input,
      outputPrice: output,
      contextWindow: ctx,
      maxOutput: maxOut,
      reasoning: true,
      vision: true,
      toolCalling: true,
    });
    expect(m?.deprecated).toBeUndefined();
    // Catalog ids must not be alias keys — a key shadows the entry.
    expect(resolveModelAlias(id)).toBe(id);
    expect(TOP_MODELS).toContain(id);
  });

  it("resolves the explicit pins, including the dashed Anthropic spellings", () => {
    const pins: Record<string, string> = {
      "gpt-6-astra": "openai/gpt-6-astra",
      "gpt-6-sol": "openai/gpt-6-sol",
      "gpt-6-luna": "openai/gpt-6-luna",
      "gpt-5.1": "openai/gpt-5.1",
      "openai/gpt-5.1": "openai/gpt-5.1",
      "fable-5.1": "anthropic/claude-fable-5.1",
      "anthropic/claude-fable-5-1": "anthropic/claude-fable-5.1",
      "opus-5.5": "anthropic/claude-opus-5.5",
      "anthropic/claude-opus-5-5": "anthropic/claude-opus-5.5",
      "sonnet-5.5": "anthropic/claude-sonnet-5.5",
      "anthropic/claude-sonnet-5-5": "anthropic/claude-sonnet-5.5",
      "grok-4.6": "xai/grok-4.6",
      "grok-4-7": "xai/grok-4.7",
      "blockrun/grok-4.7": "xai/grok-4.7",
    };
    for (const [alias, target] of Object.entries(pins)) {
      expect(resolveModelAlias(alias), alias).toBe(target);
    }
  });

  it("moves the bare family shorthands only by the owner-approved generation refresh", () => {
    // Promoting a bare alias is a product decision, not part of a catalog sync.
    // 2026-11-27 (owner-approved): sonnet/opus/grok/nano follow router-core
    // 53fe783 to same-or-cheaper successors. Fable stays on 5 (5.2 is
    // Base-only), and gpt5 stays on Terra.
    expect(resolveModelAlias("opus")).toBe("anthropic/claude-opus-5.5");
    expect(resolveModelAlias("sonnet")).toBe("anthropic/claude-sonnet-5.5");
    expect(resolveModelAlias("fable")).toBe("anthropic/claude-fable-5");
    expect(resolveModelAlias("fable-5")).toBe("anthropic/claude-fable-5");
    expect(resolveModelAlias("anthropic/fable")).toBe("anthropic/claude-fable-5");
    expect(resolveModelAlias("grok")).toBe("xai/grok-4.7");
    expect(resolveModelAlias("nano")).toBe("openai/gpt-6-luna");
    expect(resolveModelAlias("gpt-5.4-nano")).toBe("openai/gpt-5.4-nano");
    expect(resolveModelAlias("gpt5")).toBe("openai/gpt-5.6-terra");
    expect(resolveModelAlias("gpt-6")).toBe("gpt-6");
  });

  it("corrects the rates the gateway changed", () => {
    expect(BLOCKRUN_MODELS.find((m) => m.id === "anthropic/claude-sonnet-5")).toMatchObject({
      inputPrice: 2,
      outputPrice: 10,
    });
    expect(
      BLOCKRUN_MODELS.find((m) => m.id === "deepseek/deepseek-v4-flash-vision-exp"),
    ).toMatchObject({ inputPrice: 0.3, outputPrice: 1.2 });
  });

  it("retires tencent/hy3 from the picker but keeps the pin routable", () => {
    const hy3 = BLOCKRUN_MODELS.find((m) => m.id === "tencent/hy3");
    expect(hy3).toMatchObject({ deprecated: true, fallbackModel: "qwen/qwen3.7-flash" });
    expect(TOP_MODELS).not.toContain("tencent/hy3");
    expect(resolveModelAlias("hy3")).toBe("tencent/hy3");
  });
});

describe("2026-10-20 live catalog sync", () => {
  // Rates, context and max output from blockrun.ai/api/v1/models on 2026-10-20;
  // capability flags from the gateway's own categories (src/lib/models.ts).
  const expected: Array<[string, number, number, number, number, boolean, boolean]> = [
    ["openai/gpt-6.1-sol", 2, 10, 1_050_000, 128_000, true, true],
    ["qwen/qwen3.8-max", 2, 6, 1_000_000, 131_072, true, false],
    ["tencent/hy4-preview", 0.834, 2.501, 1_048_576, 64_000, true, false],
    ["mistral/mistral-large-4", 1.36, 4.18, 524_288, 262_144, true, true],
    ["poolside/laguna-s-2.1", 0.09, 0.18, 1_048_576, 131_072, false, false],
    // free/muse-glimmer-30b was here until its 2026-12-04 retirement — see the
    // 2026-12-05 sync below.
  ];

  it.each(expected)(
    "carries %s at gateway pricing",
    (id, input, output, ctx, maxOut, reasoning, vision) => {
      const m = BLOCKRUN_MODELS.find((x) => x.id === id);
      expect(m).toMatchObject({
        inputPrice: input,
        outputPrice: output,
        contextWindow: ctx,
        maxOutput: maxOut,
      });
      expect(m?.reasoning ?? false).toBe(reasoning);
      expect(m?.vision ?? false).toBe(vision);
      expect(m?.deprecated).toBeUndefined();
      // Catalog ids must not be alias keys — a key shadows the entry.
      expect(resolveModelAlias(id)).toBe(id);
      expect(TOP_MODELS).toContain(id);
    },
  );

  it("sets toolCalling only where a structured tool_calls probe is on record", () => {
    const tools = (id: string) => BLOCKRUN_MODELS.find((m) => m.id === id)?.toolCalling;
    expect(tools("openai/gpt-6.1-sol")).toBe(true);
    expect(tools("mistral/mistral-large-4")).toBe(true);
    // Qwen3.8 Max and Hy4 Preview: router-core 92f77ec's funded re-probe.
    expect(tools("qwen/qwen3.8-max")).toBe(true);
    expect(tools("tencent/hy4-preview")).toBe(true);
    expect(tools("poolside/laguna-s-2.1")).toBeUndefined();
    expect(tools("free/muse-glimmer-30b")).toBeUndefined();
  });

  it("resolves the explicit pins", () => {
    const pins: Record<string, string> = {
      "gpt-6.1-sol": "openai/gpt-6.1-sol",
      "qwen3.8-max": "qwen/qwen3.8-max",
      "qwen-3.8-max": "qwen/qwen3.8-max",
      hy4: "tencent/hy4-preview",
      "hy4-preview": "tencent/hy4-preview",
      "mistral-large-4": "mistral/mistral-large-4",
      "laguna-s": "poolside/laguna-s-2.1",
      "grok-video-1.5": "xai/grok-imagine-video-1.5",
    };
    for (const [alias, target] of Object.entries(pins)) {
      expect(resolveModelAlias(alias), alias).toBe(target);
    }
  });

  it("does not move a short name that named a free or cheaper model", () => {
    expect(resolveModelAlias("laguna")).toBe("free/laguna-xs-2.1");
    expect(resolveModelAlias("mistral-large")).toBe("free/mistral-large-3-675b");
    expect(resolveModelAlias("tencent")).toBe("tencent/hy3");
    expect(resolveModelAlias("qwen")).toBe("qwen");
  });

  it("marks the ids the gateway retired with its own redirect target", () => {
    const retired: Record<string, string> = {
      "openai/gpt-5.3": "openai/gpt-5.2",
      "xai/grok-3": "xai/grok-4-1-fast-non-reasoning",
      "xai/grok-3-mini": "xai/grok-4-1-fast-non-reasoning",
      "xai/grok-4-fast-reasoning": "xai/grok-4-1-fast-reasoning",
      "xai/grok-4-fast-non-reasoning": "xai/grok-4-1-fast-non-reasoning",
      "xai/grok-2-vision": "xai/grok-4.3",
    };
    for (const [id, fallbackModel] of Object.entries(retired)) {
      expect(
        BLOCKRUN_MODELS.find((m) => m.id === id),
        id,
      ).toMatchObject({
        deprecated: true,
        fallbackModel,
      });
      expect(TOP_MODELS).not.toContain(id);
    }
    // The generic shorthand follows the redirect instead of chaining through it.
    expect(resolveModelAlias("grok-fast")).toBe("xai/grok-4-1-fast-reasoning");
  });

  it("keeps the EOL gpt-oss-120b off every default", () => {
    expect(resolveModelAlias("free")).toBe("free/nemotron-3.5-lightning");
    expect(TOP_MODELS).not.toContain("free/gpt-oss-120b");
    const generic = Object.entries(MODEL_ALIASES).filter(
      ([alias, target]) => target === "free/gpt-oss-120b" && !alias.includes("gpt"),
    );
    expect(generic).toEqual([]);
  });
});

describe("DeepSeek V4.1 Flash (2026-10-20)", () => {
  it("carries the paid id at the gateway's rate and pins it explicitly", () => {
    // $0.14/$0.28 at launch; the gateway's promotional $0.093/$0.186 since 2026-12-07 (CAT-116).
    expect(BLOCKRUN_MODELS.find((m) => m.id === "deepseek/deepseek-v4.1-flash")).toMatchObject({
      inputPrice: 0.093,
      outputPrice: 0.186,
      contextWindow: 1_048_576,
      maxOutput: 65_536,
      toolCalling: true,
    });
    expect(TOP_MODELS).toContain("deepseek/deepseek-v4.1-flash");
    expect(resolveModelAlias("deepseek-v4.1-flash")).toBe("deepseek/deepseek-v4.1-flash");
    expect(resolveModelAlias("deepseek")).toBe("deepseek/deepseek-v4.1-flash");
    expect(resolveModelAlias("deepseek-chat")).toBe("deepseek/deepseek-chat");
  });

  it("never moves a free-tier deepseek name onto the paid model", () => {
    for (const alias of ["deepseek-v4-flash", "v4-flash", "nvidia/deepseek-v4-flash"]) {
      expect(resolveModelAlias(alias), alias).toBe("free/nemotron-3.5-lightning");
    }
    // The gateway 400s nvidia/deepseek-v4-flash since 2026-10-20: nothing may alias to it.
    expect(Object.values(MODEL_ALIASES)).not.toContain("free/deepseek-v4-flash");
  });
});

describe("2026-11-24 retirements", () => {
  // The gateways redirect each id before pricing, so a shorthand that still
  // names one quietly reaches a different model. Shorthands follow the
  // redirect; the full ids stay as deprecated entries so pins stay priced.
  const retired: Record<string, string> = {
    "openai/o1": "openai/gpt-5.4-mini",
    "openai/o1-mini": "openai/gpt-5.4-mini",
    "openai/o3-mini": "openai/gpt-5.4-mini",
    "openai/o4-mini": "openai/gpt-5.4-mini",
    "google/gemini-3.5-flash": "google/gemini-3.6-flash",
    "free/north-mini-code": "free/laguna-xs-2.1",
    // 2026-12-01: Google retires Gemini 2.5.
    "google/gemini-2.5-pro": "google/gemini-3.8-flash",
    "google/gemini-2.5-flash": "google/gemini-3.5-flash-lite",
    // 2026-12-11: OpenAI shuts down o3 and gpt-5-mini. (gpt-5-nano too, but
    // the gateways keep serving it from Azure until 2027-02-09; see below.)
    "openai/o3": "openai/gpt-5.4-mini",
    "openai/gpt-5-mini": "openai/gpt-5.6-luna",
    // 2026-12-11: no provider serves MiMo V2.5 or V2.5 Pro (blockrun CAT-025b).
    "xiaomi/mimo-v2.5": "deepseek/deepseek-v4.1-flash",
    "xiaomi/mimo-v2.5-pro": "deepseek/deepseek-v4.1-flash",
  };

  it("marks each retired id with the gateway's redirect target and drops it from the picker", () => {
    for (const [id, fallbackModel] of Object.entries(retired)) {
      expect(
        BLOCKRUN_MODELS.find((m) => m.id === id),
        id,
      ).toMatchObject({ deprecated: true, fallbackModel });
      expect(TOP_MODELS, id).not.toContain(id);
      expect(
        VISIBLE_OPENCLAW_MODELS.map((m) => m.id),
        id,
      ).not.toContain(id);
      // The target is a live, listed model.
      const target = BLOCKRUN_MODELS.find((m) => m.id === fallbackModel);
      expect(target?.deprecated, fallbackModel).toBeUndefined();
      expect(TOP_MODELS, fallbackModel).toContain(fallbackModel);
    }
  });

  it("points the shorthands at the successor instead of chaining through the redirect", () => {
    const pins: Record<string, string> = {
      o1: "openai/gpt-5.4-mini",
      "o1-mini": "openai/gpt-5.4-mini",
      "openai/o1-mini": "openai/gpt-5.4-mini",
      "gemini-3.5-flash": "google/gemini-3.6-flash",
      "coder-free": "free/laguna-xs-2.1",
      "north-mini": "free/laguna-xs-2.1",
      "north-mini-code": "free/laguna-xs-2.1",
      gemini: "google/gemini-3.8-flash",
      flash: "google/gemini-3.5-flash-lite",
      o3: "openai/gpt-5.4-mini",
      mimo: "deepseek/deepseek-v4.1-flash",
      "mimo-v2.5": "deepseek/deepseek-v4.1-flash",
      "mimo-v2.5-pro": "deepseek/deepseek-v4.1-flash",
      "mimo-vision": "deepseek/deepseek-v4.1-flash",
      xiaomi: "deepseek/deepseek-v4.1-flash",
    };
    for (const [alias, target] of Object.entries(pins)) {
      expect(resolveModelAlias(alias), alias).toBe(target);
    }
  });

  it("leaves no bare shorthand resolving to a retired id", () => {
    const stale = Object.entries(MODEL_ALIASES).filter(
      ([alias, target]) => !alias.includes("/") && target in retired,
    );
    expect(stale).toEqual([]);
  });

  it("keeps the gpt-5-nano shorthand on gpt-5-nano, the cheapest live answer, until 2027-02-09", () => {
    // Owner decision 2026-11-24: the gateways do NOT redirect gpt-5-nano on
    // 2026-12-11. Azure serves it at $0.05/$0.40 until 2027-02-09, and every
    // live OpenAI model is dearer on input (gpt-6-luna is $0.10/$0.50).
    expect(resolveModelAlias("gpt-5-nano")).toBe("openai/gpt-5-nano");
    const nano = BLOCKRUN_MODELS.find((m) => m.id === "openai/gpt-5-nano")!;
    expect([nano.inputPrice, nano.outputPrice]).toEqual([0.05, 0.4]);
    for (const alt of ["openai/gpt-6-luna", "openai/gpt-5.4-nano"]) {
      const m = BLOCKRUN_MODELS.find((x) => x.id === alt)!;
      expect(m.inputPrice, alt).toBeGreaterThan(nano.inputPrice);
      expect(m.outputPrice, alt).toBeGreaterThan(nano.outputPrice);
    }
  });

  it("keeps the redirected successors priced no higher than what callers signed up for", () => {
    // A redirect that raises the bill is a product decision, not a retirement.
    const price = (id: string) => BLOCKRUN_MODELS.find((m) => m.id === id)!;
    for (const [id, target] of Object.entries(retired)) {
      if (id === "openai/o3-mini" || id === "openai/o4-mini" || id === "openai/o1-mini") {
        // $1.10/$4.40 -> $0.75/$4.50: the gateway's chosen nearest-price
        // successor costs more per output token, less per input token.
        continue;
      }
      expect(price(target).inputPrice, id).toBeLessThanOrEqual(price(id).inputPrice);
      expect(price(target).outputPrice, id).toBeLessThanOrEqual(price(id).outputPrice);
    }
  });
});

describe("GPT-6.2 Sol (router-core 53fe783 COMPLEX chains)", () => {
  // blockrun src/lib/models.ts, listed 2026-11-17: $2/$10, 1.05M context,
  // 128K output, reasoning + vision + tools.
  it("is carried at gateway pricing so the cost cap sees it", () => {
    expect(BLOCKRUN_MODELS.find((m) => m.id === "openai/gpt-6.2-sol")).toMatchObject({
      inputPrice: 2,
      outputPrice: 10,
      contextWindow: 1_050_000,
      maxOutput: 128_000,
      reasoning: true,
      vision: true,
      toolCalling: true,
    });
  });

  it("is pinnable and in the picker", () => {
    expect(resolveModelAlias("gpt-6.2-sol")).toBe("openai/gpt-6.2-sol");
    expect(resolveModelAlias("gpt-6-2-sol")).toBe("openai/gpt-6.2-sol");
    expect(resolveModelAlias("openai/gpt-6.2-sol")).toBe("openai/gpt-6.2-sol");
    expect(TOP_MODELS).toContain("openai/gpt-6.2-sol");
  });
});

describe("Gemini 4 Argon and Carbon at Google's standard rate (2026-12-01)", () => {
  // Google's 2/10 intro rate ended 2026-11-30; blockrun repriced both to 4/20
  // on 2026-12-01. A stale 2/10 here halves estimateAmount() and lets
  // maxCostPerRun run to twice its cap.
  it.each(["google/gemini-4-argon", "google/gemini-4-carbon"])("prices %s at 4/20", (id) => {
    expect(BLOCKRUN_MODELS.find((x) => x.id === id)).toMatchObject({
      inputPrice: 4,
      outputPrice: 20,
    });
  });
});

describe("router-core 53fe783 tool fallbacks (GPT-6.2 Astra, Gemini 4 Neon and Hydrogen)", () => {
  // blockrun src/lib/models.ts: Astra listed 2026-11-17 ($8/$40, 1.05M/128K),
  // Hydrogen 2026-11-17 ($1.50/$7.50, 1M/65K), Neon 2026-11-19 ($3/$15, 1M/65K).
  // All three are reasoning + vision + tools upstream.
  const entries: Array<[string, number, number, number, number]> = [
    ["openai/gpt-6.2-astra", 8, 40, 1_050_000, 128_000],
    ["google/gemini-4-neon", 3, 15, 1_048_576, 65_536],
    ["google/gemini-4-hydrogen", 1.5, 7.5, 1_048_576, 65_536],
  ];

  it.each(entries)(
    "carries %s at gateway pricing so the cost cap sees it",
    (id, i, o, ctx, out) => {
      const m = BLOCKRUN_MODELS.find((x) => x.id === id);
      expect(m).toMatchObject({
        inputPrice: i,
        outputPrice: o,
        contextWindow: ctx,
        maxOutput: out,
        reasoning: true,
        vision: true,
        toolCalling: true,
      });
      expect(m?.deprecated).toBeUndefined();
      expect(resolveModelAlias(id)).toBe(id);
      expect(TOP_MODELS).toContain(id);
    },
  );

  it("pins GPT-6.2 Astra explicitly", () => {
    expect(resolveModelAlias("gpt-6.2-astra")).toBe("openai/gpt-6.2-astra");
    expect(resolveModelAlias("gpt-6-2-astra")).toBe("openai/gpt-6.2-astra");
  });
});

describe("GPT-6.3 Astra (router-core ccd2d00 tool fallback)", () => {
  // blockrun src/lib/models.ts, listed 2026-12-11: $8/$40 (6.2 Astra's
  // price), 1.05M context, 128K output, reasoning + vision + tools.
  // router-core ccd2d00 gives it 6.2 Astra's rung in the verified tool
  // fallbacks, so it is a rescue candidate the cost cap has to price.
  const id = "openai/gpt-6.3-astra";

  it("is carried at gateway pricing so the cost cap sees it", () => {
    const m = BLOCKRUN_MODELS.find((x) => x.id === id);
    expect(m).toMatchObject({
      name: "GPT-6.3 Astra",
      inputPrice: 8,
      outputPrice: 40,
      contextWindow: 1_050_000,
      maxOutput: 128_000,
      reasoning: true,
      vision: true,
      agentic: true,
      toolCalling: true,
    });
    expect(m?.deprecated).toBeUndefined();
  });

  it("agrees with router-core's capability row", () => {
    expect(DEFAULT_MODEL_CAPABILITIES[id]).toMatchObject({
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      supportsTools: true,
      supportsVision: true,
    });
  });

  it("is pinnable and listed in the picker just ahead of GPT-6.2 Astra", () => {
    expect(resolveModelAlias("gpt-6.3-astra")).toBe(id);
    expect(resolveModelAlias("gpt-6-3-astra")).toBe(id);
    expect(resolveModelAlias(id)).toBe(id);
    expect(TOP_MODELS).toContain(id);
    expect(TOP_MODELS).toContain("openai/gpt-6.2-astra");
    expect(TOP_MODELS.indexOf(id)).toBe(TOP_MODELS.indexOf("openai/gpt-6.2-astra") - 1);
  });

  it("leaves GPT-6.2 Astra pinned to 6.2", () => {
    expect(resolveModelAlias("gpt-6.2-astra")).toBe("openai/gpt-6.2-astra");
    expect(resolveModelAlias("gpt-6-2-astra")).toBe("openai/gpt-6.2-astra");
  });
});

describe("GPT-6.1 Terra (router-core 92f77ec tool fallback)", () => {
  // blockrun src/lib/models.ts, listed 2026-11-27: $1/$5, 1.05M context,
  // 128K output, reasoning + vision. router-core 92f77ec tool-verified it, so
  // it is a rescue candidate the cost cap has to be able to price.
  it("is carried at gateway pricing so the cost cap sees it", () => {
    const m = BLOCKRUN_MODELS.find((x) => x.id === "openai/gpt-6.1-terra");
    expect(m).toMatchObject({
      inputPrice: 1,
      outputPrice: 5,
      contextWindow: 1_050_000,
      maxOutput: 128_000,
      reasoning: true,
      vision: true,
      toolCalling: true,
    });
    expect(m?.deprecated).toBeUndefined();
  });

  it("is pinnable and in the picker", () => {
    expect(resolveModelAlias("gpt-6.1-terra")).toBe("openai/gpt-6.1-terra");
    expect(resolveModelAlias("gpt-6-1-terra")).toBe("openai/gpt-6.1-terra");
    expect(resolveModelAlias("openai/gpt-6.1-terra")).toBe("openai/gpt-6.1-terra");
    expect(TOP_MODELS).toContain("openai/gpt-6.1-terra");
  });
});

describe("router-core 92f77ec funded re-probe: tool flags agree", () => {
  // 2026-11-28: each of these returned a well-formed tool call, so router-core
  // marks them supportsTools. ClawRouter's own tool filter reads the local
  // `toolCalling` flag, so a model router-core trusts with tools but the flag
  // omits would still be dropped from every tool turn here.
  const reprobed = [
    "mistral/mistral-large-4",
    "qwen/qwen3.8-max",
    "qwen/qwen3.8-flash",
    "tencent/hy4-preview",
    "openai/gpt-6.1-terra",
  ];

  it.each(reprobed)("%s carries toolCalling and matches router-core", (id) => {
    const m = BLOCKRUN_MODELS.find((x) => x.id === id);
    const caps = DEFAULT_MODEL_CAPABILITIES[id];
    expect(caps?.supportsTools).toBe(true);
    expect(m?.toolCalling).toBe(true);
    expect(m?.vision ?? false).toBe(caps?.supportsVision ?? false);
    expect(m?.contextWindow).toBe(caps?.contextWindow);
    expect(m?.maxOutput).toBe(caps?.maxOutputTokens);
  });

  it("keeps poolside/laguna-s-2.1 off tool turns, as router-core does", () => {
    expect(DEFAULT_MODEL_CAPABILITIES["poolside/laguna-s-2.1"]?.supportsTools).toBe(false);
    expect(
      BLOCKRUN_MODELS.find((x) => x.id === "poolside/laguna-s-2.1")?.toolCalling,
    ).toBeUndefined();
  });

  it("keeps deepseek/deepseek-v4-flash-vision-exp off tool turns, as router-core does", () => {
    // #688: router-core's live function-calling probe marks this SKU
    // supportsTools: false; the local flag must not contradict it.
    const id = "deepseek/deepseek-v4-flash-vision-exp";
    expect(DEFAULT_MODEL_CAPABILITIES[id]?.supportsTools).toBe(false);
    const m = BLOCKRUN_MODELS.find((x) => x.id === id);
    expect(m?.toolCalling).toBeUndefined();
    expect(m?.vision).toBe(true);
  });
});

describe("2026-12-05 live catalog sync", () => {
  // blockrun.ai/api/v1/models and sol.blockrun.ai/api/v1/models on 2026-12-05:
  // both gateways serve the same nine free models for the first time.
  it("carries Claude Haiku 5.5 at gateway pricing and envelope", () => {
    expect(BLOCKRUN_MODELS.find((m) => m.id === "anthropic/claude-haiku-5.5")).toMatchObject({
      inputPrice: 0.1,
      outputPrice: 0.5,
      contextWindow: 1_000_000,
      maxOutput: 128_000,
      reasoning: true,
      vision: true,
      toolCalling: true,
    });
    expect(TOP_MODELS).toContain("anthropic/claude-haiku-5.5");
    for (const pin of [
      "haiku-5.5",
      "haiku-5-5",
      "claude-haiku-5-5",
      "anthropic/claude-haiku-5-5",
    ]) {
      expect(resolveModelAlias(pin), pin).toBe("anthropic/claude-haiku-5.5");
    }
  });

  it("lists Step 5 Preview as a free vision rung and keeps Inkling pin-only", () => {
    const step = BLOCKRUN_MODELS.find((m) => m.id === "free/step-5-preview");
    expect(step).toMatchObject({
      inputPrice: 0,
      outputPrice: 0,
      contextWindow: 1_048_576,
      maxOutput: 32_768,
      vision: true,
    });
    expect(step?.toolCalling).toBeUndefined();
    expect(TOP_MODELS).toContain("free/step-5-preview");
    for (const pin of ["step-5", "step5", "step-5-preview", "stepfun/step-5-preview"]) {
      expect(resolveModelAlias(pin), pin).toBe("free/step-5-preview");
    }
    // 0 of 9 probes reached Inkling itself: routable by pin, never picked for you.
    const inkling = BLOCKRUN_MODELS.find((m) => m.id === "free/inkling-2-small");
    expect(inkling).toMatchObject({ inputPrice: 0, outputPrice: 0, contextWindow: 1_048_576 });
    expect(inkling?.vision).toBeUndefined();
    expect(TOP_MODELS).not.toContain("free/inkling-2-small");
    expect(resolveModelAlias("inkling")).toBe("free/inkling-2-small");
  });

  it("retires Muse Glimmer the way the gateway does", () => {
    // NVIDIA 410 Gone on every key, 2026-12-04; the gateways redirect it to
    // nemotron-3-super-120b. Shorthands follow; the full ids stay pinnable.
    const muse = BLOCKRUN_MODELS.find((m) => m.id === "free/muse-glimmer-30b");
    expect(muse).toMatchObject({ deprecated: true, fallbackModel: "free/nemotron-3-super-120b" });
    expect(TOP_MODELS).not.toContain("free/muse-glimmer-30b");
    for (const alias of ["muse", "muse-glimmer", "muse-glimmer-30b"]) {
      expect(resolveModelAlias(alias), alias).toBe("free/nemotron-3-super-120b");
    }
    expect(resolveModelAlias("nvidia/muse-glimmer-30b")).toBe("free/muse-glimmer-30b");
    // blockrun's /free-llama page leads with Bolt now.
    expect(resolveModelAlias("llama-free")).toBe("free/nemotron-3.5-bolt");
  });
});
