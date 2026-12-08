/**
 * AIAX view of the model catalog (https://github.com/Godman-s/aiax, v0.1).
 *
 * An agent choosing a model today reads `/v1/models` (every field of every model) or the docs. AIAX gives it a small
 * manifest first (a few hundred tokens: what this router is, which sections exist, how many tokens each costs) and
 * then only the section it needs. Built from the same catalog `/v1/models` serves, so the two never disagree.
 * Pure: no network, no wallet, no clock (the caller passes `updatedAt`).
 */
import { MODEL_ALIASES, type BlockRunModel } from "./models.js";
import { withPlatformFee } from "./platform-fee.js";

export const AIAX_VERSION = "0.1";

export type AiaxEntryPoint = { id: string; url: string; purpose: string; est_tokens: number };
export type AiaxManifest = {
  aiax_version: string;
  product: { name: string; one_line_purpose: string; domain: string };
  entry_points: AiaxEntryPoint[];
  pricing_summary: string;
  /** schema-required; empty when the router publishes no trust signal */
  trust_signals: Record<string, unknown>;
  /** schema-required; null: ClawRouter is REST only */
  mcp_endpoint: string | null;
  updated_at: string;
};
/** one compact row per model: [id, input USD per 1M tokens, output USD per 1M tokens, context, max output, flags,
 *  flat USD per call or null when the model is priced per token] */
export type AiaxRow = [string, number, number, number, number, string, number | null];
export type AiaxSection = {
  aiax_version: string;
  section_id: string;
  purpose: string;
  inputs: string;
  outputs: string;
  pricing: {
    model: "per_call" | "per_token" | "free";
    amount: string;
    currency: string;
    rail: string;
  } | null;
  examples: Array<{ description: string; request: unknown; response: unknown }>;
  pact_mandate_template: string | null;
  /** the compact payload lives under extensions (the schema forbids extra top level fields) */
  extensions: { clawrouter: { columns?: string[]; rows?: AiaxRow[]; facts?: string[] } };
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

/** A token rate as the gateway charges it: the platform fee applied (PF-8), rounded to drop float noise. */
function charged(rate: number, m: BlockRunModel): number {
  return Math.round(withPlatformFee(rate, m.platformFeePercent) * 1e6) / 1e6;
}

function row(m: BlockRunModel): AiaxRow {
  return [
    m.id,
    charged(m.inputPrice, m),
    charged(m.outputPrice, m),
    m.contextWindow,
    m.maxOutput,
    flags(m),
    m.flatPrice ?? null,
  ];
}

const COLUMNS = [
  "id",
  "in_usd_per_1m (platform fee included)",
  "out_usd_per_1m (platform fee included)",
  "context",
  "max_out",
  "flags (r reasoning, v vision, t tools, a agentic)",
  "flat_usd_per_call (null: priced per token)",
];

/** One example call; the same OpenAI-compatible request for every section, with a model from that section. */
function example(model: string): AiaxSection["examples"] {
  return [
    {
      description: "A chat completion with a model from this section.",
      request: {
        method: "POST",
        path: "/v1/chat/completions",
        body: { model, messages: [{ role: "user", content: "Hello" }] },
      },
      response: {
        object: "chat.completion",
        model,
        choices: [{ message: { role: "assistant", content: "..." } }],
      },
    },
  ];
}

/** The sections, each answering one question an agent asks before a call. Deprecated models are left out. */
export function buildAiaxSections(models: BlockRunModel[]): AiaxSection[] {
  const live = models.filter((m) => !m.deprecated);
  // an id that MODEL_ALIASES redirects is served by its target: list the target only, as /v1/models does
  const named = live.filter(
    (m) => !ROUTING_PROFILES.has(m.id) && !Object.hasOwn(MODEL_ALIASES, m.id),
  );
  const base = {
    aiax_version: AIAX_VERSION,
    inputs: "none: read this document",
    pricing: null,
    pact_mandate_template: null,
  };
  const table = (
    section_id: string,
    purpose: string,
    pick: (m: BlockRunModel) => boolean,
    pricing: AiaxSection["pricing"] = null,
  ): AiaxSection => {
    const rows = named.filter(pick).map(row);
    return {
      ...base,
      section_id,
      purpose,
      outputs:
        "extensions.clawrouter.rows, one per model, in the order of extensions.clawrouter.columns",
      pricing,
      examples: example(rows[0]?.[0] ?? "auto"),
      extensions: { clawrouter: { columns: COLUMNS, rows } },
    };
  };
  return [
    {
      ...base,
      section_id: "routing",
      purpose: "Which model name to send when you do not want to pick one yourself.",
      outputs: "extensions.clawrouter.facts",
      examples: example("auto"),
      extensions: {
        clawrouter: {
          facts: live.filter((m) => ROUTING_PROFILES.has(m.id)).map((m) => `${m.id}: ${m.name}`),
        },
      },
    },
    table(
      "models_free",
      "Models that cost nothing per call.",
      (m) =>
        m.id.startsWith("free/") || (m.inputPrice === 0 && m.outputPrice === 0 && !m.flatPrice),
      { model: "free", amount: "0", currency: "USDC", rail: "x402" },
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
        "One OpenAI-compatible endpoint for every model, paid per call: with an API key from account credit (no x402), or from a wallet in USDC over x402.",
      domain: "llm-routing",
    },
    entry_points: sections.map((s) => ({
      id: s.section_id,
      url: `/aiax/sections/${s.section_id}.json`,
      purpose: s.purpose,
      est_tokens: estTokens(s),
    })),
    pricing_summary:
      "Per call, from the token prices in each row (USD per 1M tokens, the gateway's platform fee already included); a model with flat_usd_per_call is a fixed charge per call, not a token rate, and pays no platform fee; free/ models cost nothing.",
    trust_signals: {},
    mcp_endpoint: null,
    updated_at: updatedAt,
  };
}

/** The Tier 0 manifest path of AIAX v0.1, and the earlier path kept as an alias. */
export const AIAX_MANIFEST_PATHS = new Set(["/.well-known/aiax.json", "/aiax/manifest.json"]);

/** Answer a GET for the manifest (`/.well-known/aiax.json` or `/aiax/manifest.json`) or `/aiax/sections/<id>.json`;
 *  null for any other path. */
export function aiaxResponse(
  path: string,
  models: BlockRunModel[],
  updatedAt: string,
): unknown | null {
  const sections = buildAiaxSections(models);
  if (AIAX_MANIFEST_PATHS.has(path)) return buildAiaxManifest(sections, updatedAt);
  const m = /^\/aiax\/sections\/([a-z_]+)\.json$/.exec(path);
  if (!m) return null;
  return sections.find((s) => s.section_id === m[1]) ?? null;
}
