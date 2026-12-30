/**
 * DEVICES Action - List paired devices and offer to revoke one.
 *
 * This is a session-level command (not a pane action), invoked via the
 * `:devices` colon command in useInputHandling.ts.
 */

import { bridgeFailureStatus } from "../../services/bridge/readStateFile.js";

export interface DeviceRecord {
  /** What the host knows the device by. Not its token, which the host does not keep. */
  verifier: string;
  clientId: string;
  clientName: string;
  pairedAt: string;
  lastSeenAt: string;
}

export interface DevicesPopup {
  launchChoicePopup(
    title: string,
    message: string,
    options: Array<{ id: string; label: string; description?: string; danger?: boolean; default?: boolean }>,
    data?: unknown,
    projectRoot?: string,
  ): Promise<string | null>;
}

export interface DevicesActionContext {
  bridgeDaemon: {
    listDevices(): Promise<DeviceRecord[]>;
    revokeDevice(verifier: string): Promise<boolean>;
    /** Set while the device list could not be rewritten without its tokens. */
    deviceStoreNotice?(): string | null;
  } | null | undefined;
  popup: DevicesPopup;
  setStatusMessage?: (msg: string) => void;
}

export async function runDevicesAction(ctx: DevicesActionContext): Promise<void> {
  if (!ctx.bridgeDaemon) {
    ctx.setStatusMessage?.("bridge daemon not running");
    return;
  }
  let devices: DeviceRecord[];
  try {
    devices = await ctx.bridgeDaemon.listDevices();
  } catch (error) {
    // A device list that cannot be read is reported, never read as empty.
    // Nothing above this catches: a rejection here would end the cockpit.
    ctx.setStatusMessage?.(bridgeFailureStatus(error, "could not read the paired devices"));
    return;
  }
  // Shown when nothing else is: a revocation reports its own outcome.
  const notice = ctx.bridgeDaemon.deviceStoreNotice?.() ?? null;
  if (devices.length === 0) {
    ctx.setStatusMessage?.(notice ?? "no paired devices");
    return;
  }

  const selected = await ctx.popup.launchChoicePopup(
    "Paired devices — pick to revoke",
    "Select a device to revoke its access.",
    devices.map((d) => ({
      id: d.verifier,
      label: `${d.clientName} — paired ${new Date(d.pairedAt).toLocaleDateString()}`,
      danger: true,
    })),
  );
  if (!selected) {
    if (notice) ctx.setStatusMessage?.(notice);
    return;
  }

  const deviceLabel = devices.find((d) => d.verifier === selected)?.clientName ?? "the device";
  try {
    const ok = await ctx.bridgeDaemon.revokeDevice(selected);
    ctx.setStatusMessage?.(ok ? `revoked ${deviceLabel}` : "revoke failed");
  } catch (error) {
    ctx.setStatusMessage?.(bridgeFailureStatus(error, `could not revoke ${deviceLabel}: it is still paired`));
  }
}
