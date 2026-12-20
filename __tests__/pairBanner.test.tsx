import React from "react";
import { render } from "ink-testing-library";
import { expect, it, vi } from "vitest";
import { PairBanner } from "../src/components/ui/PairBanner";

it("copies the selected pinned address only on request, without the code", async () => {
  const addresses = ["100.64.0.1", "100.64.0.2"].map(ip => `wss://${ip}:4242#${"a".repeat(64)}`);
  const copy = vi.fn(() => true);
  const view = render(<PairBanner code="123456" expiresAt={new Date(Date.now() + 60000)}
    addresses={addresses} onDismiss={vi.fn()} copyAddress={copy} />);
  try {
    await vi.waitFor(() => expect(view.lastFrame()).toContain("100.64.0.1"));
    expect(copy).not.toHaveBeenCalled();
    view.stdin.write("n");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("100.64.0.2"));
    view.stdin.write("c");
    await vi.waitFor(() => expect(copy).toHaveBeenCalledWith(addresses[1]));
    expect(copy).toHaveBeenCalledTimes(1);
  } finally {
    view.unmount();
  }
});
