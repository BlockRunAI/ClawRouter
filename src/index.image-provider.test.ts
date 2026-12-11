import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { buildImageGenerationProvider } from "./index.js";
import { PARTNER_SERVICES } from "./partners/registry.js";
import {
  DEFAULT_IMAGE_EDIT_MODEL,
  IMAGE_MODEL_ALIASES,
  IMAGE_MODEL_IDS,
  IMAGE_MODEL_SIZES,
} from "./proxy.js";

/**
 * The OpenClaw image UI sends the picked entry from `provider.models` straight
 * through to `POST /v1/images/generations`, and that handler forwards the body
 * to the gateway verbatim — no `resolveModelAlias()` pass. So every id we
 * advertise here has to be a live gateway model id, not an alias and not a
 * retired one, or the user's pick 400s upstream.
 *
 * `IMAGE_PRICING` in proxy.ts is the list that v0.12.227 kept in sync with
 * blockrun's IMAGE_MODELS, so it is the local source of truth for "the gateway
 * can serve this". Anything advertised but unpriced is drift.
 */
describe("image generation provider model list", () => {
  const provider = buildImageGenerationProvider();

  // `models` is optional on ImageGenerationProviderPlugin, so pin that we
  // actually advertise something before asserting on its contents.
  const models = provider.models ?? [];

  it("advertises a model list", () => {
    expect(models.length).toBeGreaterThan(0);
  });

  it("matches the gateway's image catalog exactly", () => {
    // Both directions: an advertised id the gateway cannot serve is a
    // guaranteed 400, and a servable id we never advertise is unreachable
    // from the picker. The 2026-05 sweep left drift in both directions.
    expect([...models].sort()).toEqual([...IMAGE_MODEL_IDS].sort());
  });

  it("does not advertise models delisted upstream", () => {
    // dall-e-3: gateway 400s ("Delisted 2026-05-25: OpenAI removed dall-e-3
    // from the API"). flux-1.1-pro: no gateway entry at all. Both were dropped
    // from IMAGE_PRICING and MODEL_ALIASES in v0.12.227.
    expect(models).not.toContain("openai/dall-e-3");
    expect(models).not.toContain("black-forest/flux-1.1-pro");
  });

  it("advertises the live successors", () => {
    expect(models).toContain("openai/gpt-image-2");
    expect(models).toContain("google/nano-banana-2");
    expect(models).toContain("bytedance/seedream-5-pro");
  });

  it("advertises a default model that is itself advertised", () => {
    expect(models).toContain(provider.defaultModel);
  });

  it("advertises only sizes some gateway model accepts, and all of them", () => {
    // The gateway validates size per-model BEFORE payment and 400s unknown
    // ones (live-probed 2026-08-23), so a size here that no model accepts is
    // a guaranteed failure from the size picker — that is how the orphaned
    // dall-e-3 sizes (1792x1024 / 1024x1792) lingered until v0.12.247.
    const sizes = provider.capabilities?.geometry?.sizes ?? [];
    expect([...sizes].sort()).toEqual([...IMAGE_MODEL_SIZES].sort());
  });
});

describe("/cr-imagegen model aliases", () => {
  it("every alias target is a servable gateway id", () => {
    // An alias pointing at a delisted id is the same guaranteed-400 drift
    // class the picker test guards against — the resolved id is sent to the
    // gateway verbatim.
    for (const [alias, target] of Object.entries(IMAGE_MODEL_ALIASES)) {
      expect(IMAGE_MODEL_IDS, `alias "${alias}" → "${target}"`).toContain(target);
    }
  });

  it("keeps the legacy dall-e-3 shorthands routed to the OpenAI successor", () => {
    expect(IMAGE_MODEL_ALIASES["dall-e-3"]).toBe("openai/gpt-image-2");
    expect(IMAGE_MODEL_ALIASES["dalle"]).toBe("openai/gpt-image-2");
  });

  it("pins GPT Image 2.5 by name, with no bare gpt-image-2.5 to guess between them", () => {
    expect(IMAGE_MODEL_ALIASES["flare"]).toBe("openai/gpt-image-2.5-flare");
    expect(IMAGE_MODEL_ALIASES["sunburst"]).toBe("openai/gpt-image-2.5-sunburst");
    expect(IMAGE_MODEL_ALIASES["gpt-image-2.5"]).toBeUndefined();
  });

  it("pins GPT Image 2.6 by full name only — bare flare/sunburst stay on 2.5", () => {
    // A new model is a pin by full name; the bare shorthands keep pointing
    // where existing callers expect.
    expect(IMAGE_MODEL_ALIASES["gpt-image-2.6-flare"]).toBe("openai/gpt-image-2.6-flare");
    expect(IMAGE_MODEL_ALIASES["gpt-image-2.6-sunburst"]).toBe("openai/gpt-image-2.6-sunburst");
    expect(IMAGE_MODEL_ALIASES["gpt-image-2.6"]).toBeUndefined();
    expect(IMAGE_MODEL_ALIASES["flare"]).toBe("openai/gpt-image-2.5-flare");
    expect(IMAGE_MODEL_ALIASES["sunburst"]).toBe("openai/gpt-image-2.5-sunburst");
  });

  it("pins Nano Banana 2 Lite and 2.1 by name, leaving bare banana-2 where it was", () => {
    expect(IMAGE_MODEL_ALIASES["banana-2-lite"]).toBe("google/nano-banana-2-lite");
    expect(IMAGE_MODEL_ALIASES["nano-banana-2-lite"]).toBe("google/nano-banana-2-lite");
    expect(IMAGE_MODEL_ALIASES["banana-2.1"]).toBe("google/nano-banana-2.1");
    expect(IMAGE_MODEL_ALIASES["nano-banana-2.1"]).toBe("google/nano-banana-2.1");
    expect(IMAGE_MODEL_ALIASES["banana-2"]).toBe("google/nano-banana-2");
  });

  it("pins Nano Banana 3 by name, at 1K and 2K", () => {
    expect(IMAGE_MODEL_ALIASES["banana-3"]).toBe("google/nano-banana-3");
    expect(IMAGE_MODEL_ALIASES["nano-banana-3"]).toBe("google/nano-banana-3");
    expect(IMAGE_MODEL_ALIASES["banana"]).toBe("google/nano-banana");
  });

  it("leaves bare grok-imagine on the $0.02 model — 2.0 is an explicit pin at 2x", () => {
    expect(IMAGE_MODEL_ALIASES["grok-imagine"]).toBe("xai/grok-imagine-image");
    expect(IMAGE_MODEL_ALIASES["grok-imagine-2"]).toBe("xai/grok-imagine-image-2.0");
  });
});

