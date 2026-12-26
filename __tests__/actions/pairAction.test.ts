import { describe, expect, it, vi } from "vitest";
import os from "node:os";
import { runPairAction } from "../../src/actions/implementations/pairAction";

describe("pairAction", () => {
  it("opens a pair window via the daemon and shows the banner", async () => {
    using _interfaces = vi.spyOn(os, "networkInterfaces").mockReturnValue({});
    const expiresAt = new Date(Date.now() + 300000);
    const showBanner = vi.fn();
    const fakeDaemon = {
      openPairWindow: vi.fn(async () => ({ code: "012345", port: 4242, fingerprint: "ab".repeat(32), expiresAt })),
    };
    await runPairAction({
      bridgeDaemon: fakeDaemon,
      showPairBanner: showBanner,
    });
    expect(fakeDaemon.openPairWindow).toHaveBeenCalled();
    expect(showBanner).toHaveBeenCalledWith({
      code: "012345",
      expiresAt,
      addresses: [],
    });
  });

  it("status-messages when daemon is missing (null)", async () => {
    const setStatusMessage = vi.fn();
    await runPairAction({ bridgeDaemon: null, setStatusMessage });
    expect(setStatusMessage).toHaveBeenCalledWith("bridge daemon not running");
  });

  it("status-messages when daemon is undefined", async () => {
    const setStatusMessage = vi.fn();
    await runPairAction({ bridgeDaemon: undefined, setStatusMessage });
    expect(setStatusMessage).toHaveBeenCalledWith("bridge daemon not running");
  });

  it("does not throw when showPairBanner is omitted", async () => {
    const fakeDaemon = {
      openPairWindow: vi.fn(async () => ({
        code: "999999", port: 4242, fingerprint: "ab".repeat(32),
        expiresAt: new Date(Date.now() + 300000),
      })),
    };
    await expect(runPairAction({ bridgeDaemon: fakeDaemon })).resolves.toBeUndefined();
  });

  it("reports a pairing window that could not be opened instead of rejecting", async () => {
    const { BridgeStateError } = await import("../../src/services/bridge/readStateFile");
    const setStatusMessage = vi.fn();
    const showPairBanner = vi.fn();

    for (const failure of [new BridgeStateError("Invalid bridge device store: left as it is."), new Error("unexpected /synthetic/path")]) {
      await expect(runPairAction({
        bridgeDaemon: { openPairWindow: vi.fn(async () => { throw failure; }) },
        setStatusMessage,
        showPairBanner,
      })).resolves.toBeUndefined();
    }

    expect(setStatusMessage.mock.calls).toEqual([
      ["Invalid bridge device store: left as it is."],
      ["could not open a pairing window"],
    ]);
    expect(showPairBanner).not.toHaveBeenCalled();
  });
});
