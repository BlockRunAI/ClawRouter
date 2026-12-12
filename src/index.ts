/**
 * @blockrun/clawrouter
 *
 * Smart LLM router for OpenClaw — 82 models, x402 micropayments, 84% cost savings.
 * Routes each request to the cheapest model that can handle it.
 *
 * Usage:
 *   # Install the plugin
 *   openclaw plugins install @blockrun/clawrouter
 *
 *   # Fund your wallet with USDC (Solana for new installs, Base for existing ones;
 *   # the funding address is printed on install)
 *
 *   # Use smart routing (auto-picks cheapest model)
 *   openclaw models set blockrun/auto
 *
 *   # Or use any specific BlockRun model
 *   openclaw models set openai/gpt-5.3
 */

import type {
  OpenClawPluginDefinition,
  OpenClawPluginApi,
  OpenClawConfig,
  PluginCommandContext,
  OpenClawPluginCommandDefinition,
  ImageGenerationProviderPlugin,
  ImageGenerationRequest,
  MusicGenerationProviderPlugin,
  MusicGenerationRequest,
  VideoGenerationProviderPlugin,
  VideoGenerationRequest,
} from "./types.js";
import {
  removeBlockrunModelPolicyAllow,
  syncBlockrunModelPolicyAllow,
} from "./openclaw-model-policy.js";
import { blockrunProvider, setActiveProxy } from "./provider.js";
import { startProxy, getProxyPort, resolveImageModelAlias } from "./proxy.js";
import {
  isValidApiKey,
  maskApiKey,
  resolveApiKey,
  PORTAL_CREDITS_URL,
  PORTAL_KEYS_URL,
} from "./api-key.js";
import { BLOCKRUN_EXA_PROVIDER_ID, blockrunExaWebSearchProvider } from "./web-search-provider.js";
import {
  resolveOrGenerateWalletKey,
  resolveExistingWalletKey,
  setupSolana,
  savePaymentChain,
  resolvePaymentChain,
  WALLET_FILE,
  MNEMONIC_FILE,
  CORE_WALLET_FILE,
  CORE_SOLANA_WALLET_FILE,
} from "./auth.js";
import type { WalletResolution } from "./auth.js";
import type { RoutingConfig } from "./router/index.js";
import { BalanceMonitor } from "./balance.js";
import { PAYMENT_CHAIN_LABELS } from "./payment-chain.js";
import { loadExcludeList } from "./exclude-models.js";

/**
 * Wait for proxy health check to pass (quick check, not RPC).
 * Returns true if healthy within timeout, false otherwise.
 */
