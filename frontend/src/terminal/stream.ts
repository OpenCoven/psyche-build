// Each newline terminates a complete protocol message. Keep the decoder and
// unfinished line across reads because either UTF-8 or JSON can span chunks.
export async function readTerminalStream(
  reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> },
  processMessage: (message: string) => void,
) {
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    let newlineIndex;
    while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
      const message = buffer.substring(0, newlineIndex);
      buffer = buffer.substring(newlineIndex + 1);
      if (message) processMessage(message);
    }
  }
}
