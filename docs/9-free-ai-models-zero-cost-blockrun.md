# 9 Free AI Models, Zero Cost: How BlockRun Gives Developers Top-Tier LLMs for Nothing

> **The count in this title is a snapshot, and so is every model name below.**
> It was 9 when this was written; the published free tier is <!-- br:models.free -->9<!-- /br:models.free --> today, and _none_ of the
> nine originals is still in it. Free hosting is volatile — NVIDIA retired four
> of the five visible free models in a single sweep on 2026-08-30 — so the tier
> gets rebuilt rather than topped up. The URL keeps its original slug so existing
> links do not break. Current figures, always:
> [blockrun.ai/brand/numbers.json](https://blockrun.ai/brand/numbers.json); the
> live catalog is [blockrun.ai/api/v1/models](https://blockrun.ai/api/v1/models).

## The Cost Problem Nobody Talks About

It's 2026. Large language models are table stakes for developers. But here's the uncomfortable truth — **the models you can afford aren't good enough, and the good ones aren't affordable.**

Claude Opus 4 runs $15/$75 per million tokens. GPT-4o sits at $2.50/$10. Even the "cheap" models add up fast. For indie developers, students, and early-stage startups, $50–$200/month in API costs is real money — especially when half of it goes to throwaway experiments, prompt iterations, and dead-end debugging sessions.

You're not just paying for intelligence. You're paying for every mistake, every retry, every discarded attempt.

**What if you had a handful of high-quality LLMs — completely free, unlimited calls, up to 1M context — and could use them right now?**

BlockRun's answer: just take them.

---

## The Lineup: <!-- br:models.free -->9<!-- /br:models.free --> Models, $0.00

Through [ClawRouter](https://github.com/BlockRunAI/ClawRouter) — BlockRun's local AI routing proxy — you get zero-cost access to the following (checked against both live catalogs 2026-12-05):

| Model                        | Context | Reasoning | Best For                                   |
| ---------------------------- | ------- | --------- | ------------------------------------------ |
| **Nemotron 3.5 Lightning**   | 1M      | ✅        | The free default — thinking-mode reasoning |
| **Nemotron 3 Ultra 550B**    | 1M      | ✅        | Largest free model — 550B / 55B active MoE |
| **Nemotron 3 Nano Omni 30B** | 256K    | ✅        | Strong generalist (text only in practice)  |
| **Nemotron 3 Super 120B**    | 131K    | ✅        | Reasoning                                  |
| **Nemotron 3.5 Bolt**        | 131K    | —         | About a second to answer, reads images     |
| **Step 5 Preview**           | 1M      | ✅        | About a second, reads images (StepFun)     |
| **Poolside Laguna XS 2.1**   | 131K    | —         | Coding, ~161 tok/s                         |
| **MiniMax M3.1 Flash**       | 1M      | ✅        | Pin only — capacity is thin                |
| **Inkling 2 Small**          | 1M      | ✅        | Pin only — not yet serving reliably        |

**Price: $0.00 per million tokens. Input free. Output free. No hidden fees. No daily caps. No trial period.**

This isn't "free for your first 1,000 requests." It's not "free but rate-limited to uselessness." It's production-grade, unlimited, genuinely free inference.

---

## Why Free?

BlockRun's business model is simple: **make the best models accessible, charge only for the premium ones.**

The free models are BlockRun's foundation tier. They cover the vast majority of everyday developer tasks — chat, coding, translation, summarization, lightweight reasoning — without costing a cent. When you need heavier firepower (Claude Opus 4, GPT-4o, o3), BlockRun charges per-call via [x402 micropayments](https://www.x402.org/). No subscriptions, no monthly minimums — just pay for what you use, only when you need to.

The free tier isn't a loss leader. It's the product. BlockRun believes baseline AI capability should be accessible to every developer, regardless of budget. The premium tier exists for tasks that genuinely demand it.

---

## Not Just Free: How Smart Routing Squeezes Every Dollar

ClawRouter's value proposition isn't just "here are free models." It's **intelligent routing** — automatically selecting the right model for each request based on prompt complexity.

### The Four-Tier Architecture

ClawRouter classifies every incoming request into one of four complexity tiers:

| Tier          | Typical Tasks                         | ECO Route (Cheapest)             | AUTO Route (Balanced) |
| ------------- | ------------------------------------- | -------------------------------- | --------------------- |
| **SIMPLE**    | Formatting, translation, Q&A          | 🆓 Nemotron 3.5 Lightning (FREE) | Gemini 2.5 Flash      |
| **MEDIUM**    | Summaries, analysis, general coding   | GLM-5.3 Flash ($0.15/$0.50)      | Gemini 3.5 Flash      |
| **COMPLEX**   | Architecture, complex code            | GLM-5.3 Flash ($0.15/$0.50)      | Gemini 3.1 Pro        |
| **REASONING** | Mathematical proofs, multi-step logic | DeepSeek Reasoner ($0.14/$0.28)  | Claude Sonnet 5       |

The SIMPLE tier — the bulk of everyday traffic — costs nothing, and the paid ECO rungs are cents. Note what changed since this was written: ECO used to route three of four tiers to free models. It no longer does, and that is deliberate. Paid value-tier models got cheap enough ($0.14–$0.15 per million input tokens) that routing hard work to a free model is a worse trade than paying a fraction of a cent for one that will not time out.

### Real-World Cost Comparison

Assume 100 requests per day, distributed roughly as:

- 40% SIMPLE (chat, translation, formatting)
- 30% MEDIUM (coding, analysis)
- 20% COMPLEX (architecture, deep debugging)
- 10% REASONING (math, formal logic)

| Approach                    | Estimated Monthly Cost |
| --------------------------- | ---------------------- |
| Pure Claude Opus 4          | ~$75–150               |
| Pure GPT-4o                 | ~$15–30                |
| ClawRouter AUTO mode        | ~$5–10                 |
| ClawRouter ECO mode         | ~$1–3                  |
| Manual free model selection | **$0**                 |

**ECO mode is <!-- br:savings.ecoVsBaselinePct -->98<!-- /br:savings.ecoVsBaselinePct -->% cheaper than pinning Claude Opus 5 for every request.**

---

## Deep Dive: What Each Free Model Does Best

### Nemotron 3.5 Lightning — The Free Default

A 30B-A3B mixture-of-experts model with a **1M-token context** and thinking-mode reasoning. It is what `/model free` pins and what ECO's SIMPLE tier opens on. Roughly 35 tokens/second, and a 1M window is unusual at any price, let alone $0.

**Best for:** Long-context reasoning, multi-step planning, anything where the input is big. If you remember one free model name, remember this one.

### Nemotron 3 Ultra 550B — The Big One

550 billion total parameters, 55B active, 1M context — the **largest free model ever listed**. It is genuinely strong, and it is genuinely slower than the rest of the tier; treat it as the one you reach for when the task is hard rather than the one you leave pinned.

**Best for:** Complex analysis and deep reasoning where you would otherwise pay.

### Nemotron 3 Nano Omni 30B — Strong, and Text-Only in Practice

31B / 3.2B active MoE, 256K context. Both gateways catalogue it as vision-capable and its benchmark card is real (ChartQA 90.3, DocVQA 95.6, MMMU 70.8) — but **the image path does not work through either gateway**, so ClawRouter treats it as text-only. See "There Is No Working Free Vision" below.

**Best for:** General reasoning at 256K context, for free.

### Nemotron 3.5 Bolt — The One That Reads Images

Small and fast: about a second to answer, 131K context, no thinking pass. It's the only free model ClawRouter flags for vision, having got 8 of 8 right on solid-colour PNGs across Base and Solana.

**Best for:** Quick answers, and image turns you don't want to pay for.

### Nemotron 3 Super 120B — The Other Reasoner

12B active parameters with thinking mode and a 131K window. Under heavy load the gateway often answers from another free model instead, so check the response's `model` field if it matters which one replied.

**Best for:** Reasoning when your prompt fits in 131K.

### Step 5 Preview — The Second One That Reads Images

StepFun's model, hosted free by NVIDIA, with a 1M window, a thinking pass and about a second to answer. On 2026-12-05 it named red, blue, green and yellow 64×64 PNGs correctly on both Base and Solana, 8 of 8, and every response came from Step 5 itself rather than a rescue model.

**Best for:** Free image turns with a long context, and as the other vision rung next to Bolt.

### Poolside Laguna XS 2.1 — The Fast Coder

Around 161 tokens/second on a 131K window. Until November it had a sibling on a different capacity pool, Cohere North Mini Code; OpenRouter, its only pool, retired it, and its pins now route here.

**Best for:** Code generation where throughput matters.

### MiniMax M3.1 Flash and Inkling 2 Small — Listed, Not Auto-Picked

Both are in the published free tier with 1M windows, but on 2026-12-05 MiniMax answered as itself 3 times in 6 and Inkling 0 times in 9; the rest were capacity 429s or answers from another free model. ClawRouter keeps them pinnable (`/model minimax-m3.1-flash`, `/model inkling`) and out of its fallback chain until they serve.

**Best for:** Trying them by name. Check the response's `model` field to see who actually answered.

---

## Get Started in 5 Minutes

### Option 1: Via ClawRouter (Recommended)

```bash
# Install
npm install -g @blockrun/clawrouter

# Start the local proxy
clawrouter start
```

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:8402/v1",
    api_key="your-blockrun-key"
)

# Pick a specific free model
response = client.chat.completions.create(
    model="free/nemotron-3.5-lightning",
    messages=[{"role": "user", "content": "Explain quantum entanglement"}]
)

# Or let ECO routing pick the best free model automatically
response = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "Hello world"}]
)
```

### Option 2: Switch Models in Claude Code

If you're using Claude Code, one command switches you to any free model:

```
/model free              → Nemotron 3.5 Lightning (1M ctx, the default)
/model ultra-550b        → Nemotron 3 Ultra 550B (largest)
/model vision-free       → Nemotron 3.5 Bolt (reads images)
/model nemotron-omni     → Nemotron 3 Nano Omni (text only, see below)
/model super-120b        → Nemotron 3 Super 120B
/model step-5            → Step 5 Preview (reads images, 1M ctx)
/model laguna            → Poolside Laguna XS 2.1
```

Seamless. No config changes. No restarts.

---

## The Honest Limitations

Free models aren't a silver bullet. Here's what you need to know:

### 1. Tool Calling Is Not Routed to Free Models

The gateway will return structured tool calls from these models, but ClawRouter deliberately keeps the free tier out of tool-bearing requests: a one-tool probe is not evidence that a model survives a long agentic run. If your application depends on tool calling, you get a paid model.

### 2. Reasoning Has a Ceiling

Most of the tier is reasoning-capable and handles everyday tasks well. On the hardest problems — competition-level math, formal proofs, deep multi-step planning — they don't match Claude Opus 5 or Sonnet 5. That's why ClawRouter's REASONING tier doesn't use free models.

### 3. Only Two Free Models Read Images Reliably

`nemotron-3.5-bolt` got 8 of 8 right on 64×64 solid-colour PNGs across Base and Solana on 2026-11-05, and `step-5-preview` did the same on 2026-12-05. The others don't hold up the same way: `nemotron-3-nano-omni` answered correctly 1 time in 4 on Base in August, and only 2 of 8 probes of `nemotron-3-super-120b` were answered by that model.

ClawRouter therefore flags only Bolt and Step 5 for vision. Pin one with `/model vision-free` (Bolt) or `/model step-5`; otherwise requests carrying an image route to a paid vision model. The general lesson is worth more than the specific finding: **a catalog's capability list is a claim, not a measurement** — and one passing sample is not a measurement either. The first probe here returned the right colour; it took four to see that was luck.

### 4. Free Hosting Is Volatile

This is the real limitation, and it is worth more than the other two. On 2026-08-30 NVIDIA retired four of the five visible free models in one sweep, and none of the nine models this article originally listed is still in the tier. Nine days after the replacements were listed, NVIDIA deprovisioned one of them — `nemotron-3-nano-30b`, the fastest in the tier — and it was delisted on 2026-09-08. Free capacity comes from whatever a provider is willing to give away this quarter. Pin a free model if you like — but build so that losing it costs you a config line, not a rewrite. That is the entire argument for putting a router in front of them.

---

## Best Practices: Maximizing Free Models

### Strategy 1: Match Model to Task

Don't use one model for everything. Route by task type:

```
Quick chat, formatting    → Nemotron 3 Nano Omni 30B
Code generation           → Laguna XS 2.1
Reasoning required        → Nemotron 3.5 Lightning (1M ctx)
Hardest free reasoning    → Nemotron 3 Ultra 550B
Long-context reasoning    → Nemotron 3.5 Lightning (1M)
Free image turns          → Nemotron 3.5 Bolt or Step 5 Preview
```

### Strategy 2: Free for 80%, Paid for 20%

Use ECO mode for the bulk of daily tasks — it's free. Reserve paid models (Claude Opus, GPT-4o) for the 20% that genuinely requires top-tier capability: production-critical reasoning, tool calling, agentic workflows. Monthly AI spend drops to single digits.

### Strategy 3: Prototype Free, Ship Paid

During development, iterate freely — prompt engineering, edge case testing, architecture exploration — all on free models. Once you've nailed the approach, switch to a paid model for final quality assurance and production deployment.

---

## The Bigger Picture: What This Means for AI Access

Look at the cost trajectory over the past three years:

- **2023:** GPT-4 dominates alone at $30/$60 per M tokens
- **2024:** Open-source models surge, prices halve repeatedly
- **2025:** DeepSeek, Qwen push top-tier inference below $1/M
- **2026:** BlockRun offers <!-- br:models.free -->9<!-- /br:models.free --> free models through a single API

**A free tier that gets rebuilt rather than retired isn't just a product feature — it's a signal.** Baseline AI capability is becoming infrastructure. Like internet bandwidth before it, the cost of "good enough" AI inference is converging toward zero.

BlockRun and ClawRouter exist to be the **routing layer** in this transition: not locked to any single provider, not bound to any single model, always giving developers the lowest-cost path to the right capability.

Today it's <!-- br:models.free -->9<!-- /br:models.free --> free models, and they are not the same seven as last month. Tomorrow it could be 50. Prices will only drop. Capabilities will only improve. The names will keep churning.

**The one constant: your code doesn't need to change.**

---

## Start Now

```bash
npm install -g @blockrun/clawrouter
clawrouter start
```

Point your `base_url` to `http://localhost:8402/v1`. That's the whole setup.

<!-- br:models.free -->9<!-- /br:models.free --> free models. Up to 1M context. Unlimited calls. Zero cost.

Go build something.

---

_Model lineup refreshed for ClawRouter v0.12.258 (2026-08-30). Model availability changes often — the table above is a snapshot, the catalog endpoint is not. For the latest information, visit [blockrun.ai](https://blockrun.ai)._
