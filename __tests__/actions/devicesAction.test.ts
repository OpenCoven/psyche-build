import { describe, expect, it, vi } from "vitest";
import { runDevicesAction } from "../../src/actions/implementations/devicesAction";

const makeDevice = (overrides: Partial<{
  token: string; clientId: string; clientName: string; pairedAt: string; lastSeenAt: string;
}> = {}) => ({
  token: "tk1",
  clientId: "ios-1",
  clientName: "iPad",
  pairedAt: new Date("2025-01-01").toISOString(),
  lastSeenAt: new Date("2025-04-01").toISOString(),
  ...overrides,
});

describe("devicesAction", () => {
  it("revokes the chosen device", async () => {
    const device = makeDevice();
    const fakeDaemon = {
      listDevices: vi.fn(async () => [device]),
      revokeDevice: vi.fn(async () => true),
    };
    const setStatusMessage = vi.fn();
    const launchChoicePopup = vi.fn(async () => device.token);
    await runDevicesAction({
      bridgeDaemon: fakeDaemon,
      popup: { launchChoicePopup } as any,
      setStatusMessage,
    });
    expect(fakeDaemon.revokeDevice).toHaveBeenCalledWith(device.token);
    expect(setStatusMessage).toHaveBeenCalledWith(`revoked ${device.clientName}`);
  });

  it("status-messages when no devices paired", async () => {
    const fakeDaemon = {
      listDevices: vi.fn(async () => []),
      revokeDevice: vi.fn(),
    };
    const setStatusMessage = vi.fn();
    await runDevicesAction({
      bridgeDaemon: fakeDaemon,
      popup: {} as any,
      setStatusMessage,
    });
    expect(setStatusMessage).toHaveBeenCalledWith("no paired devices");
    expect(fakeDaemon.revokeDevice).not.toHaveBeenCalled();
  });

  it("status-messages when daemon is missing", async () => {
    const setStatusMessage = vi.fn();
    await runDevicesAction({
      bridgeDaemon: null,
      popup: {} as any,
      setStatusMessage,
    });
    expect(setStatusMessage).toHaveBeenCalledWith("bridge daemon not running");
  });

  it("does nothing when user cancels the popup (null selection)", async () => {
    const device = makeDevice();
    const fakeDaemon = {
      listDevices: vi.fn(async () => [device]),
      revokeDevice: vi.fn(),
    };
    const setStatusMessage = vi.fn();
    const launchChoicePopup = vi.fn(async () => null);
    await runDevicesAction({
      bridgeDaemon: fakeDaemon,
      popup: { launchChoicePopup } as any,
      setStatusMessage,
    });
    expect(fakeDaemon.revokeDevice).not.toHaveBeenCalled();
    expect(setStatusMessage).not.toHaveBeenCalled();
  });

  it("reports revoke failure", async () => {
    const device = makeDevice();
    const fakeDaemon = {
      listDevices: vi.fn(async () => [device]),
      revokeDevice: vi.fn(async () => false),
    };
    const setStatusMessage = vi.fn();
    const launchChoicePopup = vi.fn(async () => device.token);
    await runDevicesAction({
      bridgeDaemon: fakeDaemon,
      popup: { launchChoicePopup } as any,
      setStatusMessage,
    });
    expect(setStatusMessage).toHaveBeenCalledWith("revoke failed");
  });

  it("reports a device list that cannot be read instead of rejecting or calling it empty", async () => {
    const { BridgeStateError } = await import("../../src/services/bridge/readStateFile");
    const setStatusMessage = vi.fn();
    const launchChoicePopup = vi.fn();

    await expect(runDevicesAction({
      bridgeDaemon: {
        listDevices: vi.fn(async () => { throw new BridgeStateError("Invalid bridge device store: left as it is."); }),
        revokeDevice: vi.fn(),
      },
      popup: { launchChoicePopup } as any,
      setStatusMessage,
    })).resolves.toBeUndefined();

    expect(setStatusMessage.mock.calls).toEqual([["Invalid bridge device store: left as it is."]]);
    expect(launchChoicePopup).not.toHaveBeenCalled();
  });

  it("shows fixed words, not the error's text, for any other failure", async () => {
    const setStatusMessage = vi.fn();

    await runDevicesAction({
      bridgeDaemon: {
        listDevices: vi.fn(async () => { throw new Error("EIO: i/o error, read '/synthetic/private/path'"); }),
        revokeDevice: vi.fn(),
      },
      popup: { launchChoicePopup: vi.fn() } as any,
      setStatusMessage,
    });

    expect(setStatusMessage.mock.calls).toEqual([["could not read the paired devices"]]);
  });

  it("says a device is still paired when its revocation could not be stored", async () => {
    const { BridgeStateError } = await import("../../src/services/bridge/readStateFile");
    const device = makeDevice();
    const setStatusMessage = vi.fn();

    for (const failure of [
      new BridgeStateError("Could not write bridge device store", Object.assign(new Error("x"), { code: "ENOSPC" })),
      new Error("unexpected"),
    ]) {
      await expect(runDevicesAction({
        bridgeDaemon: {
          listDevices: vi.fn(async () => [device]),
          revokeDevice: vi.fn(async () => { throw failure; }),
        },
        popup: { launchChoicePopup: vi.fn(async () => device.token) } as any,
        setStatusMessage,
      })).resolves.toBeUndefined();
    }

    expect(setStatusMessage.mock.calls).toEqual([
      ["Could not write bridge device store (ENOSPC)"],
      [`could not revoke ${device.clientName}: it is still paired`],
    ]);
  });
});
