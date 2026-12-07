import { describe, expect, it } from "vitest";
import { aiaxResponse, buildAiaxManifest, buildAiaxSections, estTokens } from "./aiax.js";
import { BLOCKRUN_MODELS, type BlockRunModel } from "./models.js";

const m = (over: Partial<BlockRunModel>): BlockRunModel => ({
  id: "x/model",
  name: "Model",
  inputPrice: 1,
  outputPrice: 2,
  contextWindow: 100_000,
  maxOutput: 8_000,
  ...over,
});

describe("aiax", () => {
  it("lists every live named model once in models_all and leaves deprecated ones out", () => {
    const models = [
      m({ id: "auto", name: "Auto" }),
      m({ id: "a/one" }),
      m({ id: "a/old", deprecated: true }),
    ];
    const all = buildAiaxSections(models).find((s) => s.section_id === "models_all")!;
    expect(all.rows!.map((r) => r[0])).toEqual(["a/one"]);
  });

  it("puts routing profiles in their own section, not in the tables", () => {
    const sections = buildAiaxSections([m({ id: "eco", name: "Eco" }), m({ id: "a/one" })]);
    expect(sections.find((s) => s.section_id === "routing")!.facts).toEqual(["eco: Eco"]);
    expect(
      sections.find((s) => s.section_id === "models_all")!.rows!.some((r) => r[0] === "eco"),
    ).toBe(false);
  });

  it("filters by capability and writes flags", () => {
    const sections = buildAiaxSections([
      m({ id: "a/v", vision: true, toolCalling: true }),
      m({ id: "a/r", reasoning: true }),
    ]);
    expect(sections.find((s) => s.section_id === "models_vision")!.rows).toEqual([
      ["a/v", 1, 2, 100_000, 8_000, "vt"],
    ]);
    expect(
      sections.find((s) => s.section_id === "models_reasoning")!.rows!.map((r) => r[0]),
    ).toEqual(["a/r"]);
  });

  it("manifest names every section with its token estimate", () => {
    const sections = buildAiaxSections([m({})]);
    const manifest = buildAiaxManifest(sections, "2026-12-07T00:00:00Z");
    expect(manifest.entry_points.map((e) => e.id)).toEqual(sections.map((s) => s.section_id));
    for (const e of manifest.entry_points)
      expect(e.est_tokens).toBe(estTokens(sections.find((s) => s.section_id === e.id)));
  });

  it("serves the manifest and the sections by path, null otherwise", () => {
    expect(
      (aiaxResponse("/aiax/manifest.json", [m({})], "t") as { aiax_version: string }).aiax_version,
    ).toBe("0.1");
    expect(
      (aiaxResponse("/aiax/sections/models_all.json", [m({})], "t") as { section_id: string })
        .section_id,
    ).toBe("models_all");
    expect(aiaxResponse("/aiax/sections/nope.json", [m({})], "t")).toBeNull();
    expect(aiaxResponse("/v1/models", [m({})], "t")).toBeNull();
  });

  it("on the bundled catalog, the manifest is far smaller than the full model list", () => {
    const manifest = aiaxResponse("/aiax/manifest.json", BLOCKRUN_MODELS, "t");
    expect(estTokens(manifest)).toBeLessThan(estTokens(BLOCKRUN_MODELS) / 10);
  });
});
