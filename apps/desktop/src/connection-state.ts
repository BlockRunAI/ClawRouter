import type { DashboardData, PaymentChain } from "../electron/core/types";
import { walletKindOf } from "../electron/core/chains";

type Proxy = DashboardData["proxy"];

/**
 * Whether the wallet card for `chain` may say agents are paying from it.
 *
 * "Default network" is a setting; "paying from this wallet" is a claim about
 * the running router. Desktop 0.1.3 (Fsocietyhhh, 2026-09-08) found the card
 * making the claim from the setting alone: with the router offline, in API-key
 * mode, or before a wallet or network change had been picked up. Base and Arc
 * share the EVM key, so they share the running EVM address.
 */
export function walletActivity(
  proxy: Proxy | undefined,
  chain: PaymentChain,
): { active: boolean; text: string } {
  if (proxy?.authMode === "api-key") return { active: false, text: "Not used in API key mode" };
  if (!proxy?.reachable) return { active: false, text: "Router offline — wallet not active" };
  const evm = walletKindOf(chain) === "evm";
  const configured = evm
    ? (proxy.configuredWallet ?? proxy.wallet)
    : (proxy.configuredSolana ?? proxy.solana);
  const running = evm ? proxy.activeWallet : proxy.activeSolana;
  if (
    proxy.chainRestartRequired ||
    proxy.walletRestartChains?.includes(chain) ||
    (proxy.walletRestartRequired && !proxy.walletRestartChains?.length) ||
    (configured && running && configured !== running)
  ) {
    return { active: false, text: "Restart ClawRouter to apply wallet or network changes" };
  }
  if (proxy.paymentChain !== chain || !configured || !running) {
    return { active: false, text: "Default network — active payment not confirmed yet" };
  }
  return { active: true, text: "Active — all agents pay from this wallet" };
}
