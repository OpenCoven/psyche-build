import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { registerReferenceScenarios } from './references.mjs';
import { entry, scenario, expectInput, output, visible, enterAgy } from './browser.mjs';

scenario('starts a project shell and forwards only the manually typed agy command', async page => {
  const launches = () => page.evaluate(() => fixture.sessions.map(({ launchKind, cwd }) => [launchKind, cwd]));
  assert.deepEqual(await launches(), [['shell', '/sample']]);
  await expectInput(page, '');
  await page.keyboard.type('agy');
  await expectInput(page, 'agy');
  await page.keyboard.press('Enter');
  await expectInput(page, '\r');
  assert.deepEqual(await launches(), [['shell', '/sample']]);
});

scenario('restores the shell buffer when agy leaves the alternate screen', async page => {
  await output(page, 'shell ready\r\n');
  await output(page, '\x1b[?1049h\x1b[Hsynthetic menu');
  assert.deepEqual(await visible(page), ['synthetic menu']);
  await output(page, '\x1b[?1049l');
  assert.deepEqual(await visible(page), ['shell ready']);
  await expectInput(page, '');
});

scenario('changes the activity mark from agy to shell to Gemini without launching anything', async page => {
  const glyph = page.locator('.terminal-pane-glyph');
  for (const [agent, label] of [['agy', 'Antigravity'], [null, null], ['gemini', 'Gemini']]) {
    await page.evaluate(value => { fixture.agent = value; }, agent);
    await page.keyboard.press('Enter');
    await page.waitForFunction(expected =>
      document.querySelector('.terminal-pane-glyph').getAttribute('aria-label') === expected, label);
    assert.equal(await glyph.getAttribute('aria-label'), label);
    await expectInput(page, '\r');
  }
  assert.equal(await page.evaluate(() => fixture.sessions.length), 1);
});

scenario('lets the CLI select application cursor mode and release it on exit', async page => {
  await enterAgy(page);
  for (const [mode, prefix] of [['h', '\x1bO'], ['l', '\x1b[']]) {
    await output(page, '\x1b[?1' + mode);
    for (const [arrow, suffix] of Object.entries({ Up: 'A', Down: 'B', Right: 'C', Left: 'D' })) {
      await page.keyboard.press('Arrow' + arrow);
      await expectInput(page, prefix + suffix);
    }
  }
});

scenario('keeps completion and interrupt keys in the agy pane', async page => {
  await enterAgy(page);
  await output(page, '\x1b[?1049h\x1b[H/commands');
  for (const [key, bytes] of [
    ['Tab', '\t'], ['Shift+Tab', '\x1b[Z'], ['Escape', '\x1b'], ['Control+c', '\x03'],
  ]) {
    await page.keyboard.press(key);
    await expectInput(page, bytes);
    assert.equal(await page.locator('.xterm-helper-textarea:focus').count(), 1);
  }
});

scenario('serializes input behind a slow write and recovers from its rejection without replay', async page => {
  await enterAgy(page);
  await page.evaluate(() => { fixture.holdWrite = true; });
  await page.keyboard.type('ab');
  await page.waitForFunction(() => !!fixture.rejectWrite);
  await expectInput(page, 'a');
  await page.evaluate(() => fixture.rejectWrite());
  await expectInput(page, 'b');
  await page.keyboard.type('c');
  await expectInput(page, 'c');
});

scenario('delivers one multiline text paste with CLI-controlled framing', async page => {
  await enterAgy(page);
  const text = 'first\n雪😀\nlast';
  const normalized = text.replaceAll('\n', '\r');
  for (const enabled of [true, false]) {
    await output(page, enabled ? '\x1b[?2004h' : '\x1b[?2004l');
    // A synthetic event never reads or replaces the system pasteboard.
    await page.locator('.xterm-helper-textarea').evaluate((input, value) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', value);
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: clipboardData });
      input.dispatchEvent(event);
    }, text);
    await expectInput(page, enabled ? '\x1b[200~' + normalized + '\x1b[201~' : normalized);
  }
});

scenario('forwards Control-V once and does not translate Command-V into another Control-V', async page => {
  await enterAgy(page);
  await output(page, '\x1b[?2004h');
  await page.keyboard.press('Control+v');
  await expectInput(page, '\x16');
  // A cancelled keydown could swallow the subsequent native paste.
  const allowed = await page.locator('.xterm-helper-textarea').evaluate(input => {
    return input.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'v', code: 'KeyV', metaKey: true, cancelable: true, bubbles: true,
    }));
  });
  assert.equal(allowed, true);
  await expectInput(page, '');
});

