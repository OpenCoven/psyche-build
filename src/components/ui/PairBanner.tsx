import { spawnSync } from "node:child_process";
import React from "react";
import { Box, Text, useInput } from "ink";

export interface PairBannerState {
  code: string;
  expiresAt: Date;
  addresses: string[];
}

interface Props extends PairBannerState {
  onDismiss: () => void;
  copyAddress?: (address: string) => boolean;
}

/**
 * PairBanner - Inline non-modal banner shown while a bridge pairing window is open.
 *
 * Displays the pairing code with a countdown timer. Auto-dismisses when the
 * caller detects a `pairingEvents.close` event (parent sets banner to null).
 * Press `q` to dismiss early.
 */
export const PairBanner: React.FC<Props> = ({
  code, expiresAt, addresses, onDismiss,
  copyAddress = process.platform === "darwin" ? copyMacAddress : undefined,
}) => {
  const [index, setIndex] = React.useState(0);
  const [notice, setNotice] = React.useState("");
  const address = addresses[index] ?? addresses[0];
  const [now, setNow] = React.useState(Date.now());

  React.useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  useInput((input, key) => {
    if (key.ctrl || key.meta) return;
    if (input === "q") onDismiss();
    if (input === "n" && addresses.length > 1) {
      setIndex((index + 1) % addresses.length);
      setNotice("");
    }
    if (input === "c" && address && copyAddress && Date.now() < expiresAt.getTime()) {
      setNotice(copyAddress(address) ? "Address copied" : "Copy failed. Select the address manually.");
    }
  });

  const remainingMs = Math.max(0, expiresAt.getTime() - now);
  const mm = Math.floor(remainingMs / 60000);
  const ss = Math.floor((remainingMs % 60000) / 1000);
  const formatted = code.split("").join(" ");

  return (
    <Box flexShrink={0} borderStyle="round" borderColor="magenta" flexDirection="column" paddingX={1}>
      <Text>
        <Text color="magenta" bold>psyche pair</Text>
        {"  "}
        <Text bold>{formatted}</Text>
        {"  "}
        <Text dimColor>expires in {mm}:{String(ss).padStart(2, "0")}</Text>
      </Text>
      {address ? (
        <>
          <Text>Psyche → Settings → Pair a host</Text>
          <Text>Match this Mac’s Tailscale IP</Text>
          <Text color="cyan">{address}</Text>
          {addresses.length > 1 && <Text>n · Next address ({index + 1}/{addresses.length})</Text>}
          {copyAddress && <Text>c · Copy address</Text>}
          {notice && <Text>{notice}</Text>}
        </>
      ) : (
        <Text>To pair over Tailscale, connect this Mac to Tailscale and run :pair again.</Text>
      )}
      <Text dimColor>Press q to close pairing.</Text>
    </Box>
  );
};

// Only a user keypress copies the address. Keep the code out of both
// the clipboard and process arguments, even on narrow tmux sidebars.
function copyMacAddress(address: string): boolean {
  return spawnSync("/usr/bin/pbcopy", [], {
    input: address,
    stdio: ["pipe", "ignore", "ignore"],
    timeout: 1000,
  }).status === 0;
}

export default PairBanner;
