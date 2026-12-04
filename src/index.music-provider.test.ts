import { describe, expect, it } from "vitest";

import { buildMusicGenerationProvider } from "./index.js";
import { MUSIC_MODEL_IDS, estimateMusicCost } from "./proxy.js";

/**
 * The OpenClaw music UI sends the picked entry from `provider.models` straight
 * to `POST /v1/audio/generations`, which the proxy forwards verbatim. So every
 * advertised id has to be one the gateway serves. `MUSIC_PRICING` in proxy.ts
 * is the local copy of blockrun's AUDIO_MODELS; the picker list is hand-written
 * (the lifecycle tests fully mock ./proxy.js), so the two are pinned here.
 */
describe("music generation provider model list", () => {
  const provider = buildMusicGenerationProvider();
  const models = provider.models ?? [];

  it("matches the priced music catalog exactly", () => {
    expect([...models].sort()).toEqual([...MUSIC_MODEL_IDS].sort());
  });

  it("offers MiniMax first, as the default, and both Lyria models", () => {
    expect(provider.defaultModel).toBe("minimax/music-2.5+");
    expect(models[0]).toBe(provider.defaultModel);
    expect(models).toContain("google/lyria-3.5");
    expect(models).toContain("google/lyria-3-clip");
    expect(models).not.toContain("minimax/music-2.5");
  });
});

describe("estimateMusicCost", () => {
  it("prices each model at its own per-track rate", () => {
    expect(estimateMusicCost("minimax/music-2.5+")).toBeCloseTo(0.199, 9);
    expect(estimateMusicCost("google/lyria-3.5")).toBeCloseTo(0.08, 9);
    expect(estimateMusicCost("google/lyria-3-clip")).toBeCloseTo(0.04, 9);
  });

  it("estimates an unknown id at the dearest track, never a cheaper one", () => {
    expect(estimateMusicCost("minimax/music-2.5")).toBeCloseTo(0.199, 9);
    expect(estimateMusicCost("some/new-music")).toBeCloseTo(0.199, 9);
    expect(estimateMusicCost("toString")).toBeCloseTo(0.199, 9);
  });
});
