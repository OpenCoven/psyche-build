/**
 * PAIR Action - Open a pairing window on the bridge daemon and show a TUI banner.
 *
 * This is a session-level command (not a pane action), invoked via the `:pair`
 * colon command in useInputHandling.ts.
 */

import { bridgeFailureStatus } from "../../services/bridge/readStateFile.js";

export interface PairActionContext {
  bridgeDaemon: {
    openPairWindow(): Promise<{ code: string; expiresAt: Date }>;
  } | null | undefined;
  setStatusMessage?: (msg: string) => void;
  showPairBanner?: (opts: { code: string; expiresAt: Date }) => void;
}

export async function runPairAction(ctx: PairActionContext): Promise<void> {
  if (!ctx.bridgeDaemon) {
    ctx.setStatusMessage?.("bridge daemon not running");
    return;
  }
  try {
    const w = await ctx.bridgeDaemon.openPairWindow();
    ctx.showPairBanner?.({ code: w.code, expiresAt: w.expiresAt });
  } catch (error) {
    // Nothing above this catches: a rejection here would end the cockpit.
    ctx.setStatusMessage?.(bridgeFailureStatus(error, "could not open a pairing window"));
  }
}
