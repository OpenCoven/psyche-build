import { mobileEdit } from '../../frontend/src/terminal/input.js';
import { readTerminalStream } from '../../frontend/src/terminal/stream.js';
import { expect, it } from 'vitest';
import { createTerminal } from '../../frontend/src/terminal/screen.js';

function start(content: string, width = 4, height = 2) {
  const screen = createTerminal();
  screen.processMessage('INIT:' + JSON.stringify({ content, width, height }));
  return screen;
}

it('clamps INIT and PATCH at the last row and honors the final tmux cursor', () => {
  const screen = start('aaaaBBBBc');
  const lines = () => screen.terminalBuffer.value.map(row => row.map(cell => cell.char).join(''));
  expect(lines()).toEqual(['aaaa', 'cBBB']);
  screen.processMessage('PATCH:' + JSON.stringify({
    changes: [{ text: 'X\nY' }, { text: 'Z' }], cursorRow: 0, cursorCol: 2,
  }));
  expect(lines()).toEqual(['aaaa', 'YZBB']);
  expect(screen.renderRow(screen.terminalBuffer.value[0], 0)).toContain('aa<span class="term-cursor">aa</span>');
});

it('allows scrolling on resize and clears only the tail on erase', () => {
  const screen = start('');
  screen.processMessage('RESIZE:' + JSON.stringify({ width: 3, height: 2, content: '1234567' }));
  screen.processMessage('PATCH:' + JSON.stringify({ changes: [{ text: '\x1b[1;2H\x1b[K' }] }));
  expect(screen.terminalBuffer.value.map(row => row.map(cell => cell.char).join(''))).toEqual(['4  ', '7  ']);
});

it('carries style across patches but keeps screens independent', () => {
  const screen = start('\x1b[1;38;5;196;48;2;1;2;3m<');
  screen.processMessage('PATCH:' + JSON.stringify({ changes: [{ text: '&\x1b[0m>' }] }));
  const html = screen.renderRow(screen.terminalBuffer.value[0], 0);
  expect(html).toContain('class="term-bold" style="color: #ff0000; background-color: rgb(1,2,3)">&lt;&amp;</span>&gt;');
  expect(start('z').terminalBuffer.value[0][0]).toEqual({ char: 'z' });
});

it('ignores heartbeat and malformed messages and preserves linked text', () => {
  const screen = start('https://example.org/a?b=1&c=2', 40);
  const html = () => screen.renderRow(screen.terminalBuffer.value[0], 0);
  const before = html();
  expect(before).toContain('href="https://example.org/a?b=1&amp;c=2"');
  for (const message of ['bad', 'INIT:invalid', 'HEARTBEAT:{}']) screen.processMessage(message);
  expect(html()).toEqual(before);
});

it('reassembles split UTF-8 and escape codes and waits for the final newline', async () => {
  const bytes = new TextEncoder().encode('INIT:{"width":3,"height":1,"content":"\\u001b[31mé"}\n\nHEARTBEAT:{}\nPATCH:');
  const screen = createTerminal();
  const messages: string[] = [];
  let index = 0;
  await readTerminalStream({
    async read() {
      return index === bytes.length ? { done: true } : { done: false, value: bytes.slice(index, ++index) };
    },
  }, message => {
    messages.push(message);
    screen.processMessage(message);
  });
  expect(messages).toHaveLength(2);
  expect(screen.terminalBuffer.value[0][0]).toEqual({ char: 'é', fg: 'red' });
});

it('distinguishes single keys, paste, deletion and unchanged mobile input length', () => {
  expect(mobileEdit('ab', 'abc')).toEqual({ kind: 'key', key: 'c', count: 1 });
  expect(mobileEdit('', 'hi')).toEqual({ kind: 'paste', text: 'hi' });
  expect(mobileEdit('abc', 'a')).toEqual({ kind: 'key', key: 'Backspace', count: 2 });
  expect(mobileEdit('a', 'b')).toBeUndefined();
});
