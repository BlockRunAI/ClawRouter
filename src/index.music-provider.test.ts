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

  it("offers MiniMax first, as the default, both Lyria models and ElevenLabs", () => {
    expect(provider.defaultModel).toBe("minimax/music-2.5+");
    expect(models[0]).toBe(provider.defaultModel);
    expect(models).toContain("google/lyria-3.5");
    expect(models).toContain("google/lyria-3-clip");
    expect(models).toContain("elevenlabs/music-v2.5");
    expect(models).not.toContain("minimax/music-2.5");
  });

  it("marks ElevenLabs as taking no lyrics, and every other model as taking them", () => {
    const caps = provider.capabilities;
    const lyricsFor = (m: string) =>
      caps.supportsLyricsByModel?.[m] ?? caps.supportsLyrics === true;
    expect(lyricsFor("elevenlabs/music-v2.5")).toBe(false);
    for (const m of models.filter((id) => id !== "elevenlabs/music-v2.5")) {
      expect(lyricsFor(m)).toBe(true);
    }
  });
});

describe("estimateMusicCost", () => {
  it("prices each model at its own per-track rate", () => {
    expect(estimateMusicCost("minimax/music-2.5+")).toBeCloseTo(0.199, 9);
    expect(estimateMusicCost("google/lyria-3.5")).toBeCloseTo(0.08, 9);
    expect(estimateMusicCost("google/lyria-3-clip")).toBeCloseTo(0.04, 9);
  });

  it("prices ElevenLabs per second of the requested length, 30 s when omitted", () => {
    expect(estimateMusicCost("elevenlabs/music-v2.5", 60)).toBeCloseTo(0.15, 9);
    expect(estimateMusicCost("elevenlabs/music-v2.5", 240)).toBeCloseTo(0.6, 9);
    expect(estimateMusicCost("elevenlabs/music-v2.5", 5)).toBeCloseTo(0.0125, 9);
    expect(estimateMusicCost("elevenlabs/music-v2.5")).toBeCloseTo(0.075, 9);
    expect(estimateMusicCost("elevenlabs/music-v2.5", null)).toBeCloseTo(0.075, 9);
    // A length the gateway would refuse is estimated at the longest track.
    expect(estimateMusicCost("elevenlabs/music-v2.5", "60")).toBeCloseTo(0.6, 9);
    expect(estimateMusicCost("elevenlabs/music-v2.5", 999)).toBeCloseTo(0.6, 9);
    // Flat-per-track models ignore the length.
    expect(estimateMusicCost("google/lyria-3.5", 240)).toBeCloseTo(0.08, 9);
  });

  it("estimates the legacy MiniMax id as 2.5+, which the gateway remaps it to", () => {
    expect(estimateMusicCost("minimax/music-2.5")).toBeCloseTo(0.199, 9);
  });

  it("estimates an unknown id at the dearest track, never a cheaper one", () => {
    // ElevenLabs at 240 s ($0.60) is now the dearest possible track.
    expect(estimateMusicCost("some/new-music")).toBeCloseTo(0.6, 9);
    expect(estimateMusicCost("some/new-music", 5)).toBeCloseTo(0.6, 9);
    expect(estimateMusicCost("toString")).toBeCloseTo(0.6, 9);
  });
});
