type MobileEdit =
  | { kind: 'paste'; text: string }
  | { kind: 'key'; key: string; count: number };

// The hidden input is cleared on the next tick. A paste is a single text
// request, while ordinary keys go through the toolbar modifier handling.
export function mobileEdit(previous: string, current: string): MobileEdit | undefined {
  if (current.length < previous.length) {
    return { kind: 'key', key: 'Backspace', count: previous.length - current.length };
  }
  const added = current.slice(previous.length);
  if (added.length > 1) return { kind: 'paste', text: added };
  if (added.length === 1) return { kind: 'key', key: added, count: 1 };
}
