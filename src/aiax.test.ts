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
    expect(all.extensions.clawrouter.rows!.map((r) => r[0])).toEqual(["a/one"]);
  });

  it("puts routing profiles in their own section, not in the tables", () => {
    const sections = buildAiaxSections([m({ id: "eco", name: "Eco" }), m({ id: "a/one" })]);
    expect(sections.find((s) => s.section_id === "routing")!.extensions.clawrouter.facts).toEqual([
      "eco: Eco",
    ]);
    expect(
      sections
        .find((s) => s.section_id === "models_all")!
        .extensions.clawrouter.rows!.some((r) => r[0] === "eco"),
    ).toBe(false);
  });

  it("filters by capability and writes flags", () => {
    const sections = buildAiaxSections([
      m({ id: "a/v", vision: true, toolCalling: true }),
      m({ id: "a/r", reasoning: true }),
    ]);
    expect(
      sections.find((s) => s.section_id === "models_vision")!.extensions.clawrouter.rows,
    ).toEqual([["a/v", 1, 2, 100_000, 8_000, "vt", null]]);
    expect(
      sections
        .find((s) => s.section_id === "models_reasoning")!
        .extensions.clawrouter.rows!.map((r) => r[0]),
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

  it("serves the manifest at /.well-known/aiax.json, with /aiax/manifest.json as an alias", () => {
    expect(aiaxResponse("/.well-known/aiax.json", [m({})], "t")).toEqual(
      aiaxResponse("/aiax/manifest.json", [m({})], "t"),
    );
  });

  it("shows a flat per call price, and null for a model priced per token", () => {
    const rows = buildAiaxSections([
      m({ id: "a/flat", flatPrice: 0.002 }),
      m({ id: "a/tok" }),
    ]).find((s) => s.section_id === "models_all")!.extensions.clawrouter.rows!;
    expect(rows.find((r) => r[0] === "a/flat")![6]).toBe(0.002);
    expect(rows.find((r) => r[0] === "a/tok")![6]).toBeNull();
    expect(buildAiaxManifest([], "t").pricing_summary).toMatch(/fixed charge per call/);
  });

  it("shows token rates with the platform fee the gateway charges, and flat prices without it", () => {
    const rows = buildAiaxSections([
      m({ id: "a/fee", platformFeePercent: 5 }),
      m({ id: "a/flatfee", flatPrice: 0.002, platformFeePercent: 5 }),
    ]).find((s) => s.section_id === "models_all")!.extensions.clawrouter.rows!;
    expect(rows.find((r) => r[0] === "a/fee")!.slice(1, 3)).toEqual([1.05, 2.1]);
    expect(rows.find((r) => r[0] === "a/flatfee")![6]).toBe(0.002);
    expect(buildAiaxManifest([], "t").pricing_summary).toMatch(/platform fee already included/);
  });

  it("leaves out an id that MODEL_ALIASES redirects, and keeps its target", () => {
    const ids = buildAiaxSections([
      m({ id: "google/gemini-3-pro-preview" }),
      m({ id: "google/gemini-3.1-pro" }),
    ])
      .find((s) => s.section_id === "models_all")!
      .extensions.clawrouter.rows!.map((r) => r[0]);
    expect(ids).toEqual(["google/gemini-3.1-pro"]);
  });

  it("every section and the manifest carry the fields the AIAX v0.1 schemas require, and nothing else", () => {
    const SECTION = [
      "aiax_version",
      "section_id",
      "purpose",
      "inputs",
      "outputs",
      "pricing",
      "examples",
      "pact_mandate_template",
      "extensions",
    ];
    const MANIFEST = [
      "aiax_version",
      "product",
      "entry_points",
      "pricing_summary",
      "trust_signals",
      "mcp_endpoint",
      "updated_at",
    ];
    const sections = buildAiaxSections(BLOCKRUN_MODELS);
    for (const s of sections) {
      expect(Object.keys(s).sort()).toEqual([...SECTION].sort());
      expect(s.examples.length).toBeGreaterThanOrEqual(1);
      expect(s.examples.length).toBeLessThanOrEqual(3);
    }
    const manifest = buildAiaxManifest(sections, "t");
    expect(Object.keys(manifest).sort()).toEqual([...MANIFEST].sort());
    expect(manifest.trust_signals).toEqual({});
    expect(manifest.mcp_endpoint).toBeNull();
    expect(manifest.product.one_line_purpose).toMatch(/API key/);
    expect(manifest.product.one_line_purpose).toMatch(/x402/);
  });

  it("on the bundled catalog, the manifest is far smaller than the full model list", () => {
    const manifest = aiaxResponse("/aiax/manifest.json", BLOCKRUN_MODELS, "t");
    expect(estTokens(manifest)).toBeLessThan(estTokens(BLOCKRUN_MODELS) / 10);
  });
});