describe("image catalog parity with blockrun", () => {
  it("carries as many image models as blockrun publishes", () => {
    // brand-numbers.json is blockrun's published count. On 2026-09-15 the
    // README marker moved to 12 while IMAGE_PRICING still had 9, and every
    // surface above passed — they all derive from IMAGE_PRICING, so a model
    // missing there is missing everywhere, consistently. Only an outside
    // number catches that.
    const published = JSON.parse(readFileSync("brand-numbers.json", "utf8")) as {
      models: { image: number };
    };
    // Ids this repo dropped before blockrun's published count did — a client
    // that ships a retirement first lists it here until brand-numbers.json is
    // refreshed past it. GPT Image 1 sat here until the 2026-12-05 refresh
    // brought models.image to 15. Keep this empty once the counts agree.
    const RETIRED_AHEAD_OF_PUBLISHED: string[] = [];
    expect(
      IMAGE_MODEL_IDS,
      "if brand-numbers.json was just refreshed, empty RETIRED_AHEAD_OF_PUBLISHED",
    ).toHaveLength(published.models.image - RETIRED_AHEAD_OF_PUBLISHED.length);
  });
});

describe("partner registry image generation entry", () => {
  const svc = PARTNER_SERVICES.find((s) => s.proxyPath === "/images/generations");

  it("exists", () => {
    expect(svc).toBeDefined();
  });

  it("enumerates every servable model id and no others", () => {
    // This prose description is what agents read to pick a model — it drifted
    // to advertising dall-e-3/flux once already (fixed in PR #254). Pin it.
    for (const id of IMAGE_MODEL_IDS) {
      expect(svc!.description).toContain(id);
    }
    expect(svc!.description).not.toContain("dall-e-3");
    expect(svc!.description).not.toContain("flux");
  });

  it("states the correct model count", () => {
    expect(svc!.shortDescription).toContain(`${IMAGE_MODEL_IDS.length} image models`);
  });
});

describe("default image edit model", () => {
  it("is gpt-image-2 on every gateway, now that gpt-image-1 is retired", () => {
    // gpt-image-1 was the default everywhere but Solana. Its provider shut it
    // down on 2026-10-23 and every gateway retires it (Solana on 2026-11-24,
    // the rest per blockrun spec 2026-12-04-gpt-image-1-retire), so an
    // unpinned edit must not land on it anywhere.
    expect(DEFAULT_IMAGE_EDIT_MODEL).toBe("openai/gpt-image-2");
  });

  it("is an id the gateway can price and accepts a mask", () => {
    expect(IMAGE_MODEL_IDS).toContain(DEFAULT_IMAGE_EDIT_MODEL);
    expect(DEFAULT_IMAGE_EDIT_MODEL.startsWith("openai/")).toBe(true); // masks are OpenAI-only upstream
  });
});

describe("retired gpt-image-1", () => {
  it("is not offered, priced or aliased", () => {
    // An alias would either swap in another model under the old name or send
    // a guaranteed 400; with none, `--model gpt-image-1` reaches the gateway
    // as typed and the caller gets its `model_retired` answer.
    expect(IMAGE_MODEL_IDS).not.toContain("openai/gpt-image-1");
    expect(Object.values(IMAGE_MODEL_ALIASES)).not.toContain("openai/gpt-image-1");
    expect(IMAGE_MODEL_ALIASES["gpt-image-1"]).toBeUndefined();
    expect(IMAGE_MODEL_ALIASES["gpt-image"]).toBe("openai/gpt-image-2");
  });
});
