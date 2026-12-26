/**
 * PAIR Action - Open a pairing window on the bridge daemon and show a TUI banner.
 *
 * This is a session-level command (not a pane action), invoked via the `:pair`
 * colon command in useInputHandling.ts.
 */

import os from "node:os";
import type { PairBannerState } from "../../components/ui/PairBanner.js";
import { bridgeFailureStatus } from "../../services/bridge/readStateFile.js";

export interface PairActionContext {
  bridgeDaemon: {
    openPairWindow(): Promise<{ code: string; expiresAt: Date; port: number; fingerprint: string }>;
  } | null | undefined;
  setStatusMessage?: (msg: string) => void;
  showPairBanner?: (opts: PairBannerState) => void;
}

// Interface addresses are routing hints only. CGNAT is shared by other VPNs.
// Keep the code out of the copyable address and the pin off the wire.
function tailnetAddresses(port: number, fingerprint: string): string[] {
  const addresses = new Set<string>();
  try {
    for (const iface of Object.values(os.networkInterfaces()).flat()) {
      if (!iface || iface.internal || iface.family !== "IPv4") continue;
      const [first, second] = iface.address.split(".").map(Number);
      if (first === 100 && second >= 64 && second <= 127) {
        addresses.add(`wss://${iface.address}:${port}#${fingerprint.replaceAll(":", "").toLowerCase()}`);
      }
    }
  } catch {
    // Do not guess a route if interface enumeration fails.
  }
  return [...addresses];
}

export async function runPairAction(ctx: PairActionContext): Promise<void> {
  if (!ctx.bridgeDaemon) {
    ctx.setStatusMessage?.("bridge daemon not running");
    return;
  }
  try {
    const w = await ctx.bridgeDaemon.openPairWindow();
    ctx.showPairBanner?.({
      code: w.code,
      expiresAt: w.expiresAt,
      addresses: tailnetAddresses(w.port, w.fingerprint),
    });
  } catch (error) {
    // Nothing above this catches: a rejection here would end the cockpit.
    ctx.setStatusMessage?.(bridgeFailureStatus(error, "could not open a pairing window"));
  }
}
