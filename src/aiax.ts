/**
 * AIAX view of the model catalog (https://github.com/Godman-s/aiax, v0.1).
 *
 * An agent choosing a model today reads `/v1/models` (every field of every model) or the docs. AIAX gives it a small
 * manifest first (a few hundred tokens: what this router is, which sections exist, how many tokens each costs) and
 * then only the section it needs. Built from the same catalog `/v1/models` serves, so the two never disagree.
 * Pure: no network, no wallet, no clock (the caller passes `updatedAt`).
 */
import type { BlockRunModel } from "./models.js";

export const AIAX_VERSION = "0.1";

export type AiaxEntryPoint = { id: string; url: string; purpose: string; est_tokens: number };
export type AiaxManifest = {
  aiax_version: string;
  product: { name: string; one_line_purpose: string; domain: string };
  entry_points: AiaxEntryPoint[];
  pricing_summary: string;
  updated_at: string;
};
export type AiaxSection = {
  aiax_version: string;
  section_id: string;
  purpose: string;
  inputs: string;
  outputs: string;
  /** one compact row per model: [id, input USD per 1M tokens, output USD per 1M tokens, context, max output, flags] */
  columns?: string[];
  rows?: Array<[string, number, number, number, number, string]>;
  facts?: string[];
};

const ROUTING_PROFILES = new Set(["auto", "eco", "premium", "free"]);

/** Same estimate on every side: about 4 characters per token. */
export function estTokens(value: unknown): number {
  return Math.ceil(JSON.stringify(value).length / 4);
}

function flags(m: BlockRunModel): string {
  return [m.reasoning && "r", m.vision && "v", m.toolCalling && "t", m.agentic && "a"]
    .filter(Boolean)
    .join("");
}

function row(m: BlockRunModel): [string, number, number, number, number, string] {
  return [m.id, m.inputPrice, m.outputPrice, m.contextWindow, m.maxOutput, flags(m)];
}

const COLUMNS = [
  "id",
  "in_usd_per_1m",
  "out_usd_per_1m",
  "context",
  "max_out",
  "flags (r reasoning, v vision, t tools, a agentic)",
];

/** The sections, each answering one question an agent asks before a call. Deprecated models are left out. */
export function buildAiaxSections(models: BlockRunModel[]): AiaxSection[] {
  const live = models.filter((m) => !m.deprecated);
  const named = live.filter((m) => !ROUTING_PROFILES.has(m.id));
  const base = { aiax_version: AIAX_VERSION, inputs: "none: read this document" };
  const table = (
    section_id: string,
    purpose: string,
    pick: (m: BlockRunModel) => boolean,
  ): AiaxSection => ({
    ...base,
    section_id,
    purpose,
    outputs: "rows, one per model, in the order of columns",
    columns: COLUMNS,
    rows: named.filter(pick).map(row),
  });
  return [
    {
      ...base,
      section_id: "routing",
      purpose: "Which model name to send when you do not want to pick one yourself.",
      outputs: "facts",
      facts: live.filter((m) => ROUTING_PROFILES.has(m.id)).map((m) => `${m.id}: ${m.name}`),
    },
    table(
      "models_free",
      "Models that cost nothing per call.",
      (m) =>
        m.id.startsWith("free/") || (m.inputPrice === 0 && m.outputPrice === 0 && !m.flatPrice),
    ),
    table(
      "models_tools",
      "Models with structured tool calling, for agents that call functions.",
      (m) => !!m.toolCalling,
    ),
    table("models_vision", "Models that read images.", (m) => !!m.vision),
    table("models_reasoning", "Reasoning models, for multi-step problems.", (m) => !!m.reasoning),
    table("models_all", "Every live model, one row each.", () => true),
  ];
}

export function buildAiaxManifest(sections: AiaxSection[], updatedAt: string): AiaxManifest {
  return {
    aiax_version: AIAX_VERSION,
    product: {
      name: "ClawRouter",
      one_line_purpose:
        "One OpenAI-compatible endpoint for every model, paid per call in USDC over x402.",
      domain: "llm-routing",
    },
    entry_points: sections.map((s) => ({
      id: s.section_id,
      url: `/aiax/sections/${s.section_id}.json`,
      purpose: s.purpose,
      est_tokens: estTokens(s),
    })),
    pricing_summary:
      "Per call, from the token prices in each row (USD per 1M tokens); free/ models cost nothing.",
    updated_at: updatedAt,
  };
}

/** Answer a GET for `/aiax/manifest.json` or `/aiax/sections/<id>.json`; null for any other path. */
export function aiaxResponse(
  path: string,
  models: BlockRunModel[],
  updatedAt: string,
): unknown | null {
  const sections = buildAiaxSections(models);
  if (path === "/aiax/manifest.json") return buildAiaxManifest(sections, updatedAt);
  const m = /^\/aiax\/sections\/([a-z_]+)\.json$/.exec(path);
  if (!m) return null;
  return sections.find((s) => s.section_id === m[1]) ?? null;
}
