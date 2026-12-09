/**
 * What ClawRouter will sign for, whatever a 402 asks.
 *
 * x402 lets the server name the chain, the token and the payee of every
 * payment, and the client signs whatever it is handed. Before this module
 * ClawRouter did exactly that: a 402 naming another chain or another token the
 * wallet holds was signed like any other. An outside threat model (source
 * review) rated this Medium together with the poll-URL problem below.
 *
 * Two rules, both on by default and both independent of the opt-in
 * SpendControl lists (`allowedNetworks` / `allowedAssets` / `allowedPayees`):
 *
 *   1. Only USDC, and only on the three chains BlockRun's gateways settle on.
 *      Applied as an x402 policy, which filters the 402's `accepts` before one
 *      is picked: an offer that breaks the rule is never chosen, and a 402 with
 *      no conforming offer is refused before anything is signed.
 *
 *   2. A poll URL must stay on the gateway's own origin. The async media paths
 *      sign a fresh payment on every poll (and the API-key rail sends its bearer
 *      key), so a `poll_url` pointing at another host would have that host's
 *      terms signed, or the key sent there. BlockRun documents `poll_url` as
 *      relative to the server URL.
 *
 * The payee is deliberately NOT pinned here: BlockRun settles to several
 * treasuries per chain and adds them server-side, so a pinned list would break
 * every installed copy the day one is added. Operators who want that guarantee
 * have `allowedPayees`. What rule 1 does keep is that there is ONE payee: an
 * offer that splits its amount across further recipients is not payable, since
 * those lists are only ever shown `payTo`.
 *
 * Leaf module (no imports from proxy.ts) so proxy, api-key, doctor and the
 * Solana batch payer can all share it.
 */

/** USDC, by the network ids a 402 carries. v2 CAIP-2 ids and the v1 names. */
const USDC_BY_NETWORK: Readonly<Record<string, string>> = {
  // Base mainnet
  "eip155:8453": "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  base: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  // Circle's Arc mainnet: USDC is the native token's ERC-20 face
  "eip155:5042": "0x3600000000000000000000000000000000000000",
  // Solana mainnet: the gateways send the 32-character genesis prefix; the
  // full genesis hash is the other spelling in circulation
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d":
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  solana: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
};

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** The fields of an x402 payment requirement this module reads (v1 and v2). */
export type PaymentTerms = {
  network?: unknown;
  asset?: unknown;
  extra?: unknown;
  maxTimeoutSeconds?: unknown;
};

/**
 * The longest an authorization may stay valid, in seconds. The signer makes a
 * payment valid until now + the 402's `maxTimeoutSeconds`, so a 402 asking for
 * months would produce a payment that can still settle months later. BlockRun
 * asks for 300 (600 for media jobs, 3600 for a Solana batch escrow); an hour
 * leaves room for that and no more.
 */
export const MAX_AUTHORIZATION_SECONDS = 3600;

/** True when a requirement's validity window is within MAX_AUTHORIZATION_SECONDS. */
function hasBoundedLifetime(req: PaymentTerms): boolean {
  const t = req.maxTimeoutSeconds;
  if (t === undefined) return true; // the scheme's own default applies
  return typeof t === "number" && Number.isFinite(t) && t > 0 && t <= MAX_AUTHORIZATION_SECONDS;
}

/**
 * True when a requirement names recipients besides `payTo`. Since 2.33 the
 * @x402/svm exact client signs `extra.splits`: up to eight further payees, each
 * taking a share of the amount out of what `payTo` would have received. The
 * total is unchanged, so the amount windows still hold, but `allowedPayees` and
 * `blockedPayees` are checked against `payTo` alone: a split recipient would be
 * paid without the policy ever seeing it. No BlockRun gateway sends splits.
 * Absent, null and an empty list all mean "none", as they do to the signer.
 */
function namesSplitRecipients(req: PaymentTerms): boolean {
  if (!req.extra || typeof req.extra !== "object") return false;
  const splits = (req.extra as { splits?: unknown }).splits;
  if (splits === undefined || splits === null) return false;
  return !(Array.isArray(splits) && splits.length === 0);
}

/**
 * True when a requirement asks for USDC on a chain BlockRun settles on, paid to
 * its one payee, with a validity window of at most MAX_AUTHORIZATION_SECONDS.
 */
export function isPayableTerms(req: PaymentTerms): boolean {
  if (typeof req.network !== "string" || typeof req.asset !== "string") return false;
  if (!hasBoundedLifetime(req)) return false;
  if (namesSplitRecipients(req)) return false;
  const usdc = USDC_BY_NETWORK[req.network];
  if (usdc === undefined) return false;
  if (EVM_ADDRESS.test(req.asset)) {
    // EVM addresses are case-insensitive hex. The transfer must be an EIP-3009
    // authorization (what BlockRun's exact offers use): a "permit2" offer can
    // also have the signer sign an unlimited USDC approval to Permit2.
    if (req.asset.toLowerCase() !== usdc) return false;
    const method =
      req.extra && typeof req.extra === "object"
        ? (req.extra as { assetTransferMethod?: unknown }).assetTransferMethod
        : undefined;
    return method === undefined || method === "eip3009";
  }
  // Solana base58 is case-sensitive.
  return req.asset === usdc;
}