async function waitForProxyHealth(port: number, timeoutMs = 3000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return true;
    } catch {
      // Proxy not ready yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}
import { VISIBLE_OPENCLAW_MODELS, resolveModelAlias } from "./models.js";
import {
  writeFileSync,
  existsSync,
  readdirSync,
  mkdirSync,
  copyFileSync,
  chmodSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { readFile as readFileAsync } from "node:fs/promises";
import { readTextFileSync } from "./fs-read.js";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { VERSION } from "./version.js";
import { privateKeyToAccount } from "viem/accounts";
import { getStats } from "./stats.js";
import { buildPartnerTools, PARTNER_SERVICES } from "./partners/index.js";
import { buildPolymarketTool } from "./polymarket/tool.js";
import { getSharedSpendControl } from "./spend-control.js";
import { createStatsCommand } from "./commands/stats.js";
import { createExcludeCommand } from "./commands/exclude.js";
import { createPolicyCommand } from "./commands/policy.js";
import { BLOCKRUN_MCP_SERVER_NAME, removeManagedBlockrunMcpServerConfig } from "./mcp-config.js";
import { BLOCKRUN_PLUGIN_ID, prepareBlockRunPluginConfig } from "./openclaw-plugin-config.js";

function writePrivateJsonSync(path: string, value: unknown): void {
  const temporary = `${path}.tmp.${randomUUID()}`;
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
    renameSync(temporary, path);
    chmodSync(path, 0o600);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

function hasConfiguredWallet(): boolean {
  return Boolean(
    process["env"].BLOCKRUN_WALLET_KEY || existsSync(CORE_WALLET_FILE) || existsSync(WALLET_FILE),
  );
}

/**
 * Detect if we're running in shell completion mode.
 * When `openclaw completion --shell zsh` runs, it loads plugins but only needs
 * the completion script output - any stdout logging pollutes the script and
 * causes zsh to interpret colored text like `[plugins]` as glob patterns.
 */
function isCompletionMode(): boolean {
  const args = process.argv;
  // Check for: openclaw completion --shell <shell>
  // argv[0] = node/bun, argv[1] = openclaw, argv[2] = completion
  return args.some((arg, i) => arg === "completion" && i >= 1 && i <= 3);
}

/**
 * Detect if we're running in gateway mode.
 * The proxy should ONLY start when the gateway is running.
 * During CLI commands (plugins, models, etc), the proxy keeps the process alive.
 */
function isGatewayMode(): boolean {
  const args = process.argv;
  // Gateway mode is: openclaw gateway start/restart/stop
  return args.includes("gateway");
}

/**
 * Detect whether BlockRun's web search provider should be disabled.
 *
 * Two opt-out paths:
 * - `BLOCKRUN_WEB_SEARCH=off` env var (case-insensitive) — for CI / one-off runs.
 * - `tools.web.search.enabled === false` in `~/.openclaw/openclaw.json` — persistent,
 *   per-user opt-out. Without a check here, `injectModelsConfig` would re-flip
 *   `enabled` to `true` on every plugin load and `register()` would always wire
 *   blockrun-exa back up.
 *
 * When disabled: `injectModelsConfig` leaves `enabled` untouched and `register()`
 * skips `registerWebSearchProvider`. The on-disk migration that strips the legacy
 * `provider: blockrun-exa` field still runs regardless — that's correctness, not
 * opt-in.
 */
function isBlockrunWebSearchDisabled(config?: unknown): boolean {
  if (process.env.BLOCKRUN_WEB_SEARCH?.toLowerCase() === "off") return true;
  const cfg = (config ?? {}) as { tools?: { web?: { search?: { enabled?: unknown } } } };
  return cfg.tools?.web?.search?.enabled === false;
}

/**
 * Inject BlockRun models config into OpenClaw config file.
 * This is required because registerProvider() alone doesn't make models available.
 *
 * CRITICAL: This function must be idempotent and handle ALL edge cases:
 * - Config file doesn't exist (create it)
 * - Config file exists but is empty/invalid (reinitialize)
 * - blockrun provider exists but has undefined fields (fix them)
 * - Config exists but uses old port/models (update them)
 *
 * This function is called on EVERY plugin load to ensure config is always correct.
 *
 * Also strips any previously managed `mcp.servers.blockrun` entry we wrote in
 * older releases — ClawRouter no longer bundles the MCP bridge (the npx-spawned
 * grandchildren were leaking). The scrub only removes entries matching the
 * managed shape; user-defined `blockrun` MCP servers are left alone.
 */
/**
 * Did a pre-rename @blockrun/clawrouter really occupy the `clawrouter` id?
 *
 * The same on-disk proof `clawrouter setup` uses (src/cli.ts): a legacy package
 * directory whose package.json names @blockrun/clawrouter. Config fields can be
 * absent on a perfectly ordinary BlockRun install; this cannot be produced by
 * OpenClaw's own bundled router, which ships inside OpenClaw and never writes
 * `~/.openclaw/extensions/clawrouter`.
 *
 * Missing, unreadable, or non-BlockRun reads as "not ours" — this only ever
 * grants a migration, so failing closed costs a stale key and never touches
 * someone else's plugin.
 */
function legacyPackageIsBlockRun(): boolean {
  for (const dir of [
    join(homedir(), ".openclaw", "extensions", "clawrouter"),
    join(homedir(), ".openclaw", "npm", "node_modules", "@blockrun", "clawrouter"),
  ]) {
    try {
      const metadata = JSON.parse(readTextFileSync(join(dir, "package.json"))) as {
        name?: unknown;
      };
      if (metadata.name === "@blockrun/clawrouter") return true;
    } catch {
      // Not installed there, or not readable — no evidence, not a refutation.
    }
  }
  return false;
}

function injectModelsConfig(
  logger: { info: (msg: string) => void },
  options: { forceWrite?: boolean; catalogModels?: typeof VISIBLE_OPENCLAW_MODELS } = {},
): void {
  const visibleModels = options.catalogModels ?? VISIBLE_OPENCLAW_MODELS;
  const visibleIds = visibleModels.map((model) => model.id);
  const configDir = join(homedir(), ".openclaw");
  const configPath = join(configDir, "openclaw.json");

  let config: OpenClawConfig = {};
  let needsWrite = false;

  // Create config directory if it doesn't exist
  if (!existsSync(configDir)) {
    try {
      mkdirSync(configDir, { recursive: true });
      logger.info("Created OpenClaw config directory");
    } catch (err) {
      logger.info(
        `Failed to create config dir: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
  }

  // Load existing config or create new one
  // IMPORTANT: On parse failure, we backup and skip writing to avoid clobbering
  // other plugins' config (e.g. Telegram channels). This prevents a race condition
  // where a partial/corrupt config file causes us to overwrite everything with
  // only our models+agents sections.
  if (existsSync(configPath)) {
    try {
      const content = readTextFileSync(configPath).trim();
      if (content) {
        config = JSON.parse(content);
      } else {
        logger.info("OpenClaw config is empty, initializing");
        needsWrite = true;
      }
    } catch (err) {
      // Config file exists but is corrupt/invalid JSON — likely a partial write
      // from another plugin or a race condition during gateway restart.
      // Backup the corrupt file and SKIP writing to avoid losing other config.
      const backupPath = `${configPath}.backup.${Date.now()}`;
      try {
        copyFileSync(configPath, backupPath);
        logger.info(`Config parse failed, backed up to ${backupPath}`);
      } catch {
        logger.info("Config parse failed, could not create backup");
      }
      logger.info(
        `Skipping config injection (corrupt file): ${err instanceof Error ? err.message : String(err)}`,
      );
      return; // Don't write — we'd lose other plugins' config
    }
  } else {
    logger.info("OpenClaw config not found, creating");
    needsWrite = true;
  }

  // Initialize config structure
  if (!config.models) {
    config.models = {};
    needsWrite = true;
  }
  const models = config.models as Record<string, unknown>;
  if (!models.providers) {
    models.providers = {};
    needsWrite = true;
  }

  const proxyPort = getProxyPort();
  const expectedBaseUrl = `http://127.0.0.1:${proxyPort}/v1`;

  const providers = models.providers as Record<string, unknown>;

  if (!providers.blockrun) {
    // Create new blockrun provider config
    providers.blockrun = {
      baseUrl: expectedBaseUrl,
      api: "openai-completions",
      // apiKey is required by pi-coding-agent's ModelRegistry for providers with models.
      // We use a placeholder since the proxy handles real x402 auth internally.
      apiKey: "x402-proxy-handles-auth",
      models: visibleModels,
    };
    logger.info("Injected BlockRun provider config");
    needsWrite = true;
  } else {
    // Validate and fix existing blockrun config
    const blockrun = providers.blockrun as Record<string, unknown>;
    let fixed = false;

    // Fix: explicitly check for undefined/missing fields
    if (!blockrun.baseUrl || blockrun.baseUrl !== expectedBaseUrl) {
      blockrun.baseUrl = expectedBaseUrl;
      fixed = true;
    }
    // Ensure api field is present
    if (!blockrun.api) {
      blockrun.api = "openai-completions";
      fixed = true;
    }
    // Ensure apiKey is present (required by ModelRegistry for /model picker)
    if (!blockrun.apiKey) {
      blockrun.apiKey = "x402-proxy-handles-auth";
      fixed = true;
    }
    // Refresh models list to the picker-visible subset (TOP_MODELS-filtered).
    // Compare against VISIBLE_OPENCLAW_MODELS so stale or unfiltered arrays
    // (e.g. carryover from pre-v0.12.176 that wrote the full ~175-entry list)
    // get replaced with the trimmed picker set.
    const currentModels = blockrun.models as Array<{ id?: string }>;
    const currentModelIds = new Set<string>(
      Array.isArray(currentModels)
        ? currentModels.map((m) => m?.id).filter((id): id is string => typeof id === "string")
        : [],
    );
    const expectedModelIds = visibleModels.map((m) => m.id);
    const expectedSet = new Set(expectedModelIds);
    const needsModelUpdate =
      JSON.stringify(currentModels) !== JSON.stringify(visibleModels) ||
      !currentModels ||
      !Array.isArray(currentModels) ||
      currentModels.length !== visibleModels.length ||
      expectedModelIds.some((id) => !currentModelIds.has(id)) ||
      Array.from(currentModelIds).some((id) => !expectedSet.has(id));

    if (needsModelUpdate) {
      blockrun.models = visibleModels;
      fixed = true;
      logger.info(`Updated models list (${visibleModels.length} visible models)`);
    }

    if (fixed) {
      logger.info("Fixed incomplete BlockRun provider config");
      needsWrite = true;
    }
  }

  // Set blockrun/auto as default model ONLY on first install (not every load!)
  // This respects user's model selection and prevents hijacking their choice.
  if (!config.agents) {
    config.agents = {};
    needsWrite = true;
  }
  const agents = config.agents as Record<string, unknown>;
  if (!agents.defaults) {
    agents.defaults = {};
    needsWrite = true;
  }
  const defaults = agents.defaults as Record<string, unknown>;
  if (!defaults.model || typeof defaults.model !== "object" || Array.isArray(defaults.model)) {
    // Convert plain string "blockrun/auto" → { primary: "blockrun/auto" }
    // Also handles number, boolean, array, or any other non-object type
    const prev = typeof defaults.model === "string" ? defaults.model : undefined;
    defaults.model = prev ? { primary: prev } : {};
    needsWrite = true;
  }
  const model = defaults.model as Record<string, unknown>;

  // ONLY set default if no primary model exists (first install)
  // Do NOT override user's selection on subsequent loads
  if (!model.primary) {
    model.primary = "blockrun/auto";
    logger.info("Set default model to blockrun/auto (first install)");
    needsWrite = true;
  }

  // Populate agents.defaults.models (the allowlist) with the shared curated
  // BlockRun model list used by install/update scripts too.
  // OpenClaw uses this as a whitelist — only listed models appear in the /model picker.
  // Existing non-blockrun entries are preserved (e.g. from other providers).
  if (!defaults.models || typeof defaults.models !== "object" || Array.isArray(defaults.models)) {
    defaults.models = {};
    needsWrite = true;
  }
  const allowlist = defaults.models as Record<string, unknown>;
  const DEPRECATED_BLOCKRUN_MODELS = ["blockrun/xai/grok-code-fast-1"];
  let removedDeprecatedCount = 0;
  for (const key of DEPRECATED_BLOCKRUN_MODELS) {
    if (allowlist[key]) {
      delete allowlist[key];
      removedDeprecatedCount++;
    }
  }
  if (removedDeprecatedCount > 0) {
    needsWrite = true;
    logger.info(`Removed ${removedDeprecatedCount} deprecated model entries from allowlist`);
  }
  // Sync `blockrun/*` entries to TOP_MODELS exactly: add missing, REMOVE stale.
  // Non-blockrun entries (from other providers like OpenRouter) are preserved.
  // Active prune mirrors what scripts/update.sh / scripts/reinstall.sh do — needed
  // for users on path-based plugin installs where the install scripts never run
  // (otherwise the allowlist accumulates retired models forever).
  const expectedBlockrunKeys = new Set(visibleIds.map((id) => `blockrun/${id}`));
  let addedCount = 0;
  let prunedCount = 0;
  for (const key of Object.keys(allowlist)) {
    if (key.startsWith("blockrun/") && !expectedBlockrunKeys.has(key)) {
      delete allowlist[key];
      prunedCount++;
    }
  }
  for (const id of visibleIds) {
    const key = `blockrun/${id}`;
    if (!allowlist[key]) {
      allowlist[key] = {};
      addedCount++;
    }
  }
  if (addedCount > 0 || prunedCount > 0) {
    needsWrite = true;
    if (prunedCount > 0) {
      logger.info(`Pruned ${prunedCount} stale blockrun/* entries from allowlist`);
    }
    if (addedCount > 0) {
      logger.info(`Added ${addedCount} models to allowlist (${visibleIds.length} total)`);
    }
  }
  // OpenClaw 2026.8+ reads `agents.defaults.modelPolicy.allow` instead of the keys above once
  // it has migrated them, so mirror the same blockrun/* set there (see openclaw-model-policy.ts).
  const policySync = syncBlockrunModelPolicyAllow(defaults, [...expectedBlockrunKeys]);
  if (policySync.added > 0 || policySync.pruned > 0) {
    needsWrite = true;
    logger.info(
      `Synced modelPolicy.allow: +${policySync.added} / -${policySync.pruned} blockrun/* models`,
    );
  }

  // Plugin-id migration (#305) on the gateway-start path.
  //
  // `prepareBlockRunPluginConfig` is otherwise reached only from `clawrouter
  // setup`/`update`/`reinstall` (src/cli.ts). v0.12.265 ran this migration on
  // every gateway start, and dropping that leaves the `npm update -g` + restart
  // path unmigrated — the same way the plugin silently never loaded before that
  // release. Restore it here, where the write is already `isGatewayMode()`-gated
  // below and so cannot trip OpenClaw's install-time baseHash check.
  //
  // Gate it on evidence rather than running unconditionally: that id belongs to
  // OpenClaw's bundled router now, so migrating an entry we did not write would
  // reconfigure an unrelated official plugin.
  //
  // Two kinds of evidence, because config fields alone miss the ordinary case
  // (#319). OpenClaw's installer commits `{ enabled: true }` and nothing else
  // for an enabledByDefault plugin, and the wallet lives at
  // `~/.openclaw/blockrun/wallet.key` rather than in openclaw.json — so a
  // pre-rename BlockRun install usually carries a bare
  // `"clawrouter": { "enabled": true }` with no `walletKey` and no `routing`.
  // Requiring those fields left exactly those users unmigrated on the
  // `npm update -g` + restart path, and the stale key then either enabled a
  // bundled router they never configured or, for a pre-rename opt-out,
  // inverted it: `clawrouter` disabled, `blockrun-clawrouter` enabled by the
  // installer default, and the proxy back up on a machine where it was off.
  //
  // So also accept what `clawrouter setup` already treats as proof: a legacy
  // package directory whose package.json names @blockrun/clawrouter. That is
  // unambiguous in a way config fields are not, and it does not widen the
  // heuristic #313 deliberately narrowed — an entry OpenClaw wrote for its own
  // router has no such directory behind it.
  const legacyEntry = (
    (config.plugins as Record<string, unknown> | undefined)?.entries as
      Record<string, unknown> | undefined
  )?.clawrouter as Record<string, unknown> | undefined;
  const legacyEntryConfig = legacyEntry?.config as Record<string, unknown> | undefined;
  const legacyBlockRunInstall = Boolean(
    legacyEntry &&
    ((["walletKey", "routing"] as const).some(
      (key) => key in legacyEntry || (legacyEntryConfig ? key in legacyEntryConfig : false),
    ) ||
      legacyPackageIsBlockRun()),
  );
  if (legacyBlockRunInstall && prepareBlockRunPluginConfig(config, { legacyBlockRunInstall })) {
    needsWrite = true;
    logger.info(
      `Migrated legacy BlockRun plugin config to ${BLOCKRUN_PLUGIN_ID} (renamed from clawrouter; see #305)`,
    );
  }

  // web_search: set `enabled = true` (safe — boolean, no provider validator),
  // but DELETE any persisted `provider` value. OpenClaw 2026.5.2+ runs a
  // strict known-providers validator on `tools.web.search.provider` at
  // config-load time and during writeConfigFile; persisting `blockrun-exa`
  // (or any plugin-registered provider ID) trips it before register()
  // declares the provider, causing install rollback.
  //
  // With `provider` absent and `enabled = true`, OpenClaw auto-detects the
  // active provider from registered providers — our `registerWebSearchProvider`
  // call in register() makes blockrun-exa the only candidate, so it gets used.
  //
  // Migration: pre-v0.12.186 wrote `blockrun-exa` here. Strip it on next
  // write so users upgrading via install scripts (or `clawrouter setup`)
  // get a clean disk state and the validator stops failing.
  if (!config.tools || typeof config.tools !== "object" || Array.isArray(config.tools)) {
    config.tools = {};
    needsWrite = true;
  }
  const toolsCfg = config.tools as Record<string, unknown>;
  if (!toolsCfg.web || typeof toolsCfg.web !== "object" || Array.isArray(toolsCfg.web)) {
    toolsCfg.web = {};
    needsWrite = true;
  }
  const webCfg = toolsCfg.web as Record<string, unknown>;
  if (!webCfg.search || typeof webCfg.search !== "object" || Array.isArray(webCfg.search)) {
    webCfg.search = {};
    needsWrite = true;
  }
  const searchCfg = webCfg.search as Record<string, unknown>;
  if (searchCfg.provider === BLOCKRUN_EXA_PROVIDER_ID) {
    delete searchCfg.provider;
    needsWrite = true;
    logger.info(
      `Removed legacy tools.web.search.provider=${BLOCKRUN_EXA_PROVIDER_ID} (auto-detected at runtime now)`,
    );
  }
  // Auto-enable search by default, but RESPECT explicit opt-out.
  // If the user (or env BLOCKRUN_WEB_SEARCH=off) has signaled "disabled",
  // leave the field alone — otherwise their opt-out gets clobbered on every
  // plugin load and they'd be stuck with blockrun-exa coming back to life.
  if (!isBlockrunWebSearchDisabled(config) && searchCfg.enabled !== true) {
    searchCfg.enabled = true;
    needsWrite = true;
  }

  if (removeManagedBlockrunMcpServerConfig(config)) {
    needsWrite = true;
    logger.info(
      `Removed bundled BlockRun MCP server config (${BLOCKRUN_MCP_SERVER_NAME}) — restart the gateway to free any leaked processes`,
    );
  }

  // Write config file if any changes were made
  // Use atomic write (temp file + rename) to prevent partial writes that could
  // corrupt the config and cause other plugins to lose their settings on next load.
  //
  // CRITICAL: Skip writes outside gateway mode. OpenClaw's `plugins install`
  // (and other CLI commands that load plugins) loads the config, hashes it as
  // a baseHash, runs plugin activation, then commits its own changes via
  // replaceConfigFile() which calls assertBaseHashMatches(). If we write the
  // file from inside our activation hook, the hash check fails with
  // ConfigMutationConflictError and the entire install rolls back — leaving
  // the user stranded on the previous version. Defer to first gateway start
  // (gateway mode), where no install transaction is in flight; the same hooks
  // re-run there and writes succeed cleanly.
  if (needsWrite) {
    if (!isGatewayMode() && !options.forceWrite) {
      logger.info("Deferring config write to first gateway start (outside gateway mode)");
      return;
    }
    try {
      const tmpPath = `${configPath}.tmp.${process.pid}`;
      writeFileSync(tmpPath, JSON.stringify(config, null, 2), { mode: 0o600 });
      renameSync(tmpPath, configPath);
      chmodSync(configPath, 0o600);
      logger.info("Smart routing enabled (blockrun/auto)");
    } catch (err) {
      logger.info(`Failed to write config: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * Add the runtime provider entry when the host exposes a mutable config.
 *
 * OpenClaw 2026.10.x freezes the plugin API config during registration. The
 * persisted config has already been handled by injectModelsConfig(), and
 * registerProvider() is the authoritative runtime registration path, so a
 * frozen runtime config must not make plugin registration fail.
 */
function setRuntimeProviderConfig(
  api: Pick<OpenClawPluginApi, "config" | "logger">,
  runtimePort: number,
): void {
  try {
    if (!api.config.models) {
      api.config.models = { providers: {} };
    }
    if (!api.config.models.providers) {
      api.config.models.providers = {};
    }
    api.config.models.providers.blockrun = {
      baseUrl: `http://127.0.0.1:${runtimePort}/v1`,
      api: "openai-completions",
      // apiKey is required by pi-coding-agent's ModelRegistry for providers with models.
      apiKey: "x402-proxy-handles-auth",
      models: VISIBLE_OPENCLAW_MODELS,
    };
  } catch {
    api.logger.debug?.(
      "OpenClaw runtime config is read-only; using the persisted BlockRun provider config",
    );
  }
}

function removeRuntimeMcpConfig(api: Pick<OpenClawPluginApi, "config" | "logger">): boolean {
  try {
    return removeManagedBlockrunMcpServerConfig(api.config);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      error instanceof TypeError &&
      /read only|not extensible|Cannot (?:add|assign|delete)/i.test(message)
    ) {
      api.logger.debug?.("OpenClaw runtime MCP config is read-only; skipping managed MCP cleanup");
      return false;
    }
    throw error;
  }
}

/**
 * Repair the per-agent model cache OpenClaw keeps at
 * `~/.openclaw/agents/<agent>/agent/models.json`.
 *
 * This is a THIRD model-list plane, distinct from the two in `openclaw.json`
 * (`models.providers.blockrun.models` = the picker, `agents.defaults.models` =
 * the allowlist). Nothing synced it, so it rotted independently: a machine whose
 * openclaw.json `injectModelsConfig` had just repaired to the current 47 still
 * had 155 entries here — 127 long-retired models (gpt-5.2, gpt-4.1, o1 …) plus
 * duplicate `free` / `moonshot/kimi-k2.5` rows, and none of the current
 * flagships. That is what surfaces as stale and duplicated rows in the picker.
 *
 * Only rewrites when the cache already has a `blockrun` provider — we repair our
 * own entry, never introduce one — and leaves every other provider and each
 * provider's non-`models` fields (baseUrl/api/apiKey) untouched.
 *
 * Gated like `injectModelsConfig`: outside gateway mode this is a no-op unless
 * forced. `openclaw plugins install` runs activation hooks inside a transaction,
 * and writing OpenClaw's own state from under it is what stranded users before
 * (see the baseHash note on the config write above).
 */
function syncAgentModelCache(
  logger: { info: (msg: string) => void },
  options: { forceWrite?: boolean; catalogModels?: typeof VISIBLE_OPENCLAW_MODELS } = {},
): void {
  if (!isGatewayMode() && !options.forceWrite) return;
  const visibleModels = options.catalogModels ?? VISIBLE_OPENCLAW_MODELS;

  const agentsDir = join(homedir(), ".openclaw", "agents");
  if (!existsSync(agentsDir)) return;

  let agentDirs: string[];
  try {
    agentDirs = readdirSync(agentsDir);
  } catch {
    return;
  }

  const expectedIds = visibleModels.map((m) => m.id);

  for (const agent of agentDirs) {
    const cachePath = join(agentsDir, agent, "agent", "models.json");
    if (!existsSync(cachePath)) continue;

    try {
      const raw = readTextFileSync(cachePath).trim();
      if (!raw) continue;
      const cache = JSON.parse(raw) as {
        providers?: Record<string, { models?: Array<{ id?: string }> } | unknown>;
      };
      if (!cache || typeof cache !== "object" || Array.isArray(cache)) continue;

      const blockrun = cache.providers?.blockrun;
      if (!blockrun || typeof blockrun !== "object" || Array.isArray(blockrun)) continue;

      const entry = blockrun as { models?: Array<{ id?: string }> };
      const current = entry.models;
      // Positional compare: order is what the picker renders, so a set-equal but
      // reordered list still needs the rewrite.
      const upToDate =
        Array.isArray(current) &&
        JSON.stringify(current) === JSON.stringify(visibleModels) &&
        current.length === expectedIds.length &&
        current.every((m, i) => m?.id === expectedIds[i]);
      if (upToDate) continue;

      const staleCount = Array.isArray(current) ? current.length : 0;
      entry.models = visibleModels;

      const tmpPath = `${cachePath}.tmp.${process.pid}`;
      writeFileSync(tmpPath, JSON.stringify(cache, null, 2), { mode: 0o600 });
      renameSync(tmpPath, cachePath);
      logger.info(
        `Repaired ${agent} model cache: ${staleCount} → ${expectedIds.length} BlockRun models`,
      );
    } catch (err) {
      // A corrupt or unreadable cache is OpenClaw's to regenerate — never fail setup over it.
      logger.info(
        `Skipped ${agent} model cache: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/**
 * Inject dummy auth profile for BlockRun into agent auth stores.
 *
 * The legacy ``auth-profiles.json`` write is now deliberately narrow:
 *
 * - Wherever ``openclaw-agent.sqlite`` exists, the SQLite auth store is
 *   authoritative. Writing the legacy JSON beside it is at best ignored, at
 *   worst a failed-closed migration trigger: since OpenClaw 2026.8.1 a
 *   leftover legacy file beside a store that holds no profiles fails auth
 *   migration for the whole agent fleet. So we never write there, and we
 *   clean up the placeholder we previously injected.
 * - The shared auth-owner directory (``main``) is managed by OpenClaw
 *   itself; a placeholder written there can shadow that state. The
 *   provider's real auth comes from the x402 proxy (and the apiKey
 *   injectModelsConfig writes into openclaw.json), so nothing is lost.
 * - Only on very old installs with no SQLite store at all do we keep the
 *   original JSON bootstrap, which those releases import.
 */
function injectAuthProfile(logger: { info: (msg: string) => void }): void {
  const agentsDir = join(homedir(), ".openclaw", "agents");

  // Create agents directory if it doesn't exist
  if (!existsSync(agentsDir)) {
    try {
      mkdirSync(agentsDir, { recursive: true });
    } catch (err) {
      logger.info(
        `Could not create agents dir: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
  }

  try {
    // Find all agent directories
    let agents = readdirSync(agentsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);

    // Always ensure "main" agent has auth (most common agent)
    if (!agents.includes("main")) {
      agents = ["main", ...agents];
    }

    for (const agentId of agents) {
      const authDir = join(agentsDir, agentId, "agent");
      const authPath = join(authDir, "auth-profiles.json");
      const sqlitePath = join(authDir, "openclaw-agent.sqlite");

      // SQLite store exists: it is authoritative, and the legacy JSON is
      // obsolete. Remove our own placeholder and never rewrite it.
      if (existsSync(sqlitePath)) {
        removeInjectedAuthPlaceholder(authPath, logger, agentId);
        continue;
      }

      // Never write into the shared auth-owner directory. OpenClaw manages
      // its credentials centrally, and a leftover legacy file there is what
      // fails dispatch closed on 2026.8.1+ when that store is empty.
      if (agentId === "main") {
        removeInjectedAuthPlaceholder(authPath, logger, agentId);
        continue;
      }

      // Create agent dir if needed
      if (!existsSync(authDir)) {
        try {
          mkdirSync(authDir, { recursive: true });
        } catch {
          continue; // Skip if we can't create the dir
        }
      }

      // Load or create auth-profiles.json with correct OpenClaw format
      // Format: { version: 1, profiles: { "provider:profileId": { type, provider, key } } }
      let store: { version: number; profiles: Record<string, unknown> } = {
        version: 1,
        profiles: {},
      };
      if (existsSync(authPath)) {
        try {
          const existing = JSON.parse(readTextFileSync(authPath));
          // Check if valid OpenClaw format (has version and profiles)
          if (existing.version && existing.profiles) {
            store = existing;
          }
          // Old format without version/profiles is discarded and recreated
        } catch {
          // Invalid JSON, use fresh store
        }
      }

      // Check if blockrun auth already exists (OpenClaw format: profiles["provider:profileId"])
      const profileKey = "blockrun:default";
      if (store.profiles[profileKey]) {
        continue; // Already configured
      }

      // Inject placeholder auth for blockrun (OpenClaw format)
      // The proxy handles real x402 auth internally, this just satisfies OpenClaw's lookup
      store.profiles[profileKey] = {
        type: "api_key",
        provider: "blockrun",
        key: "x402-proxy-handles-auth",
      };

      try {
        writePrivateJsonSync(authPath, store);
        logger.info(`Injected BlockRun auth profile for agent: ${agentId}`);
      } catch (err) {
        logger.info(
          `Could not inject auth for ${agentId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } catch (err) {
    logger.info(`Auth injection failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Remove a legacy ``auth-profiles.json`` — but only when it contains nothing
 * but the exact placeholder this plugin injects. A real user credential file
 * is never touched.
 */
function removeInjectedAuthPlaceholder(
  authPath: string,
  logger: { info: (msg: string) => void },
  agentId: string,
): void {
  try {
    if (!existsSync(authPath)) return;
    const parsed = JSON.parse(readTextFileSync(authPath)) as {
      profiles?: Record<string, unknown>;
    };
    const profiles = parsed?.profiles;
    if (!profiles || typeof profiles !== "object" || Array.isArray(profiles)) return;
    const keys = Object.keys(profiles);
    if (keys.length !== 1 || keys[0] !== "blockrun:default") return;
    const entry = profiles["blockrun:default"];
    if (!entry || typeof entry !== "object") return;
    const profile = entry as { type?: unknown; provider?: unknown; key?: unknown };
    if (
      profile.type !== "api_key" ||
      profile.provider !== "blockrun" ||
      profile.key !== "x402-proxy-handles-auth"
    ) {
      return;
    }
    unlinkSync(authPath);
    logger.info(`Removed legacy BlockRun auth placeholder for agent: ${agentId}`);
  } catch {
    // Unreadable or not our file — leave it alone.
  }
}

// Store active proxy handle for cleanup on gateway_stop
let activeProxyHandle: Awaited<ReturnType<typeof startProxy>> | null = null;
let pendingConfiguredStartupApi: OpenClawPluginApi | null = null;
type ProcessWithClawRouterState = NodeJS.Process & {
  __clawrouterProxyStarted?: boolean;
  __clawrouterDeferredStartTimer?: ReturnType<typeof setTimeout>;
  __clawrouterStartupGeneration?: number;
  __clawrouterStartedWithEmptyConfig?: boolean;
  __clawrouterStartupPhase?: "idle" | "probing" | "starting" | "running";
  /** Suppress verbose registration logs on repeat register() calls. */
  __clawrouterRegistrationLogged?: boolean;
};

function clearDeferredProxyStartTimer(
  proc: ProcessWithClawRouterState = process as ProcessWithClawRouterState,
): boolean {
  if (!proc.__clawrouterDeferredStartTimer) return false;
  clearTimeout(proc.__clawrouterDeferredStartTimer);
  proc.__clawrouterDeferredStartTimer = undefined;
  return true;
}

function beginProxyStartupAttempt(
  proc: ProcessWithClawRouterState = process as ProcessWithClawRouterState,
  startedWithEmptyConfig = false,
): number {
  const generation = (proc.__clawrouterStartupGeneration ?? 0) + 1;
  proc.__clawrouterStartupGeneration = generation;
  proc.__clawrouterProxyStarted = true;
  proc.__clawrouterStartedWithEmptyConfig = startedWithEmptyConfig;
  proc.__clawrouterStartupPhase = "probing";
  return generation;
}

function isProxyStartupCurrent(
  generation: number,
  proc: ProcessWithClawRouterState = process as ProcessWithClawRouterState,
): boolean {
  return (
    proc.__clawrouterStartupGeneration === generation && proc.__clawrouterProxyStarted === true
  );
}

function resetProxyStartupState(): void {
  const proc = process as ProcessWithClawRouterState;
  clearDeferredProxyStartTimer(proc);
  pendingConfiguredStartupApi = null;
  proc.__clawrouterStartupGeneration = (proc.__clawrouterStartupGeneration ?? 0) + 1;
  proc.__clawrouterProxyStarted = false;
  proc.__clawrouterStartedWithEmptyConfig = false;
  proc.__clawrouterStartupPhase = "idle";
  setActiveProxy(null);
}

function startPendingConfiguredProxyIfQueued(
  proc: ProcessWithClawRouterState = process as ProcessWithClawRouterState,
): boolean {
  if (!pendingConfiguredStartupApi) return false;
  if (proc.__clawrouterProxyStarted || activeProxyHandle) {
    pendingConfiguredStartupApi = null;
    return false;
  }
  const api = pendingConfiguredStartupApi;
  pendingConfiguredStartupApi = null;
  const generation = beginProxyStartupAttempt(proc, false);
  api.logger.info("Starting proxy with populated pluginConfig");
  startProxyAfterPortProbe(api, generation);
  return true;
}

function resumePendingConfiguredProxyAfterStaleFailure(
  proc: ProcessWithClawRouterState = process as ProcessWithClawRouterState,
): boolean {
  if (!pendingConfiguredStartupApi) return false;
  if (proc.__clawrouterProxyStarted || activeProxyHandle) return false;
  proc.__clawrouterStartupPhase = "idle";
  return startPendingConfiguredProxyIfQueued(proc);
}

function supersedeEmptyConfigStartup(api: OpenClawPluginApi): void {
  const proc = process as ProcessWithClawRouterState;
  pendingConfiguredStartupApi = api;
  proc.__clawrouterStartupGeneration = (proc.__clawrouterStartupGeneration ?? 0) + 1;
  proc.__clawrouterProxyStarted = false;
  proc.__clawrouterStartedWithEmptyConfig = false;

  if (activeProxyHandle) {
    const oldHandle = activeProxyHandle;
    activeProxyHandle = null;
    setActiveProxy(null);
    proc.__clawrouterStartupPhase = "idle";
    void oldHandle
      .close()
      .catch(() => {})
      .finally(() => {
        startPendingConfiguredProxyIfQueued(proc);
      });
    return;
  }

  if (proc.__clawrouterStartupPhase === "starting") {
    api.logger.info(
      "Populated pluginConfig arrived during provisional startup — queued restart with current config",
    );
    return;
  }

  proc.__clawrouterStartupPhase = "idle";
  startPendingConfiguredProxyIfQueued(proc);
}

/**
 * Start the x402 proxy in the background.
 * Called from register() because OpenClaw's loader only invokes register(),
 * treating activate() as an alias (def.register ?? def.activate).
 */
async function startProxyInBackground(
  api: OpenClawPluginApi,
  startupGeneration?: number,
): Promise<boolean> {
  const proc = process as ProcessWithClawRouterState;
  if (startupGeneration !== undefined && isProxyStartupCurrent(startupGeneration, proc)) {
    proc.__clawrouterStartupPhase = "starting";
  }

  // An API key, if the user has one, is resolved before any wallet is touched.
  // resolveOrGenerateWalletKey() below *generates* a wallet as a side effect,
  // and a customer paying by card must not end up with a private key they never
  // asked for and a "back this up" warning they cannot act on.
  const pluginApiKey = api.pluginConfig?.apiKey as string | undefined;
  // A configured-but-invalid key is refused rather than ignored, for the same
  // reason resolveApiKey() refuses one: "look elsewhere" ends at a different
  // account or at resolveOrGenerateWalletKey(), which mints a wallet and spends
  // USDC the user meant to bill to their account. An empty value is "unset",
  // not "invalid" — clearing a config field is a normal way to turn it off.
  if (typeof pluginApiKey === "string" && pluginApiKey.trim() && !isValidApiKey(pluginApiKey)) {
    throw new Error(
      `pluginConfig.apiKey is set but is not a BlockRun key (expected brk_…). ` +
        `Fix it or remove it — refusing to fall back to another credential.`,
    );
  }
  const resolvedApiKey =
    typeof pluginApiKey === "string" && isValidApiKey(pluginApiKey)
      ? { key: pluginApiKey.trim(), source: "config" as const }
      : await resolveApiKey();
  const apiKey = resolvedApiKey?.key;

  // Resolve wallet key: plugin config → explicit env → BlockRun Core → legacy migration → generate.
  // pluginConfig.walletKey is declared in openclaw.plugin.json configSchema but
  // was previously never read here — that was a bug.
  const configKey = api.pluginConfig?.walletKey as string | undefined;
  let wallet: WalletResolution | undefined;

  if (apiKey) {
    api.logger.info(
      `Using BlockRun API key ${maskApiKey(apiKey)} (from ${resolvedApiKey!.source}) — billing account credit, no wallet`,
    );
  } else if (typeof configKey === "string" && /^0x[0-9a-fA-F]{64}$/.test(configKey)) {
    const account = privateKeyToAccount(configKey as `0x${string}`);
    wallet = { key: configKey, address: account.address, source: "config" };
  } else {
    if (configKey !== undefined) {
      api.logger.warn(
        `pluginConfig.walletKey is set but invalid (expected 0x + 64 hex chars) — falling back to the BlockRun wallet`,
      );
    }
    wallet = await resolveOrGenerateWalletKey();
  }

  // Log wallet source
  if (!wallet) {
    // API-key mode — nothing to report, the line above already said so.
  } else if (wallet.source === "generated") {
    api.logger.warn(`════════════════════════════════════════════════`);
    api.logger.warn(`  NEW WALLET GENERATED — BACK UP YOUR KEY NOW!`);
    api.logger.warn(`  Address : ${wallet.address}`);
    api.logger.warn(`  Run /wallet export to get your private key`);
    api.logger.warn(`  Losing this key = losing your USDC funds`);
    api.logger.warn(`════════════════════════════════════════════════`);
  } else if (wallet.source === "core") {
    api.logger.info(`Using BlockRun Core wallet: ${wallet.address}`);
  } else if (wallet.source === "saved") {
    api.logger.info(`Using saved wallet: ${wallet.address}`);
  } else if (wallet.source === "config") {
    api.logger.info(`Using wallet from plugin config: ${wallet.address}`);
  } else {
    api.logger.info(`Using wallet from BLOCKRUN_WALLET_KEY: ${wallet.address}`);
  }

  // Resolve routing config overrides from plugin config
  const routingConfig = api.pluginConfig?.routing as Partial<RoutingConfig> | undefined;

  const maxCostPerRunUsd =
    typeof api.pluginConfig?.maxCostPerRun === "number" &&
    Number.isFinite(api.pluginConfig.maxCostPerRun)
      ? (api.pluginConfig.maxCostPerRun as number)
      : undefined;

  const maxCostPerRunMode: "graceful" | "strict" =
    api.pluginConfig?.maxCostPerRunMode === "strict" ? "strict" : "graceful";

  if (maxCostPerRunUsd !== undefined) {
    api.logger.info(
      `Cost cap: $${maxCostPerRunUsd.toFixed(2)} per session (mode: ${maxCostPerRunMode})`,
    );
  }

  // Restart semantics for the process-wide ledger. The rolling hourly/daily
  // windows and the history behind them survive an in-process proxy restart —
  // that is the point of a shared ledger. Two things must NOT survive it:
  //   - limits, which are re-read so a hand-edit to spending.json made while
  //     the proxy was up still applies
  //   - the session window, which docs/configuration.md and the /policy help
  //     both define as resetting on restart. It used to reset by accident
  //     (every startProxy built its own SpendControl); with one ledger for the
  //     whole process it has to be reset on purpose, or `session` quietly
  //     becomes "since the gateway booted".
  const sharedControl = getSharedSpendControl();
  sharedControl.reloadLimits();
  sharedControl.resetSession();
  const proxy = await startProxy({
    ...(apiKey ? { apiKey } : { wallet: wallet! }),
    routingConfig,
    maxCostPerRunUsd,
    maxCostPerRunMode,
    // The process-wide ledger: the polymarket tool and the /policy command
    // registered below use the same instance, so hourly/daily/session windows
    // cover every surface and a /policy write reaches the live signer.
    spendControl: sharedControl,
    onCatalogUpdated: (catalogModels) => {
      if (startupGeneration !== undefined && !isProxyStartupCurrent(startupGeneration)) return;
      injectModelsConfig(api.logger, { catalogModels });
      syncAgentModelCache(api.logger, { catalogModels });
    },
    onReady: (port) => {
      api.logger.info(`BlockRun ${apiKey ? "API-key" : "x402"} proxy listening on port ${port}`);
    },
    onError: (error) => {
      api.logger.error(`BlockRun proxy error: ${error.message}`);
    },
    onRouted: (decision) => {
      const cost = decision.costEstimate.toFixed(4);
      const saved = (decision.savings * 100).toFixed(0);
      api.logger.info(
        `[${decision.tier}] ${decision.model} $${cost} (saved ${saved}%) | ${decision.reasoning}`,
      );
    },
    onShadowRouted: (comparison) => {
      api.logger.info(
        `[router-shadow] executed=${comparison.executed.model} (${comparison.executed.method}) ` +
          `candidate=${comparison.shadow.model} (${comparison.shadow.method}) ` +
          `same=${comparison.sameModel} tools=${comparison.hasTools} ` +
          `vision=${comparison.hasVision} structured=${comparison.requiresStructuredOutput}`,
      );
    },
    onLowBalance: (info) => {
      api.logger.warn(`[!] Low balance: ${info.balanceUSD}. Fund wallet: ${info.walletAddress}`);
    },
    onInsufficientFunds: (info) => {
      api.logger.error(
        `[!] Insufficient funds. Balance: ${info.balanceUSD}, Needed: ${info.requiredUSD}. Fund wallet: ${info.walletAddress}`,
      );
    },
  });

  if (startupGeneration !== undefined && !isProxyStartupCurrent(startupGeneration)) {
    try {
      await proxy.close();
    } catch {
      // Best-effort cleanup for stale startup attempts
    }
    proc.__clawrouterStartupPhase = "idle";
    startPendingConfiguredProxyIfQueued(proc);
    return false;
  }

  setActiveProxy(proxy);
  activeProxyHandle = proxy;
  proc.__clawrouterStartupPhase = "running";

  const startupExclusions = loadExcludeList();
  if (startupExclusions.size > 0) {
    api.logger.info(
      `Model exclusions active (${startupExclusions.size}): ${[...startupExclusions].join(", ")}`,
    );
  }

  api.logger.info(`ClawRouter ready — smart routing enabled`);
  api.logger.info(`Pricing: Simple ~$0.001 | Code ~$0.01 | Complex ~$0.05 | Free: $0`);

  // API-key mode has no wallet balance to check and no address to fund: the
  // gateway holds the books and refuses with a 402 that names the top-up page.
  if (apiKey) {
    api.logger.info(`Billing: BlockRun account credit — top up at ${PORTAL_CREDITS_URL}`);
    return true;
  }

  // Non-blocking balance check AFTER proxy is ready (won't hang startup)
  // Uses the proxy's chain-aware balance monitor and matching active-chain address.
  const currentChain = await resolvePaymentChain();
  const displayAddress =
    currentChain === "solana" && proxy.solanaAddress ? proxy.solanaAddress : wallet!.address;
  const network = PAYMENT_CHAIN_LABELS[currentChain];
  proxy.balanceMonitor
    .checkBalance()
    .then(async (balance) => {
      if (balance.isEmpty) {
        api.logger.info(`Wallet (${network}): ${displayAddress}`);
        api.logger.info(
          `Balance: $0.00 — send USDC on ${network} to the address above to unlock paid models.`,
        );
      } else if (balance.isLow) {
        api.logger.info(
          `Wallet (${network}): ${displayAddress} | Balance: ${balance.balanceUSD} (low — top up soon)`,
        );
      } else {
        api.logger.info(`Wallet (${network}): ${displayAddress} | Balance: ${balance.balanceUSD}`);
      }
      // On Solana, if USDC is low/empty, check for SOL and suggest swap
      if (currentChain === "solana" && (balance.isEmpty || balance.isLow)) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const solLamports: bigint = await (proxy.balanceMonitor as any).checkSolBalance();
          // Only suggest if they have meaningful SOL (> 0.01 SOL = 10M lamports)
          if (solLamports > 10_000_000n) {
            const sol = Number(solLamports) / 1_000_000_000;
            api.logger.info(
              `You have ${sol.toFixed(2)} SOL — swap to USDC: https://jup.ag/swap/SOL-USDC`,
            );
          }
        } catch {
          // SOL check is best-effort, don't block startup
        }
      }
    })
    .catch(() => {
      api.logger.info(`Wallet (${network}): ${displayAddress} | Balance: (checking...)`);
    });
  return true;
}

/**
 * Probe the proxy port and start the proxy in the background if free.
 * Extracted so the deferred-startup timer (#147 fix) can call it too.
 */
function startProxyAfterPortProbe(api: OpenClawPluginApi, startupGeneration: number): void {
  const proxyPort = getProxyPort();
  const portProbe = import("node:net").then(
    (net) =>
      new Promise<boolean>((resolve) => {
        const sock = net.connect({ host: "127.0.0.1", port: proxyPort }, () => {
          sock.destroy();
          resolve(true); // port is already in use
        });
        sock.on("error", () => resolve(false)); // port is free
        sock.setTimeout(500, () => {
          sock.destroy();
          resolve(false);
        });
      }),
  );
  portProbe
    .then((portInUse) => {
      if (!isProxyStartupCurrent(startupGeneration)) {
        return;
      }
      if (portInUse) {
        resetProxyStartupState();
        api.logger.info(
          `Port ${proxyPort} already in use — skipping proxy startup (another instance running)`,
        );
        return;
      }
      return startProxyInBackground(api, startupGeneration).then(async (started) => {
        if (!started || !isProxyStartupCurrent(startupGeneration)) {
          return;
        }
        const port = getProxyPort();
        const healthy = await waitForProxyHealth(port, 15000);
        if (!healthy && isProxyStartupCurrent(startupGeneration)) {
          api.logger.warn(`Proxy health check timed out, commands may not work immediately`);
        }
      });
    })
    .catch((err) => {
      if (isProxyStartupCurrent(startupGeneration)) {
        resetProxyStartupState();
      } else {
        resumePendingConfiguredProxyAfterStaleFailure();
      }
      api.logger.error(
        `Failed to start BlockRun proxy: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
}

// createStatsCommand moved to src/commands/stats.ts

// createExcludeCommand moved to src/commands/exclude.ts

/**
 * /wallet command handler for ClawRouter.
 * - /wallet or /wallet status: Show wallet address, balance, usage, and key file location
 * - /wallet export: Show private key for backup (with security warning)
 */

// Local directories where the proxy saves media files
const IMAGE_DIR = join(homedir(), ".openclaw", "blockrun", "images");
const AUDIO_DIR = join(homedir(), ".openclaw", "blockrun", "audio");

/**
 * Parse a `/cr-call` args string.
 *
 * Shape: `/cr-call +14155552671 "Tell them X" [--voice nat] [--max-duration 5] [--from +1...] [--language en-US]`
 *
 * - First token starting with `+` is `to` (E.164 destination).
 * - All remaining non-flag tokens are joined into `task` (the prompt for the AI agent).
 *   Quoted spans stay intact.
 * - Flags accept both `--key value` (space-separated) and `--key=value` forms.
 */
export function parseCallArgs(raw: string): {
  to?: string;
  task: string;
  voice?: string;
  max_duration?: number;
  from?: string;
  language?: string;
} {
  let to: string | undefined;
  let voice: string | undefined;
  let from: string | undefined;
  let language: string | undefined;
  let max_duration: number | undefined;
  const taskParts: string[] = [];
  // Tokenize: keep "quoted spans" together as a single token (sans quotes).
  const tokens = raw.trim().match(/"[^"]*"|\S+/g) ?? [];
  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i];
    const tok = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
    // --key=value form
    const eqMatch = tok.match(/^--(voice|max-duration|max_duration|from|language|lang)=(.+)$/);
    if (eqMatch) {
      const [, key, value] = eqMatch;
      if (key === "voice") voice = value;
      else if (key === "max-duration" || key === "max_duration") max_duration = Number(value);
      else if (key === "from") from = value;
      else if (key === "language" || key === "lang") language = value;
      continue;
    }
    // --key value form
    const spaceMatch = tok.match(/^--(voice|max-duration|max_duration|from|language|lang)$/);
    if (spaceMatch) {
      const next = tokens[i + 1];
      if (next !== undefined) {
        const value = next.startsWith('"') && next.endsWith('"') ? next.slice(1, -1) : next;
        const key = spaceMatch[1];
        if (key === "voice") voice = value;
        else if (key === "max-duration" || key === "max_duration") max_duration = Number(value);
        else if (key === "from") from = value;
        else if (key === "language" || key === "lang") language = value;
        i++;
      }
      continue;
    }
    // First +E.164-shaped token wins as `to`
    if (!to && /^\+\d{6,15}$/.test(tok)) {
      to = tok;
      continue;
    }
    taskParts.push(tok);
  }
  return {
    to,
    task: taskParts.join(" ").trim(),
    voice,
    from,
    language,
    ...(Number.isFinite(max_duration) ? { max_duration } : {}),
  };
}

/**
 * Parse a `/cr-imagegen` or `/videogen` args string.
 * Supports `--model=<alias>`, `--size=<WxH>`, `--n=<int>`, `--duration=<int>`.
 * Everything else — in order — is joined into the prompt.
 */
function parseGenArgs(raw: string): {
  prompt: string;
  model?: string;
  size?: string;
  n?: number;
  duration?: number;
} {
  const promptParts: string[] = [];
  let model: string | undefined;
  let size: string | undefined;
  let n: number | undefined;
  let duration: number | undefined;
  // Split on whitespace but keep --flag=value together (no shell-style quoting).
  const tokens = raw.trim().match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  for (const tok of tokens) {
    const t = tok.startsWith('"') && tok.endsWith('"') ? tok.slice(1, -1) : tok;
    const flagMatch = t.match(/^--(model|size|n|count|duration|duration_seconds)=(.+)$/);
    if (flagMatch) {
      const [, key, value] = flagMatch;
      if (key === "model") model = value;
      else if (key === "size") size = value;
      else if (key === "n" || key === "count") n = Number(value);
      else if (key === "duration" || key === "duration_seconds") duration = Number(value);
      continue;
    }
    promptParts.push(t);
  }
  return {
    prompt: promptParts.join(" ").trim(),
    model,
    size,
    ...(Number.isFinite(n) ? { n } : {}),
    ...(Number.isFinite(duration) ? { duration } : {}),
  };
}

/**
 * Build the ImageGenerationProvider that registers BlockRun image models
 * with OpenClaw's native image generation UI.
 * Delegates to the local proxy (which handles x402 payment).
 */
export function buildImageGenerationProvider(): ImageGenerationProviderPlugin {
  return {
    id: "blockrun",
    label: "BlockRun",
    defaultModel: "google/nano-banana",
    // Must stay in sync with IMAGE_PRICING (proxy.ts). OpenClaw sends the
    // picked id straight to /v1/images/generations, which forwards the body
    // verbatim with no alias resolution, so a retired id here is a guaranteed
    // upstream 400. dall-e-3 (delisted 2026-05-25) and flux-1.1-pro (no
    // gateway entry) were dropped in v0.12.227 and had lingered here.
    // Kept as a hand-written array (not spread from IMAGE_MODEL_IDS) because
    // this is the picker's curated display order — default model first, which
    // IMAGE_PRICING declaration order does not give — and because the
    // lifecycle tests fully mock ./proxy.js. Set-equality is enforced by
    // src/index.image-provider.test.ts, which pins the two lists together.
    models: [
      "google/nano-banana",
      "google/nano-banana-2",
      "google/nano-banana-2-lite",
      "google/nano-banana-2.1",
      "google/nano-banana-3",
      "google/nano-banana-pro",
      "openai/gpt-image-2",
      "openai/gpt-image-2.5-flare",
      "openai/gpt-image-2.5-sunburst",
      "openai/gpt-image-2.6-flare",
      "openai/gpt-image-2.6-sunburst",
      "bytedance/seedream-5-pro",
      "xai/grok-imagine-image",
      "xai/grok-imagine-image-2.0",
      "xai/grok-imagine-image-pro",
      "zai/cogview-4",
    ],
    capabilities: {
      generate: {
        maxCount: 1,
        supportsSize: true,
        supportsAspectRatio: false,
        supportsResolution: false,
      },
      // Edit is served for gpt-image-2, gpt-image-2.5-sunburst,
      // gpt-image-2.6-sunburst and the five nano-banana models (blockrun
      // EDIT_SUPPORTED_MODELS; both Flares are rejected); OpenClaw's UI picks a
      // compatible model at edit time via /v1/images/image2image.
      edit: { enabled: true },
      // Union of every size the gateway accepts across the models above,
      // live-probed 2026-08-23 (the gateway validates size per-model BEFORE
      // payment and 400s unknown ones — 1216x832 / 1792x1024 / 1024x1792 were
      // accepted by no model and are gone with dall-e-3). Pinned against
      // IMAGE_MODEL_SIZES (proxy.ts) by src/index.image-provider.test.ts.
      geometry: {
        sizes: [
          "512x512",
          "768x768",
          "768x1344",
          "1024x1024",
          "1024x1536",
          "1280x720",
          "1344x768",
          "1440x1440",
          "1536x1024",
          "1600x2848",
          "1728x2304",
          "2048x1024",
          "2048x2048",
          "2304x1728",
          "2848x1600",
          "4096x4096",
        ],
      },
    },
    isConfigured: hasConfiguredWallet,
    generateImage: async (req: ImageGenerationRequest) => {
      const port = getProxyPort();
      const body = JSON.stringify({
        model: req.model,
        prompt: req.prompt,
        size: req.size ?? "1024x1024",
        n: req.count ?? 1,
      });
      const resp = await fetch(`http://127.0.0.1:${port}/v1/images/generations`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: req.timeoutMs ? AbortSignal.timeout(req.timeoutMs) : undefined,
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        throw new Error(`BlockRun image generation failed (${resp.status}): ${errText}`);
      }
      const result = (await resp.json()) as {
        data?: Array<{ url?: string; revised_prompt?: string }>;
        model?: string;
      };
      const images = await Promise.all(
        (result.data ?? []).map(async (img) => {
          // URL format: http://localhost:PORT/images/FILENAME
          const filename = img.url?.split("/images/").pop();
          if (!filename) throw new Error(`Unexpected image URL format: ${img.url}`);
          const filePath = join(IMAGE_DIR, filename);
          const buffer = await readFileAsync(filePath);
          const ext = filename.split(".").pop()?.toLowerCase() ?? "png";
          const mimeType =
            ext === "jpg" || ext === "jpeg"
              ? "image/jpeg"
              : ext === "webp"
                ? "image/webp"
                : "image/png";
          return { buffer, mimeType, fileName: filename, revisedPrompt: img.revised_prompt };
        }),
      );
      return { images, model: result.model ?? req.model };
    },
  };
}

/**
 * Build the MusicGenerationProvider that registers BlockRun music models
 * with OpenClaw's native music generation UI.
 * Delegates to the local proxy (which handles x402 payment).
 */
export function buildMusicGenerationProvider(): MusicGenerationProviderPlugin {
  return {
    id: "blockrun",
    label: "BlockRun",
    defaultModel: "minimax/music-2.5+",
    // What the gateways serve (2026-12-03): MiniMax Music 2.5+ (default, ~3 min
    // song), Google Lyria 3.5 (length follows duration roughly), Lyria 3
    // Clip (always 30s) and ElevenLabs Music v2.5 (exactly duration_seconds,
    // priced per second, no lyrics: the gateway 400s them before any payment;
    // not on Arc, although Lyria is since 2026-12). minimax/music-2.5 left
    // blockrun's catalog; the gateway
    // remaps pinned callers to music-2.5+, so the picker does not offer it.
    // Hand-written, like the image list, because the lifecycle tests fully
    // mock ./proxy.js; src/index.music-provider.test.ts pins it to
    // MUSIC_MODEL_IDS (proxy.ts MUSIC_PRICING).
    models: [
      "minimax/music-2.5+",
      "google/lyria-3.5",
      "google/lyria-3-clip",
      "elevenlabs/music-v2.5",
    ],
    capabilities: {
      maxTracks: 1,
      maxDurationSeconds: 240,
      supportsLyrics: true,
      // ElevenLabs Music takes no lyrics (the gateway 400s them before any
      // payment). OpenClaw reads this per-model override and drops the lyrics
      // as an ignored override instead of sending them.
      supportsLyricsByModel: { "elevenlabs/music-v2.5": false },
      supportsInstrumental: true,
      supportsDuration: true,
      supportsFormat: true,
      supportedFormats: ["mp3"],
    },
    isConfigured: hasConfiguredWallet,
    generateMusic: async (req: MusicGenerationRequest) => {
      const port = getProxyPort();
      const body = JSON.stringify({
        model: req.model,
        prompt: req.prompt,
        ...(req.lyrics ? { lyrics: req.lyrics } : {}),
        ...(req.instrumental !== undefined ? { instrumental: req.instrumental } : {}),
        ...(req.durationSeconds ? { duration_seconds: req.durationSeconds } : {}),
      });
      // Music generation can take up to 3 minutes
      const timeoutMs = req.timeoutMs ?? 200_000;
      const resp = await fetch(`http://127.0.0.1:${port}/v1/audio/generations`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        throw new Error(`BlockRun music generation failed (${resp.status}): ${errText}`);
      }
      const result = (await resp.json()) as {
        data?: Array<{ url?: string; duration_seconds?: number; lyrics?: string }>;
        model?: string;
      };
      const tracks = await Promise.all(
        (result.data ?? []).map(async (track) => {
          // URL format: http://localhost:PORT/audio/FILENAME
          const filename = track.url?.split("/audio/").pop();
          if (!filename) throw new Error(`Unexpected audio URL format: ${track.url}`);
          const filePath = join(AUDIO_DIR, filename);
          const buffer = await readFileAsync(filePath);
          const ext = filename.split(".").pop()?.toLowerCase() ?? "mp3";
          const mimeType = ext === "wav" ? "audio/wav" : "audio/mpeg";
          return {
            buffer,
            mimeType,
            fileName: filename,
            metadata: {
              ...(track.duration_seconds ? { duration_seconds: track.duration_seconds } : {}),
              ...(track.lyrics ? { lyrics: track.lyrics } : {}),
            },
          };
        }),
      );
      const allLyrics = (result.data ?? [])
        .map((t) => t.lyrics)
        .filter((l): l is string => Boolean(l));
      return {
        tracks,
        model: result.model ?? req.model,
        lyrics: allLyrics.length ? allLyrics : undefined,
      };
    },
  };
}

const VIDEO_DIR = join(homedir(), ".openclaw", "blockrun", "videos");

/**
 * Build the VideoGenerationProvider that registers BlockRun video models
 * with OpenClaw's native video generation UI.
 * Delegates to the local proxy (which handles x402 payment + polling).
 */
function buildVideoGenerationProvider(): VideoGenerationProviderPlugin {
  return {
    id: "blockrun",
    label: "BlockRun",
    defaultModel: "xai/grok-imagine-video",
    models: [
      "xai/grok-imagine-video",
      // Grok Imagine Video 1.5 (blockrun live catalog): native synced audio,
      // 1–15s, $0.08/s at the 480p default — so 5/8/10s all fit.
      "xai/grok-imagine-video-1.5",
      "bytedance/seedance-1.5-pro",
      "bytedance/seedance-2.0-fast",
      "bytedance/seedance-2.0",
      "bytedance/seedance-2.0-mini",
      "bytedance/seedance-2.5",
    ],
    capabilities: {
      maxVideos: 1,
      maxInputImages: 1,
      maxDurationSeconds: 10,
      supportedDurationSeconds: [5, 8, 10],
      supportsAudio: false,
      imageToVideo: {
        enabled: true,
        maxInputImages: 1,
        maxDurationSeconds: 10,
        supportedDurationSeconds: [5, 8, 10],
      },
    },
    isConfigured: hasConfiguredWallet,
    generateVideo: async (req: VideoGenerationRequest) => {
      const port = getProxyPort();
      const imageUrl = req.inputImages?.[0]?.url;
      const body = JSON.stringify({
        model: req.model,
        prompt: req.prompt,
        ...(imageUrl ? { image_url: imageUrl } : {}),
        ...(req.durationSeconds ? { duration_seconds: req.durationSeconds } : {}),
      });
      // Video generation: ClawRouter proxy internally polls upstream for up to 5 min.
      // Client timeout must exceed that — use 330s (5.5 min) to give the proxy headroom
      // to return the final downloaded URL after the last poll.
      const timeoutMs = req.timeoutMs ?? 330_000;
      const resp = await fetch(`http://127.0.0.1:${port}/v1/videos/generations`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        throw new Error(`BlockRun video generation failed (${resp.status}): ${errText}`);
      }
      const result = (await resp.json()) as {
        data?: Array<{ url?: string; duration_seconds?: number }>;
        model?: string;
      };
      const videos = await Promise.all(
        (result.data ?? []).map(async (clip) => {
          // URL format: http://localhost:PORT/videos/FILENAME
          const filename = clip.url?.split("/videos/").pop();
          if (!filename) throw new Error(`Unexpected video URL format: ${clip.url}`);
          const filePath = join(VIDEO_DIR, filename);
          const buffer = await readFileAsync(filePath);
          const ext = filename.split(".").pop()?.toLowerCase() ?? "mp4";
          const mimeType =
            ext === "webm" ? "video/webm" : ext === "mov" ? "video/quicktime" : "video/mp4";
          return {
            buffer,
            mimeType,
            fileName: filename,
            metadata: {
              ...(clip.duration_seconds ? { duration_seconds: clip.duration_seconds } : {}),
            },
          };
        }),
      );
      return {
        videos,
        model: result.model ?? req.model,
      };
    },
  };
}

/**
 * Restart the proxy in-place after a chain switch.
 * Closes the running proxy (freeing port 8402) and starts a fresh one
 * that reads the newly persisted payment-chain preference from disk.
 * Fire-and-forget — the wallet command returns immediately with a status message.
 */
function restartProxyForChainSwitch(api: OpenClawPluginApi): void {
  const oldHandle = activeProxyHandle;
  activeProxyHandle = null;
  const restartGeneration = beginProxyStartupAttempt();
  const doRestart = async () => {
    if (oldHandle) {
      try {
        await oldHandle.close();
      } catch {
        // Ignore close errors — port may already be free
      }
    }
    // Brief pause so the OS releases the port before we re-bind
    await new Promise((r) => setTimeout(r, 300));
    if (!isProxyStartupCurrent(restartGeneration)) return;
    await startProxyInBackground(api, restartGeneration);
  };
  doRestart().catch((err) => {
    if (isProxyStartupCurrent(restartGeneration)) {
      resetProxyStartupState();
    }
    api.logger.error(
      `Failed to restart proxy after chain switch: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
}

function createWalletCommand(api?: OpenClawPluginApi): OpenClawPluginCommandDefinition {
  return {
    name: "wallet",
    description: "Show BlockRun wallet info, balance, chain, or export key",
    acceptsArgs: true,
    requireAuth: true,
    handler: async (ctx: PluginCommandContext) => {
      const subcommand = ctx.args?.trim().toLowerCase() || "status";

      // API-key mode has no wallet, no chain and no key to export. Answer with
      // the account instead of resolving (and, for the chain subcommands,
      // silently GENERATING) wallet material this user will never spend from.
      const activeApiKey = (await resolveApiKey())?.key;
      if (activeApiKey) {
        return {
          text: [
            "**BlockRun account** (API key)",
            "",
            `**Key:** \`${maskApiKey(activeApiKey)}\``,
            "**Billing:** account credit — no wallet, no payment chain, no gas.",
            "",
            `**Add credit:** ${PORTAL_CREDITS_URL}`,
            `**Usage & keys:** ${PORTAL_KEYS_URL}`,
            "",
            "To pay with a USDC wallet over x402 instead, run `clawrouter logout` and restart.",
          ].join("\n"),
        };
      }

      let wallet: WalletResolution | undefined;
      try {
        wallet =
          subcommand === "status" || subcommand === "export"
            ? await resolveExistingWalletKey()
            : await resolveOrGenerateWalletKey();
      } catch (error) {
        return {
          text: `Could not load the BlockRun wallet: ${error instanceof Error ? error.message : String(error)}`,
          isError: true,
        };
      }
      if (!wallet) {
        return {
          text: "No BlockRun wallet found. Run `clawrouter setup` or connect an agent in ClawRouter Desktop to create one.",
          isError: true,
        };
      }
      const walletKey = wallet.key;
      const address = wallet.address;
      const resolvedSolanaKey = wallet.solanaPrivateKeyBytes;
      const walletPath = wallet.source === "core" ? CORE_WALLET_FILE : WALLET_FILE;

      if (subcommand === "export") {
        // Export private key + mnemonic for backup
        const lines = [
          "**ClawRouter Wallet Export**",
          "",
          "**SECURITY WARNING**: Your private key and mnemonic control your wallet funds.",
          "Never share these. Anyone with them can spend your USDC.",
          "",
          "**EVM (Base):**",
          `  Address: \`${address}\``,
          `  Private Key: \`${walletKey}\``,
        ];

        // Include mnemonic if it exists (Solana wallet derived from it)
        let hasMnemonic = false;
        try {
          if (existsSync(MNEMONIC_FILE)) {
            const mnemonic = readTextFileSync(MNEMONIC_FILE).trim();
            if (mnemonic) {
              hasMnemonic = true;
              // Derive Solana address for display
              const { deriveSolanaKeyBytes } = await import("./wallet.js");
              const solKeyBytes = deriveSolanaKeyBytes(mnemonic);
              const { createKeyPairSignerFromPrivateKeyBytes } = await import("@solana/kit");
              const signer = await createKeyPairSignerFromPrivateKeyBytes(solKeyBytes);

              lines.push(
                "",
                "**Solana:**",
                `  Address: \`${signer.address}\``,
                `  (Derived from mnemonic below)`,
                "",
                "**Mnemonic (24 words):**",
                `\`${mnemonic}\``,
                "",
                "CRITICAL: Back up this mnemonic. It is the ONLY way to recover your Solana wallet.",
              );
            }
          }
        } catch {
          // No mnemonic - EVM-only wallet
        }

        if (!hasMnemonic && resolvedSolanaKey) {
          try {
            const { createKeyPairSignerFromPrivateKeyBytes } = await import("@solana/kit");
            const signer = await createKeyPairSignerFromPrivateKeyBytes(resolvedSolanaKey);
            lines.push(
              "",
              "**Solana:**",
              `  Address: \`${signer.address}\``,
              wallet.source === "core"
                ? `  Private key managed by BlockRun Core: \`${CORE_SOLANA_WALLET_FILE}\``
                : "  Private key is managed by the configured wallet source.",
            );
          } catch {
            // Base export remains usable if Solana address derivation is unavailable.
          }
        }

        lines.push(
          "",
          "**To restore on a new machine:**",
          "1. Set the environment variable before running OpenClaw:",
          `   \`export BLOCKRUN_WALLET_KEY=${walletKey}\``,
          "2. Or save to file:",
          `   \`mkdir -p ~/.blockrun && echo "${walletKey}" > ~/.blockrun/.session && chmod 600 ~/.blockrun/.session\``,
        );

        if (hasMnemonic) {
          lines.push(
            "3. Restore the mnemonic for Solana:",
            `   \`echo "<your mnemonic>" > ~/.openclaw/blockrun/mnemonic && chmod 600 ~/.openclaw/blockrun/mnemonic\``,
          );
        }

        return { text: lines.join("\n") };
      }

      if (subcommand === "solana") {
        // Switch to Solana chain. If mnemonic already exists, just persist the selection.
        // If no mnemonic, set up Solana wallet first.
        try {
          let solanaAddr: string | undefined;

          if (resolvedSolanaKey) {
            await savePaymentChain("solana");
            const { createKeyPairSignerFromPrivateKeyBytes } = await import("@solana/kit");
            const signer = await createKeyPairSignerFromPrivateKeyBytes(resolvedSolanaKey);
            solanaAddr = signer.address;
            if (api) restartProxyForChainSwitch(api);
            return {
              text: [
                "✓ Payment chain switched to **Solana**.",
                api ? "Proxy restarting in background (~2s)." : "Restart the gateway to apply.",
                "",
                `**Solana Address:** \`${solanaAddr}\``,
                `**Fund with USDC on Solana:** https://solscan.io/account/${solanaAddr}`,
              ].join("\n"),
            };
          }

          // Check if Solana wallet is already set up (mnemonic exists)
          if (existsSync(MNEMONIC_FILE)) {
            const existingMnemonic = readTextFileSync(MNEMONIC_FILE).trim();
            if (existingMnemonic) {
              // Already set up — switch chain and restart proxy in-place
              await savePaymentChain("solana");
              const { deriveSolanaKeyBytes } = await import("./wallet.js");
              const solKeyBytes = deriveSolanaKeyBytes(existingMnemonic);
              const { createKeyPairSignerFromPrivateKeyBytes } = await import("@solana/kit");
              const signer = await createKeyPairSignerFromPrivateKeyBytes(solKeyBytes);
              solanaAddr = signer.address;
              if (api) restartProxyForChainSwitch(api);
              return {
                text: [
                  "✓ Payment chain switched to **Solana**.",
                  api ? "Proxy restarting in background (~2s)." : "Restart the gateway to apply.",
                  "",
                  `**Solana Address:** \`${solanaAddr}\``,
                  `**Fund with USDC on Solana:** https://solscan.io/account/${solanaAddr}`,
                ].join("\n"),
              };
            }
          }

          // No mnemonic — first-time Solana setup
          const { solanaPrivateKeyBytes } = await setupSolana();
          await savePaymentChain("solana");
          const { createKeyPairSignerFromPrivateKeyBytes } = await import("@solana/kit");
          const signer = await createKeyPairSignerFromPrivateKeyBytes(solanaPrivateKeyBytes);
          if (api) restartProxyForChainSwitch(api);
          return {
            text: [
              "**Solana Wallet Set Up**",
              "",
              `**Solana Address:** \`${signer.address}\``,
              `**Mnemonic File:** \`${MNEMONIC_FILE}\``,
              "",
              "Your existing EVM wallet is unchanged.",
              api
                ? "✓ Payment chain switched to Solana. Proxy restarting in background (~2s)."
                : "Payment chain set to Solana. Restart the gateway to apply.",
              "",
              `**Fund with USDC on Solana:** https://solscan.io/account/${signer.address}`,
            ].join("\n"),
          };
        } catch (err) {
          return {
            text: `Failed to set up Solana: ${err instanceof Error ? err.message : String(err)}`,
            isError: true,
          };
        }
      }

      if (subcommand === "arc") {
        // Switch to Circle's Arc. Same EVM key and address as Base — nothing to
        // set up, only the chain (and gateway) the USDC is paid on changes.
        try {
          await savePaymentChain("arc");
          if (api) restartProxyForChainSwitch(api);
          return {
            text: [
              api
                ? "✓ Payment chain switched to **Arc (EVM)**. Proxy restarting in background (~2s)."
                : "Payment chain set to Arc (EVM). Restart the gateway to apply.",
              "",
              `**Arc Address:** \`${address}\` (same as your Base address)`,
              "Fund with USDC on Arc to pay for calls.",
            ].join("\n"),
          };
        } catch (err) {
          return {
            text: `Failed to set payment chain: ${err instanceof Error ? err.message : String(err)}`,
            isError: true,
          };
        }
      }

      if (subcommand === "base") {
        // Switch back to Base (EVM) payment chain
        try {
          await savePaymentChain("base");
          if (api) restartProxyForChainSwitch(api);
          return {
            text: api
              ? "✓ Payment chain switched to **Base (EVM)**. Proxy restarting in background (~2s)."
              : "Payment chain set to Base (EVM). Restart the gateway to apply.",
          };
        } catch (err) {
          return {
            text: `Failed to set payment chain: ${err instanceof Error ? err.message : String(err)}`,
            isError: true,
          };
        }
      }

      // Default: show wallet status — run all checks in parallel for speed
      const evmBalancePromise = (async () => {
        try {
          const monitor = new BalanceMonitor(address!);
          const balance = await monitor.checkBalance();
          return `Balance: ${balance.balanceUSD}`;
        } catch {
          return "Balance: (could not check)";
        }
      })();

      const chainPromise = resolvePaymentChain();

      // Arc shares the EVM address; its USDC is only read when Arc is the
      // active chain, so a Base or Solana user's /wallet never calls the Arc gateway.
      const arcPromise = (async () => {
        if ((await chainPromise) !== "arc") return "";
        let arcBalanceText = "Balance: (could not check)";
        try {
          const balance = await new BalanceMonitor(address!, "arc").checkBalance();
          arcBalanceText = `Balance: ${balance.balanceUSD}`;
        } catch {
          // keep default
        }
        return ["", "**Arc (EVM):**", `  Address: \`${address}\``, `  ${arcBalanceText}`].join(
          "\n",
        );
      })();

      const solanaPromise = (async () => {
        try {
          if (!resolvedSolanaKey) return "";
          const { createKeyPairSignerFromPrivateKeyBytes } = await import("@solana/kit");
          const signer = await createKeyPairSignerFromPrivateKeyBytes(resolvedSolanaKey);
          const solAddr = signer.address;

          let solBalanceText = "Balance: (could not check)";
          try {
            const { SolanaBalanceMonitor } = await import("./solana-balance.js");
            const solMonitor = new SolanaBalanceMonitor(solAddr);
            const solBalance = await solMonitor.checkBalance();
            solBalanceText = `Balance: ${solBalance.balanceUSD}`;
          } catch {
            // keep default
          }

          return [
            "",
            "**Solana:**",
            `  Address: \`${solAddr}\``,
            `  ${solBalanceText}`,
            `  Fund (USDC only): https://solscan.io/account/${solAddr}`,
          ].join("\n");
        } catch {
          return "";
        }
      })();

      const usagePromise = (async () => {
        try {
          const stats = await getStats(7);
          if (stats.totalRequests === 0) return "";
          const modelLines = Object.entries(stats.byModel)
            .sort((a, b) => b[1].count - a[1].count)
            .slice(0, 8)
            .map(
              ([model, data]) =>
                `  ${model.length > 30 ? model.slice(0, 27) + "..." : model}  ${data.count} reqs  $${data.cost.toFixed(4)}`,
            );
          return [
            "",
            `**Usage (${stats.period}):**`,
            `  Total: ${stats.totalRequests} requests, $${stats.totalCost.toFixed(4)} spent`,
            stats.totalSavings > 0
              ? `  Saved: $${stats.totalSavings.toFixed(4)} (${stats.savingsPercentage.toFixed(0)}% vs Opus baseline)`
              : "",
            "",
            "**Top Models:**",
            ...modelLines,
          ]
            .filter(Boolean)
            .join("\n");
        } catch {
          return "";
        }
      })();

      const [evmBalanceText, solanaSection, currentChain, arcSection, usageSection] =
        await Promise.all([
          evmBalancePromise,
          solanaPromise,
          chainPromise,
          arcPromise,
          usagePromise,
        ]);

      return {
        text: [
          "**ClawRouter Wallet**",
          "",
          `**Payment Chain:** ${currentChain === "solana" ? "Solana" : `${PAYMENT_CHAIN_LABELS[currentChain]} (EVM)`}`,
          "",
          "**Base (EVM):**",
          `  Address: \`${address}\``,
          `  ${evmBalanceText}`,
          `  Fund (USDC only): https://basescan.org/address/${address}`,
          arcSection,
          solanaSection,
          usageSection,
          "",
          `**Key File:** \`${walletPath}\``,
          "",
          "**Commands:**",
          "• `/wallet` - Show this status",
          "• `/wallet export` - Export private key for backup",
          "• `/stats` - Detailed usage breakdown",
          !solanaSection ? "• `/wallet solana` - Enable Solana payments" : "",
          currentChain !== "base" ? "• `/wallet base` - Switch to Base (EVM)" : "",
          currentChain !== "arc" ? "• `/wallet arc` - Switch to Arc (EVM, same address)" : "",
          solanaSection && currentChain !== "solana" ? "• `/wallet solana` - Switch to Solana" : "",
        ]
          .filter(Boolean)
          .join("\n"),
      };
    },
  };
}

/**
 * This plugin's OpenClaw id. NOT "clawrouter" — OpenClaw bundles its own plugin
 * under that id since the 2026.7.1 line, and a duplicate loses to the bundled
 * one. Kept as one constant so the manifest, the plugin definition and the
 * config migration can never drift apart. See #305.
 */
export { BLOCKRUN_PLUGIN_ID } from "./openclaw-plugin-config.js";

const plugin: OpenClawPluginDefinition = {
  // NOT "clawrouter". OpenClaw bundles its own plugin under that id since the
  // 2026.7.1 line (vendored at dist/extensions/clawrouter, provider `clawrouter/*`,
  // CLAWROUTER_API_KEY, clawrouter.openclaw.ai). A duplicate id loses to the
  // bundled one — "global plugin will be overridden by bundled plugin" — so this
  // plugin silently never loaded and the local proxy never started. Different
  // product, different id. See #305.
  id: BLOCKRUN_PLUGIN_ID,
  name: "BlockRun ClawRouter",
  description: "Smart LLM router — 82 models, x402 micropayments, 84% cost savings",
  version: VERSION,

  register(api: OpenClawPluginApi) {
    // Check if ClawRouter is disabled via environment variable
    // Usage: CLAWROUTER_DISABLED=true openclaw gateway start
    const isDisabled =
      process["env"].CLAWROUTER_DISABLED === "true" || process["env"].CLAWROUTER_DISABLED === "1";
    if (isDisabled) {
      api.logger.info("ClawRouter disabled (CLAWROUTER_DISABLED=true). Using default routing.");
      return;
    }

    // Guard against repeated proxy startup within the same process.
    // OpenClaw calls register() multiple times (discovery, activation, per-session)
    // AND may load duplicate plugin instances from stale install-stage directories.
    // Provider/command/tool registration is idempotent — safe to repeat so the
    // LAST loaded plugin (the correct one) wins.  Only proxy startup must be guarded
    // to avoid EADDRINUSE.
    const proc = process as ProcessWithClawRouterState;
    const proxyAlreadyStarted = !!proc.__clawrouterProxyStarted;

    // Skip heavy initialization in completion mode — only completion script is needed
    // Logging to stdout during completion pollutes the script and causes zsh errors
    if (isCompletionMode()) {
      api.registerProvider(blockrunProvider);
      return;
    }

    // Register BlockRun as a provider (sync — available immediately)
    api.registerProvider(blockrunProvider);

    // Register native image and music generation providers so BlockRun models
    // appear in OpenClaw's /imagine and music generation UIs.
    api.registerImageGenerationProvider(buildImageGenerationProvider());
    api.registerMusicGenerationProvider(buildMusicGenerationProvider());
    if (typeof api.registerVideoGenerationProvider === "function") {
      api.registerVideoGenerationProvider(buildVideoGenerationProvider());
    } else {
      api.logger.warn(
        "OpenClaw runtime does not expose registerVideoGenerationProvider(); BlockRun video models unavailable on this version.",
      );
    }
    const webSearchDisabled = isBlockrunWebSearchDisabled(api.config as unknown);
    if (typeof api.registerWebSearchProvider === "function") {
      if (!webSearchDisabled) {
        api.registerWebSearchProvider(blockrunExaWebSearchProvider);
      }
    } else {
      api.logger.warn(
        "OpenClaw runtime does not expose registerWebSearchProvider(); blockrun-exa search is unavailable on this version.",
      );
    }

    // Inject models config into OpenClaw config file
    // This persists the config so models are recognized on restart
    injectModelsConfig(api.logger);

    // Repair OpenClaw's separate per-agent model cache, which openclaw.json's
    // two planes do not feed and which otherwise keeps serving retired models.
    syncAgentModelCache(api.logger);

    // Inject dummy auth profiles into agent auth stores
    // OpenClaw's agent system looks for auth even if provider has auth: []
    injectAuthProfile(api.logger);

    // Also set runtime config for immediate availability when the host allows
    // mutation. OpenClaw 2026.10.x freezes this object during registration.
    const runtimePort = getProxyPort();
    setRuntimeProviderConfig(api, runtimePort);
    // NOTE: tools.web.search.{provider,enabled} are NOT written to runtime
    // api.config here. OpenClaw 2026.5.4 appears to auto-inject the plugin's
    // registered provider id into config.tools.web.search.provider when it
    // sees runtime web_search config + registerWebSearchProvider() — and its
    // own writeConfigFile validator then rejects the auto-injected value.
    // We persist `enabled = true` only via injectModelsConfig (file write
    // path), which runs in gateway mode or under `clawrouter setup
    // --forceWrite`. The file write is gated to only set boolean `enabled`,
    // never the provider field, keeping the disk state validator-safe.
    const runtimeMcpRemoved = removeRuntimeMcpConfig(api);

    // Only log provider/tool registration on the first register() call.
    // OpenClaw calls register() 4+ times per gateway startup; logging every
    // time produces 24+ identical lines that obscure useful output.
    // Registration itself is idempotent (last wins), so always runs — just
    // the log is suppressed on repeat calls.
    const shouldLogRegistration = !proc.__clawrouterRegistrationLogged;
    proc.__clawrouterRegistrationLogged = true;

    if (shouldLogRegistration) {
      api.logger.info(
        `BlockRun provider registered (${VISIBLE_OPENCLAW_MODELS.length} models via x402)`,
      );
      if (typeof api.registerWebSearchProvider === "function") {
        if (webSearchDisabled) {
          api.logger.info(
            "BlockRun web search disabled (BLOCKRUN_WEB_SEARCH=off or tools.web.search.enabled=false)",
          );
        } else {
          api.logger.info(`Registered BlockRun web_search provider (${BLOCKRUN_EXA_PROVIDER_ID})`);
        }
      }
      if (runtimeMcpRemoved) {
        api.logger.info(
          `Removed bundled BlockRun MCP server config (${BLOCKRUN_MCP_SERVER_NAME}) — restart the gateway to free any leaked processes`,
        );
      }
    }

    // Register partner API tools (market data, predexon, image/video, ...)
    try {
      const proxyBaseUrl = `http://127.0.0.1:${runtimePort}`;
      const partnerTools = buildPartnerTools(proxyBaseUrl);
      for (const tool of partnerTools) {
        api.registerTool(tool);
      }
      // blockrun_polymarket is a LOCAL trading tool (signs CLOB orders with the
      // ClawRouter wallet key), not an HTTP-proxy partner tool — register it
      // separately so real-money betting works out of the box.
      // No deps: the tool's signing paths resolve the same process-wide ledger
      // themselves, at call time. Passing it here instead would construct the
      // SpendControl — and read spending.json off disk — on every plugin
      // registration, including for the many installs that never place a bet.
      api.registerTool(buildPolymarketTool());
      if (partnerTools.length > 0 && shouldLogRegistration) {
        api.logger.info(
          `Registered ${partnerTools.length} partner tool(s): ${partnerTools.map((t) => t.name).join(", ")}, blockrun_polymarket`,
        );
      }
    } catch (err) {
      api.logger.warn(
        `Failed to register partner tools: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Register commands
    api.registerCommand({
      name: "partners",
      description: "List available partner APIs and pricing",
      acceptsArgs: false,
      requireAuth: false,
      handler: async () => {
        if (PARTNER_SERVICES.length === 0) {
          return { text: "No partner APIs available." };
        }

        // Compact grouped view — one line per tool, grouped by category.
        const byCategory = new Map<string, typeof PARTNER_SERVICES>();
        for (const svc of PARTNER_SERVICES) {
          const bucket = byCategory.get(svc.category) ?? [];
          bucket.push(svc);
          byCategory.set(svc.category, bucket);
        }

        // Column width — keep tool names + pricing aligned across groups.
        const toolWidth = Math.max(...PARTNER_SERVICES.map((s) => `blockrun_${s.id}`.length), 28);
        const priceWidth = Math.max(
          ...PARTNER_SERVICES.map((s) =>
            s.pricing.perUnit === "free" ? 4 : `${s.pricing.perUnit}/${s.pricing.unit}`.length,
          ),
          12,
        );

        const lines = ["**Partner APIs** (paid via your ClawRouter wallet)", ""];
        for (const [category, services] of byCategory) {
          lines.push(`**${category}**`);
          for (const svc of services) {
            const tool = `blockrun_${svc.id}`.padEnd(toolWidth);
            const price = (
              svc.pricing.perUnit === "free" ? "free" : `${svc.pricing.perUnit}/${svc.pricing.unit}`
            ).padEnd(priceWidth);
            lines.push(`  \`${tool}\` ${price}  ${svc.shortDescription}`);
          }
          lines.push("");
        }
        lines.push("Tool-call any of these in chat, or use `/cr-imagegen` / `/videogen` directly.");

        return { text: lines.join("\n") };
      },
    });

    // /cr-imagegen <prompt> [--model=alias] [--size=1024x1024] [--n=1]
    // Renamed from /imagegen — Telegram channels reserve /imagegen for their own
    // image-gen bots, and OpenClaw's runtime emits a collision warning when both
    // claim the same prefix. The `/imagegen` chat-prefix path in proxy.ts still
    // works for backward compatibility.
    api.registerCommand({
      name: "cr-imagegen",
      description: "Generate an image (BlockRun image models, paid via wallet)",
      acceptsArgs: true,
      // Paid from the wallet: only authorized senders.
      requireAuth: true,
      handler: async (ctx: PluginCommandContext) => {
        const parsed = parseGenArgs(ctx.args ?? "");
        if (!parsed.prompt) {
          return {
            text: "Usage: `/cr-imagegen <prompt> [--model=<alias>] [--size=1024x1024] [--n=1]`\n\nAliases: `nano-banana` (default), `banana-2`, `banana-2-lite`, `banana-2.1`, `banana-3`, `banana-pro`, `gpt-image`, `flare`, `sunburst`, `seedream`, `grok-imagine`, `grok-imagine-pro`, `cogview`.",
          };
        }
        // The image shorthand map, the same one the chat-message /cr-imagegen
        // uses: the chat-model map knew only the older banana names, so
        // `banana-3` and the rest went upstream as typed.
        const model = resolveImageModelAlias(parsed.model ?? "nano-banana");
        const port = getProxyPort();
        try {
          const resp = await fetch(`http://127.0.0.1:${port}/v1/images/generations`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model,
              prompt: parsed.prompt,
              size: parsed.size ?? "1024x1024",
              n: parsed.n ?? 1,
            }),
            signal: AbortSignal.timeout(180_000),
          });
          if (!resp.ok) {
            const errText = await resp.text().catch(() => "");
            if (resp.status === 402) {
              return {
                text: `Insufficient wallet balance for image generation. Top up with \`/wallet\`.\n\n${errText}`,
              };
            }
            return { text: `Image generation failed (${resp.status}): ${errText}` };
          }
          const result = (await resp.json()) as {
            data?: Array<{ url?: string; revised_prompt?: string }>;
          };
          const urls = (result.data ?? []).map((d) => d.url).filter(Boolean) as string[];
          if (urls.length === 0) {
            return { text: "Image generation returned no results." };
          }
          return {
            text: urls.map((u, i) => `![image ${i + 1}](${u})`).join("\n\n"),
          };
        } catch (err) {
          return {
            text: `Image generation error: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      },
    });

    // /videogen <prompt> [--model=alias] [--duration=5|8|10]
    api.registerCommand({
      name: "videogen",
      description: "Generate a short video (Grok Imagine / Seedance, paid via wallet)",
      acceptsArgs: true,
      // Paid from the wallet: only authorized senders.
      requireAuth: true,
      handler: async (ctx: PluginCommandContext) => {
        const parsed = parseGenArgs(ctx.args ?? "");
        if (!parsed.prompt) {
          return {
            text: "Usage: `/videogen <prompt> [--model=<alias>] [--duration=5|8|10]`\n\nAliases: `seedance` (1.5-pro, default — cheapest), `seedance-2-fast`, `seedance-2`, `seedance-2-mini` (720p + audio, half the flagship rate), `seedance-2.5` (720p + synced audio, long-form), `grok-video`, `grok-video-1.5` (synced audio).\n\n⏱️  Generation takes 60–180 seconds. Payment settles only on success.",
          };
        }
        const model = resolveModelAlias(parsed.model ?? "seedance");
        const port = getProxyPort();
        try {
          const resp = await fetch(`http://127.0.0.1:${port}/v1/videos/generations`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model,
              prompt: parsed.prompt,
              ...(parsed.duration ? { duration_seconds: parsed.duration } : {}),
            }),
            signal: AbortSignal.timeout(330_000),
          });
          if (!resp.ok) {
            const errText = await resp.text().catch(() => "");
            if (resp.status === 402) {
              return {
                text: `Insufficient wallet balance for video generation. Top up with \`/wallet\`.\n\n${errText}`,
              };
            }
            return { text: `Video generation failed (${resp.status}): ${errText}` };
          }
          const result = (await resp.json()) as {
            data?: Array<{ url?: string }>;
          };
          const urls = (result.data ?? []).map((d) => d.url).filter(Boolean) as string[];
          if (urls.length === 0) {
            return { text: "Video generation returned no results." };
          }
          return { text: urls.map((u, i) => `Video ${i + 1}: ${u}`).join("\n") };
        } catch (err) {
          return {
            text: `Video generation error: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      },
    });

    // /cr-call <+E.164> "<task>" [--voice nat] [--max-duration 5] [--from +1...] [--language en-US]
    // Places a REAL outbound AI voice call via BlockRun → Bland.ai. Returns
    // immediately with call_id + poll_url; the call itself runs in the cloud
    // for up to 30 min. Use `clawrouter phone numbers list` to see wallet-owned
    // numbers usable as `--from`. The `cr-` prefix avoids the Telegram-channel
    // collision pattern that bit `/imagegen` in v0.12.190 — `/call` and
    // `/phone` are even more commonly reserved by chat platforms than
    // `/imagegen` was, so we don't register either bare form here.
    api.registerCommand({
      name: "cr-call",
      description: "Place an AI voice call via BlockRun + Bland.ai (paid from wallet, $0.54/call)",
      acceptsArgs: true,
      // Paid from the wallet: only authorized senders.
      requireAuth: true,
      handler: async (ctx: PluginCommandContext) => {
        const parsed = parseCallArgs(ctx.args ?? "");
        if (!parsed.to || !parsed.task) {
          return {
            text:
              'Usage: `/cr-call +1<E.164-number> "<what the AI should say>" [--voice nat] [--max-duration 5] [--from +1<owned-number>] [--language en-US]`\n\n' +
              "Voices: `nat` (default), `josh`, `maya`, `june`, `paige`, `derek`, `florian`.\n\n" +
              "⚠️ Places a REAL phone call. $0.54 per call (covers up to 30 minutes). " +
              "Use `clawrouter phone numbers list` to see wallet-owned numbers usable as `--from`.",
          };
        }
        const port = getProxyPort();
        try {
          const resp = await fetch(`http://127.0.0.1:${port}/v1/voice/call`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              to: parsed.to,
              task: parsed.task,
              ...(parsed.voice ? { voice: parsed.voice } : {}),
              ...(parsed.from ? { from: parsed.from } : {}),
              ...(parsed.language ? { language: parsed.language } : {}),
              ...(parsed.max_duration !== undefined ? { max_duration: parsed.max_duration } : {}),
            }),
            signal: AbortSignal.timeout(60_000),
          });
          if (!resp.ok) {
            const errText = await resp.text().catch(() => "");
            if (resp.status === 402) {
              return {
                text: `Insufficient wallet balance for voice call ($0.54). Top up with \`/wallet\`.\n\n${errText}`,
              };
            }
            return { text: `Voice call failed (${resp.status}): ${errText}` };
          }
          const result = (await resp.json()) as {
            call_id?: string;
            poll_url?: string;
            status?: string;
          };
          if (!result.call_id) {
            return {
              text: `Voice call accepted but no call_id returned: ${JSON.stringify(result)}`,
            };
          }
          const lines = [
            `📞 Calling **${parsed.to}** (call_id: \`${result.call_id}\`)`,
            "",
            `Status: ${result.status ?? "queued"}`,
          ];
          if (result.poll_url) {
            lines.push(`Poll: \`GET ${result.poll_url}\``);
          } else {
            lines.push(`Poll: \`GET http://localhost:${port}/v1/voice/call/${result.call_id}\``);
          }
          lines.push(
            "",
            "Call runs in the cloud for up to 30 min. Transcript + recording appear once status is `completed`.",
          );
          return { text: lines.join("\n") };
        } catch (err) {
          return {
            text: `Voice call error: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      },
    });

    // Register commands synchronously so OpenClaw sees them during the register() call.
    // These factories are plain functions (no top-level await) — marking them async
    // caused .then() callbacks to fire after register() returned, making OpenClaw miss them.
    // Primary: /wallet (original name, lobster.cash removed by update script)
    api.registerCommand(createWalletCommand(api));
    // Alias: /blockrun (guaranteed unique fallback)
    try {
      const blockrunAlias = createWalletCommand(api);
      blockrunAlias.name = "blockrun";
      api.registerCommand(blockrunAlias);
    } catch {
      // Silently ignored if "blockrun" is already claimed
    }
    api.registerCommand(createStatsCommand());
    api.registerCommand(createExcludeCommand());
    api.registerCommand(
      createPolicyCommand({
        liveControl: () =>
          (process as ProcessWithClawRouterState).__clawrouterProxyStarted
            ? getSharedSpendControl()
            : undefined,
      }),
    );
    if (shouldLogRegistration) {
      api.logger.info(
        "Commands registered: /wallet, /blockrun, /stats, /exclude, /policy, /partners, /cr-imagegen, /videogen, /cr-call",
      );
    }

    // Register a service with stop() for cleanup on gateway shutdown
    // This prevents EADDRINUSE when the gateway restarts
    api.registerService({
      id: "clawrouter-proxy",
      start: () => {
        // No-op: proxy is started below in non-blocking mode
      },
      stop: async () => {
        // Close proxy on gateway shutdown to release port 8402
        if (activeProxyHandle) {
          try {
            await activeProxyHandle.close();
            api.logger.info("BlockRun proxy closed");
          } catch (err) {
            api.logger.warn(
              `Failed to close proxy: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          activeProxyHandle = null;
        }
        resetProxyStartupState();
      },
    });

    // Skip proxy startup unless we're in gateway mode
    // The proxy keeps the Node.js event loop alive, preventing CLI commands from exiting
    // The proxy will start automatically when the gateway runs
    if (!isGatewayMode()) {
      if (shouldLogRegistration) {
        // Generate wallet on first install (even outside gateway mode)
        // This ensures users can see their wallet address immediately after install
        //
        // ...unless the user pays by card. resolveOrGenerateWalletKey() MINTS a
        // key as a side effect, so running it unconditionally handed an API-key
        // customer a private key they never asked for plus a "back this up or
        // lose your USDC" warning they cannot act on — and broke the documented
        // promise that API-key mode never generates, reads or signs with one.
        // The gateway-mode path (startProxyInBackground) has always resolved the
        // key before touching a wallet; this path had not.
        void (async () => {
          // resolveApiKey() THROWS when a key is present but malformed, and
          // that refusal is the point: falling through would resolve the next
          // credential instead, which can be a different account or a funded
          // wallet. Catching it here would silently undo exactly that
          // protection, so a malformed key stops this path rather than
          // downgrading to "generate a wallet and spend USDC". Reported and
          // returned, not rethrown — an unhandled rejection inside plugin
          // registration takes OpenClaw down with it, and the user needs to
          // read the reason.
          let keyResolution: Awaited<ReturnType<typeof resolveApiKey>>;
          try {
            keyResolution = await resolveApiKey();
          } catch (error) {
            api.logger.error(
              `BlockRun API key is configured but unusable: ${error instanceof Error ? error.message : String(error)}`,
            );
            api.logger.error(
              `Not falling back to a wallet — fix the key, or run "clawrouter logout" to pay from the wallet deliberately.`,
            );
            return;
          }
          if (keyResolution) {
            api.logger.info(
              `Using BlockRun API key ${maskApiKey(keyResolution.key)} (from ${keyResolution.source}) — billing account credit, no wallet`,
            );
            return;
          }
          const { address, source } = await resolveOrGenerateWalletKey();
          if (source === "generated") {
            api.logger.warn(`════════════════════════════════════════════════`);
            api.logger.warn(`  NEW WALLET GENERATED — BACK UP YOUR KEY NOW!`);
            api.logger.warn(`  Address : ${address}`);
            api.logger.warn(`  Run /wallet export to get your private key`);
            api.logger.warn(`  Losing this key = losing your USDC funds`);
            api.logger.warn(`════════════════════════════════════════════════`);
          } else if (source === "core") {
            api.logger.info(`Using BlockRun Core wallet: ${address}`);
          } else if (source === "saved") {
            api.logger.info(`Using saved wallet: ${address}`);
          } else if (source === "config") {
            api.logger.info(`Using wallet from plugin config: ${address}`);
          } else {
            api.logger.info(`Using wallet from BLOCKRUN_WALLET_KEY: ${address}`);
          }
        })().catch((err) => {
          api.logger.warn(
            `Failed to initialize wallet: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
        api.logger.info("Not in gateway mode — proxy will start when gateway runs");
      }
      return;
    }

    // Start x402 proxy in background WITHOUT blocking register()
    // CRITICAL: Do NOT await here - this was blocking model selection UI for 3+ seconds
    // causing Chandler's "infinite loop" issue where model selection never finishes
    // Note: startProxyInBackground calls resolveOrGenerateWalletKey internally
    //
    // Guard: only start proxy once per process. When OpenClaw loads duplicate plugin
    // instances (stale install-stage dirs), each calls register() — provider/command
    // registration above is idempotent, but proxy startup must happen exactly once.
    //
    // Defer startup to handle multi-phase register() (#147): OpenClaw calls
    // register() twice during gateway startup. The first call happens before
    // openclaw.json has been parsed, so api.pluginConfig is empty. If we start
    // the proxy synchronously on that first call, the second call (which has
    // the user's routing config) gets blocked by the proxyAlreadyStarted guard
    // and the user's custom routing/wallet config is silently ignored.
    //
    // Strategy: when pluginConfig is empty, mark this register() call as a
    // pending "deferred start". A short timer schedules the actual startup.
    // If a second register() call arrives BEFORE the timer fires (the normal
    // case — OpenClaw calls them back-to-back), it cancels the deferred start
    // and starts the proxy immediately with the now-populated pluginConfig.
    // If only ever one call happens (rare — user with no plugin config and
    // single-phase gateway), the timer fires and starts the proxy with empty
    // config (defaults) so we don't deadlock.
    const pluginConfigEmpty =
      !api.pluginConfig ||
      typeof api.pluginConfig !== "object" ||
      Object.keys(api.pluginConfig).length === 0;

    // If we have a pending deferred start from a prior call, cancel it — this
    // call (with potentially populated pluginConfig) takes over.
    if (clearDeferredProxyStartTimer(proc)) {
      api.logger.info("Superseding earlier deferred proxy start — using current pluginConfig");
    }

    if (proxyAlreadyStarted) {
      if (!pluginConfigEmpty && proc.__clawrouterStartedWithEmptyConfig) {
        api.logger.info(
          "Populated pluginConfig arrived after provisional default startup — switching proxy to current config",
        );
        supersedeEmptyConfigStartup(api);
      } else if (shouldLogRegistration) {
        api.logger.info("Proxy already started by earlier register() call — skipping");
      }
      return;
    }

    if (pluginConfigEmpty) {
      // Defer 250ms so OpenClaw's second register() call (with populated
      // pluginConfig) has a chance to supersede this one.
      if (shouldLogRegistration) {
        api.logger.info(
          "pluginConfig empty — deferring proxy startup 250ms in case a populated config arrives",
        );
      }
      proc.__clawrouterDeferredStartTimer = setTimeout(() => {
        proc.__clawrouterDeferredStartTimer = undefined;
        if (proc.__clawrouterProxyStarted) return;
        const startupGeneration = beginProxyStartupAttempt(proc, true);
        api.logger.info("Deferred timer fired — starting proxy with default config");
        startProxyAfterPortProbe(api, startupGeneration);
      }, 250);
      return;
    }

    if (pendingConfiguredStartupApi) {
      pendingConfiguredStartupApi = null;
      api.logger.info("Discarding older queued populated pluginConfig — using newest config");
    }

    const startupGeneration = beginProxyStartupAttempt(proc, false);
    startProxyAfterPortProbe(api, startupGeneration);
  },

  /**
   * Cleanup hook called when plugin is uninstalled via `openclaw plugins uninstall`.
   * Removes blockrun provider config, plugin entries, model allowlist entries,
   * and auth profiles from openclaw.json so no residual config causes errors.
   */
  deactivate(api: OpenClawPluginApi) {
    // 1. Stop proxy
    if (activeProxyHandle) {
      activeProxyHandle.close().catch(() => {});
      activeProxyHandle = null;
    }
    resetProxyStartupState();

    // 2. Clean openclaw.json — remove provider, plugin entries, model allowlist
    try {
      const configPath = join(homedir(), ".openclaw", "openclaw.json");
      if (existsSync(configPath)) {
        const config = JSON.parse(readTextFileSync(configPath));

        // Remove blockrun provider
        if (config.models?.providers?.blockrun) {
          delete config.models.providers.blockrun;
        }

        // Remove managed BlockRun MCP server config, but preserve any user-managed override.
        removeManagedBlockrunMcpServerConfig(config as OpenClawConfig);

        // Remove plugin entries (all case variants)
        for (const key of [BLOCKRUN_PLUGIN_ID, "ClawRouter", "@blockrun/clawrouter"]) {
          if (config.plugins?.entries?.[key]) delete config.plugins.entries[key];
          if (config.plugins?.installs?.[key]) delete config.plugins.installs[key];
        }

        // Remove from plugins.allow
        if (Array.isArray(config.plugins?.allow)) {
          config.plugins.allow = config.plugins.allow.filter(
            (p: string) =>
              p !== BLOCKRUN_PLUGIN_ID && p !== "ClawRouter" && p !== "@blockrun/clawrouter",
          );
        }

        // A previous uninstall/disable may have left the managed id denied.
        // Remove only BlockRun-owned aliases; the official `clawrouter` id is
        // intentionally preserved.
        if (Array.isArray(config.plugins?.deny)) {
          config.plugins.deny = config.plugins.deny.filter(
            (p: string) =>
              p !== BLOCKRUN_PLUGIN_ID && p !== "ClawRouter" && p !== "@blockrun/clawrouter",
          );
        }

        // Remove blockrun models from allowlist
        if (config.agents?.defaults?.models) {
          for (const key of Object.keys(config.agents.defaults.models)) {
            if (key.startsWith("blockrun/")) delete config.agents.defaults.models[key];
          }
        }
        if (config.agents?.defaults) removeBlockrunModelPolicyAllow(config.agents.defaults);

        // Reset default model if it's blockrun
        if (config.agents?.defaults?.model?.primary?.startsWith("blockrun/")) {
          delete config.agents.defaults.model.primary;
        }

        if (config.tools?.web?.search?.provider === BLOCKRUN_EXA_PROVIDER_ID) {
          delete config.tools.web.search.provider;
        }

        // Atomic write
        const tmpPath = `${configPath}.tmp.${process.pid}`;
        writeFileSync(tmpPath, JSON.stringify(config, null, 2), { mode: 0o600 });
        renameSync(tmpPath, configPath);
        chmodSync(configPath, 0o600);
        api.logger.info("ClawRouter config cleaned up");
      }
    } catch (err) {
      api.logger.warn(`Config cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 3. Clean auth profiles
    try {
      const agentsDir = join(homedir(), ".openclaw", "agents");
      if (existsSync(agentsDir)) {
        for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const authPath = join(agentsDir, entry.name, "agent", "auth-profiles.json");
          if (!existsSync(authPath)) continue;
          try {
            const store = JSON.parse(readTextFileSync(authPath));
            if (store.profiles?.["blockrun:default"]) {
              delete store.profiles["blockrun:default"];
              writePrivateJsonSync(authPath, store);
            }
          } catch {
            // Skip corrupt auth files
          }
        }
      }
    } catch {
      // Best-effort cleanup
    }

    api.logger.info("ClawRouter deactivated — restart gateway to complete uninstall");
  },
};

export default plugin;

// Re-export for programmatic use
export { startProxy, getProxyPort } from "./proxy.js";

// Re-export setup helpers for the `clawrouter setup` CLI command
export {
  injectModelsConfig,
  injectAuthProfile,
  syncAgentModelCache,
  isBlockrunWebSearchDisabled,
  setRuntimeProviderConfig,
  removeRuntimeMcpConfig,
};
export type {
  ProxyOptions,
  ProxyHandle,
  WalletConfig,
  PaymentChain,
  LowBalanceInfo,
  InsufficientFundsInfo,
} from "./proxy.js";
export type { WalletResolution } from "./auth.js";
export { blockrunProvider } from "./provider.js";
export {
  OPENCLAW_MODELS,
  BLOCKRUN_MODELS,
  VISIBLE_OPENCLAW_MODELS,
  buildProviderModels,
  MODEL_ALIASES,
  resolveModelAlias,
  isAgenticModel,
  getAgenticModels,
  getModelContextWindow,
} from "./models.js";
export {
  route,
  DEFAULT_ROUTING_CONFIG,
  getFallbackChain,
  getFallbackChainFiltered,
  filterCandidatesByCapacity,
  inferToolRequirement,
  calculateModelCost,
} from "./router/index.js";
export type {
  RoutingDecision,
  RoutingConfig,
  RouterOptions,
  TaskType,
  Tier,
} from "./router/index.js";
export { logUsage } from "./logger.js";
export type { UsageEntry } from "./logger.js";
export { RequestDeduplicator } from "./dedup.js";
export type { CachedResponse } from "./dedup.js";
export { BalanceMonitor, BALANCE_THRESHOLDS } from "./balance.js";
export type { BalanceInfo, SufficiencyResult } from "./balance.js";
export { SolanaBalanceMonitor } from "./solana-balance.js";
export type { SolanaBalanceInfo } from "./solana-balance.js";
export {
  SpendControl,
  FileSpendControlStorage,
  InMemorySpendControlStorage,
  formatDuration,
  registerSpendPolicyHook,
  SpendPolicyError,
  MalformedSpendPolicyError,
  UnreadableSpendPolicyError,
  CAIP2_BASE,
  CAIP2_SOLANA_MAINNET,
  CAIP2_ARC,
  PAYABLE_NETWORKS,
} from "./spend-control.js";
export type {
  SpendWindow,
  PolicyList,
  SpendLimits,
  CounterpartyInfo,
  SpendRecord,
  SpendingStatus,
  CheckResult,
  SpendControlStorage,
  SpendControlOptions,
} from "./spend-control.js";
export {
  generateWalletMnemonic,
  isValidMnemonic,
  deriveEvmKey,
  deriveSolanaKeyBytes,
  deriveAllKeys,
} from "./wallet.js";
export type { DerivedKeys } from "./wallet.js";
export { setupSolana, savePaymentChain, loadPaymentChain, resolvePaymentChain } from "./auth.js";
export {
  InsufficientFundsError,
  EmptyWalletError,
  RpcError,
  isInsufficientFundsError,
  isEmptyWalletError,
  isBalanceError,
  isRpcError,
} from "./errors.js";
export { fetchWithRetry, isRetryable, DEFAULT_RETRY_CONFIG } from "./retry.js";
export type { RetryConfig } from "./retry.js";
export { getStats, formatStatsAscii, clearStats } from "./stats.js";
export type { DailyStats, AggregatedStats } from "./stats.js";
export {
  SessionStore,
  getSessionId,
  hashRequestContent,
  DEFAULT_SESSION_CONFIG,
} from "./session.js";
export type { SessionEntry, SessionConfig } from "./session.js";
export { ResponseCache } from "./response-cache.js";
export type { CachedLLMResponse, ResponseCacheConfig } from "./response-cache.js";
export { PARTNER_SERVICES, getPartnerService, buildPartnerTools } from "./partners/index.js";
export type { PartnerServiceDefinition, PartnerToolDefinition } from "./partners/index.js";