scenario('keeps a neighboring shell independent of the active agy session', async page => {
  await enterAgy(page);
  await output(page, '\x1b[?1049h\x1b[Hmenu');
  await page.locator('.new-session-button').click();
  const panes = page.locator('.xterm-screen');
  await panes.nth(1).click();
  await page.waitForFunction(() => fixture.starts.length === 2);
  await page.keyboard.type('draft');
  await expectInput(page, 'draft', 1);
  await output(page, 'shell', 1);
  await panes.first().click();
  await page.keyboard.press('Control+c');
  await expectInput(page, '\x03');
  assert.deepEqual(await visible(page, 1), ['shell']);
  assert.deepEqual(await visible(page), ['menu']);
});

scenario('ignores stale agy frames and replayed sequences on the same terminal', async page => {
  await enterAgy(page);
  await output(page, 'live');
  await page.evaluate(() => {
    const { threadId } = fixture.starts[0];
    for (const [generation, sequence] of [[1, 2], [2, 1]]) {
      fixture.listeners['pty:data-batch']({ payload: {
        threadId, generation, sequence, bytesBase64: btoa('old'), byteCount: 3,
      } });
    }
  });
  await output(page, ' menu');
  assert.deepEqual(await visible(page), ['live menu']);
  assert.deepEqual(await page.evaluate(() => fixture.acks.map(a => [a.generation, a.sequence])),
    [[2, 1], [2, 2]]);
});

scenario('renders UTF-8 split across PTY batches without dropping the next cursor update', async page => {
  await enterAgy(page);
  const line = '│ 雪 │ 🪐 │ e\u0301 │';
  const bytes = Buffer.from('\x1b[36m' + line + '\x1b[0m');
  const split = bytes.indexOf(Buffer.from('🪐')) + 2;
  await output(page, bytes.subarray(0, split));
  await output(page, bytes.subarray(split));
  await output(page, '\r\njsx: <Panel />');
  assert.deepEqual(await visible(page), [line, 'jsx: <Panel />']);
  await expectInput(page, '');
});

scenario('returns to the same grid after wide and narrow agy resize cycles', async page => {
  await enterAgy(page);
  await output(page, '\x1b[?1049h\x1b[Hmenu');
  const measure = async (initialFit = false) => {
    await page.waitForFunction(() => {
      const term = fixture.terms[0];
      const size = fixture.resizes.at(-1);
      return size?.cols === term.cols && size.rows === term.rows;
    });
    return page.evaluate(initialFit => {
      const t = fixture.terms[0];
      const b = t.buffer.active;
      const screen = t.element.querySelector('.xterm-screen').getBoundingClientRect();
      const box = t.element.getBoundingClientRect();
      const track = t.element.querySelector('.scrollbar.vertical').getBoundingClientRect();
      const spareWidth = box.width - track.width - screen.width;
      const spareHeight = box.height - screen.height;
      const resize = fixture.resizes.at(-1);
      return {
        cols: t.cols, rows: t.rows,
        inside: screen.right <= box.right + 1 && screen.bottom <= box.bottom + 1,
        fits: spareWidth >= -1 && spareWidth < screen.width / t.cols &&
          spareHeight >= -1 && spareHeight < screen.height / t.rows,
        target: resize.threadId === fixture.sessions[0].id &&
          ((initialFit && resize.generation == null) || resize.generation === fixture.starts[0].generation),
        cursor: b.cursorX <= t.cols && b.cursorY < t.rows,
      };
    }, initialFit);
  };
  const initial = await measure(true);
  assert.ok(initial.inside && initial.cursor && initial.fits && initial.target);
  for (const width of [820, 1440, 820, 1440, 1100]) {
    const previous = await page.evaluate(() => fixture.terms[0].cols);
    await page.setViewportSize({ width, height: 720 });
    await page.waitForFunction(cols => fixture.terms[0].cols !== cols, previous);
    const current = await measure();
    assert.ok(current.inside && current.cursor && current.fits && current.target);
    await output(page, `\x1b[${current.rows};${current.cols}HX`);
    const lastCell = await page.evaluate(() => {
      const t = fixture.terms[0];
      const b = t.buffer.active;
      return b.getLine(b.viewportY + t.rows - 1)?.getCell(t.cols - 1)?.getChars();
    });
    assert.equal(lastCell, 'X');
    assert.deepEqual(await visible(page), ['menu', 'X'.padStart(current.cols)]);
    await output(page, '\x1b[2K\x1b[H');
  }
  assert.deepEqual(await measure(), initial);
  await expectInput(page, '');
});

// A separate candidate is an explicit request for integration coverage.
// Locally the reference scenarios become routine as soon as the controls land.
if (existsSync(new URL('input/attachment-strip.mjs', entry))) {
  registerReferenceScenarios();
} else if (process.env.AGY_CANDIDATE) {
  throw new Error('AGY_CANDIDATE lacks the shared terminal attachment controls');
} else {
  test.skip('Antigravity references require the shared terminal attachment controls');
}
