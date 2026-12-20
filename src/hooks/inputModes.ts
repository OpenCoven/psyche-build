import type { Key } from "ink"

type CommandEdit =
  | { kind: "edit"; buffer: string }
  | { kind: "cancel" }
  | { kind: "submit"; command: string }

/** Once ':' starts a command it owns every key, including Ctrl+C, until exit. */
export function editColonCommand(buffer: string, input: string, key: Partial<Key>): CommandEdit {
  if (key.escape) return { kind: "cancel" }
  if (key.backspace || key.delete || input === "\x7f" || input === "\x08") {
    return buffer.length
      ? { kind: "edit", buffer: buffer.slice(0, -1) }
      : { kind: "cancel" }
  }
  if (key.return) return { kind: "submit", command: buffer.trim() }
  const append = input.length === 1 && !key.ctrl && !key.meta
  return { kind: "edit", buffer: append ? buffer + input : buffer }
}

export function cardDirection(key: Partial<Key>) {
  if (key.upArrow) return "up"
  if (key.downArrow) return "down"
  if (key.leftArrow) return "left"
  if (key.rightArrow) return "right"
  return null
}