/** Refusal to sign a 402 whose every offer breaks the payment-terms rule. */
export class PaymentTermsError extends Error {
  constructor(offers: readonly PaymentTerms[]) {
    // Server-supplied text, so bounded: a few offers, each field cut short.
    const clip = (v: unknown) => String(v).slice(0, 64);
    const asked = offers
      .slice(0, 4)
      .map(
        (o) =>
          `${clip(o.asset)} on ${clip(o.network)}` +
          (namesSplitRecipients(o) ? " split across several recipients" : ""),
      )
      .join(", ");
    super(
      `ClawRouter refused to sign: the 402 asks for ${asked || "nothing it can read"}. ` +
        "ClawRouter only pays USDC on Base, Arc or Solana, to a single payee, with an " +
        `authorization valid for at most ${MAX_AUTHORIZATION_SECONDS / 60} minutes. Nothing was signed.`,
    );
    this.name = "PaymentTermsError";
  }
}

/** The one x402 client method this module needs. */
export type PolicyClient = {
  registerPolicy(policy: <T extends PaymentTerms>(version: number, reqs: T[]) => T[]): unknown;
};

/**
 * Register rule 1 on an x402 client. Throws PaymentTermsError (rather than
 * letting x402 throw its generic "filtered out" error) so callers can tell a
 * refused 402 from a transport failure.
 */
export function registerPaymentTermsPolicy(client: PolicyClient): void {
  client.registerPolicy(<T extends PaymentTerms>(_version: number, reqs: T[]): T[] => {
    const payable = reqs.filter(isPayableTerms);
    if (payable.length === 0) throw new PaymentTermsError(reqs);
    return payable;
  });
}

/** Refusal to follow a poll URL off the gateway's origin. */
export class PollUrlOriginError extends Error {
  constructor(pollUrl: string, apiBase: string) {
    super(
      `ClawRouter refused to poll ${pollUrl}: it is not on the gateway's origin ` +
        `(${originOf(apiBase)}), and polling signs a payment or sends credentials.`,
    );
    this.name = "PollUrlOriginError";
  }
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/**
 * Rule 2: return `pollUrl` if it is on `apiBase`'s origin, else throw.
 * Takes the URL after the caller resolved it (each site keeps its own relative
 * resolution); an unparseable URL is refused, not guessed at.
 */
export function assertGatewayPollUrl(pollUrl: string, apiBase: string): string {
  let target: URL;
  try {
    target = new URL(pollUrl);
  } catch {
    throw new PollUrlOriginError(pollUrl, apiBase);
  }
  if (target.origin !== originOf(apiBase)) throw new PollUrlOriginError(pollUrl, apiBase);
  return target.href;
}

/** The hook surface of an x402 client that takes no policies (the batch payer's). */
export type BeforeHookClient = {
  onBeforePaymentCreation(
    hook: (context: { selectedRequirements: PaymentTerms }) => Promise<unknown> | unknown,
  ): unknown;
};

/**
 * Rule 1 as a before-signing hook, for a client that cannot take a policy.
 * Weaker than the policy only in that it refuses rather than steering the
 * choice; the requirement it sees is the one about to be signed.
 */
export function registerPaymentTermsHook(client: BeforeHookClient): void {
  client.onBeforePaymentCreation(async (context) => {
    if (!isPayableTerms(context.selectedRequirements)) {
      throw new PaymentTermsError([context.selectedRequirements]);
    }
  });
}

/** Refusal to follow a redirect off the origin a request was sent to. */
export class RedirectOriginError extends Error {
  constructor(from: string, to: string) {
    super(
      `ClawRouter refused a redirect from ${originOf(from)} to ${to}: requests that may ` +
        "carry a payment are only re-sent on the same origin.",
    );
    this.name = "RedirectOriginError";
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/**
 * Rule 2 for HTTP redirects. `fetch` follows a redirect to any host and keeps
 * every header but `Authorization`, so a signed x402 payment header would go
 * wherever a 3xx pointed. This follows redirects by hand and only on the
 * origin the request was sent to (the gateway answers a trailing slash with a
 * same-origin 308, so redirects cannot simply be refused). Method and body are
 * kept for 307/308 and dropped for 303, and for 301/302 after a POST, as the
 * fetch spec does.
 */
export async function fetchWithinOrigin(
  fetchFn: Fetch,
  request: Request,
  init?: RequestInit,
): Promise<Response> {
  const origin = new URL(request.url).origin;
  let current = request;
  for (let hop = 0; ; hop++) {
    // Keep a copy: the body is consumed by the send, and a 307/308 re-sends it.
    const retained = current.clone();
    const response = await fetchFn(current, { ...init, redirect: "manual" });
    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || location === null) return response;
    const target = new URL(location, current.url);
    if (target.origin !== origin) {
      await response.body?.cancel();
      throw new RedirectOriginError(current.url, target.href);
    }
    if (hop >= MAX_REDIRECTS) return response;
    await response.body?.cancel();
    const becomesGet =
      response.status === 303 ||
      ((response.status === 301 || response.status === 302) && retained.method === "POST");
    if (becomesGet) {
      const headers = new Headers(retained.headers);
      for (const name of ["content-type", "content-length", "content-encoding"]) {
        headers.delete(name);
      }
      current = new Request(target, { method: "GET", headers, signal: retained.signal });
    } else {
      current = new Request(target, retained);
    }
  }
}
