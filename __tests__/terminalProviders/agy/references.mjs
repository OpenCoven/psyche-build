// Run against a checkout with the shared terminal attachment UI. See README.md.
import assert from 'node:assert/strict';
import { enterAgy, output, scenario, expectInput } from './browser.mjs';

const button = (page, name) => page.getByRole('button', { name, exact: true });
const review = page => page.getByRole('group', { name: 'Review terminal attachments' });
const insert = page => button(page, 'Antigravity references');

async function pick(page, paths) {
  await page.evaluate(files => { fixture.files = files; }, paths);
  const attach = page.locator('.terminal-attach').first();
  assert.ok(await attach.isVisible(), 'Missing Attach control. Check the candidate and its web bundles.');
  await attach.click();
  assert.ok(await button(page, 'Antigravity').isVisible(), 'Candidate lacks Antigravity attachment support');
  await button(page, 'Antigravity').click();
  await button(page, 'Choose files…').click();
}

export function registerReferenceScenarios() {
  scenario('inserts ordered agy text references once after a draft without Enter', async page => {
    await enterAgy(page);
    await page.keyboard.type('draft ');
    const files = ["/sample/note 雪's.txt", '/sample/sample.txt'];
    await pick(page, files);
    await insert(page).waitFor();
    await expectInput(page, 'draft ');
    await insert(page).click();
    await review(page).waitFor({ state: 'hidden' });
    await expectInput(page, "'/sample/note 雪'\\''s.txt' '/sample/sample.txt'");
    assert.equal(await page.locator('.xterm-helper-textarea:focus').count(), 1);
    const checks = await page.evaluate(() => fixture.inspections.map(({ paths, root, threadId, generation }) =>
      [paths, root, threadId === fixture.sessions[0].id, generation]));
    assert.deepEqual(checks, [files, files].map(paths => [paths, '/sample', true, 2]));
  });

  scenario('holds mixed batches for explicit removal and keeps images as text references', async page => {
    await enterAgy(page);
    await pick(page, ['/sample/diagram.png', '/sample/notes.txt']);
    await insert(page).click();
    await expectInput(page, '');
    assert.equal(await page.evaluate(() => fixture.inspections.length), 1);
    assert.equal(await button(page, 'Paste image path').count(), 0);
    await button(page, 'Remove notes.txt · file').click();
    await insert(page).click();
    await review(page).waitFor({ state: 'hidden' });
    await expectInput(page, "'/sample/diagram.png'");
  });

  scenario('rejects outside, reserved, duplicate and control paths before file inspection', async page => {
    await pick(page, [
      '/sample/good.txt', '/sample/good.txt', '/sample-other/path', '/sample/../other',
      '/sample/.Git/config', '/sample/line\nbreak', '/sample/\u202ehidden', '/sample/tab\tname',
    ]);
    await insert(page).waitFor();
    assert.deepEqual(await page.evaluate(() => fixture.inspections.map(i => i.paths)), [['/sample/good.txt']]);
    assert.equal(await review(page).getByRole('button', { name: /^Remove / }).count(), 8);
    await button(page, 'Cancel').click();
    await expectInput(page, '');
  });

  scenario('does not send an earlier review after a changed file and permits explicit retry', async page => {
    await pick(page, ['/sample/original.txt']);
    await insert(page).waitFor();
    await page.evaluate(() => { fixture.stamp = 'replaced'; });
    await insert(page).click();
    const retry = button(page, 'Choose again');
    await retry.waitFor();
    await expectInput(page, '');
    await page.evaluate(() => { fixture.files = ['/sample/replacement.txt']; });
    await retry.click();
    await insert(page).click();
    await review(page).waitFor({ state: 'hidden' });
    await expectInput(page, "'/sample/replacement.txt'");
  });

  scenario('cancels a late verification without replaying it over new terminal input', async page => {
    await enterAgy(page);
    await pick(page, ['/sample/cancel.png']);
    await insert(page).waitFor();
    await page.evaluate(() => { fixture.holdInspection = true; });
    // Freeze the verification deadline so its timeout cannot release the queue for us.
    await page.clock.install({ time: new Date('2025-01-01T00:00:00Z') });
    await page.clock.pauseAt(new Date('2025-01-01T00:00:01Z'));
    await insert(page).click();
    await page.waitForFunction(() => !!fixture.releaseInspection);
    await button(page, 'Cancel').click();
    await page.keyboard.type('next');
    await page.waitForFunction(() => fixture.writes.flatMap(w => w.bytes).length >= 4);
    await page.clock.resume();
    await page.evaluate(() => fixture.releaseInspection());
    await page.keyboard.press('Tab');
    await expectInput(page, 'next\t');
    assert.equal(await review(page).count(), 0);
  });

  async function pendingPicker(page) {
    await page.evaluate(() => { fixture.holdPicker = true; });
    await pick(page, ['/sample/late.png']);
    await page.waitForFunction(() => !!fixture.releasePicker);
  }

  scenario('discards a delayed picker result after a pane switch without stealing focus', async page => {
    await enterAgy(page);
    await page.locator('.new-session-button').click();
    const panes = page.locator('.xterm-screen');
    await panes.nth(1).waitFor();
    await panes.first().click();
    await pendingPicker(page);
    await panes.nth(1).click();
    await page.evaluate(() => fixture.releasePicker());
    await review(page).waitFor({ state: 'hidden' });
    await page.keyboard.type('neighbor');
    await expectInput(page, 'neighbor', 1);
    assert.equal(await page.evaluate(() => fixture.inspections.length), 0);
  });

  async function switchProject(page) {
    await page.evaluate(() => { fixture.root = '/second'; });
    await page.keyboard.press('Meta+o');
    await page.locator('#add-project-folder').click();
    await page.waitForFunction(() =>
      fixture.sessions.some(session => session.projectRoot === '/second') && fixture.starts.length === 2);
  }

  scenario('rejects picker completion after a project switch', async page => {
    await enterAgy(page);
    await pendingPicker(page);
    await switchProject(page);
    await page.evaluate(() => fixture.releasePicker());
    await review(page).waitFor({ state: 'hidden' });
    await page.keyboard.type('second');
    await expectInput(page, 'second', 1);
    assert.equal(await page.evaluate(() => fixture.inspections.length), 0);
  });

  scenario('discards a late picker result after closing the project from the menu', async page => {
    await enterAgy(page);
    await pendingPicker(page);
    await page.locator('#project-select').click();
    const close = page.locator('.project-menu-close').first();
    if (await close.count()) {
      await close.focus();
      await page.keyboard.down('Space');
      await page.locator('.xterm-screen').waitFor({ state: 'detached' });
      await page.keyboard.up('Space');
    } else {
      // Before the project selector supported closing, the sidebar offered the same action.
      await page.keyboard.press('Escape');
      await page.locator('.session-project-head').first().click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Close project' }).click();
      await page.locator('.xterm-screen').waitFor({ state: 'detached' });
    }
    await page.evaluate(() => fixture.releasePicker());
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await review(page).count(), 0);
    assert.equal(await page.evaluate(() => fixture.inspections.length), 0);
  });

  async function drag(type, target, paths = ['/sample/diagram.png']) {
    assert.deepEqual(await target.page().evaluate(() => fixture.dropTargets), ['webview']);
    return target.evaluate((element, { type, paths }) => {
      // Wry reports AppKit points on macOS, physical pixels elsewhere.
      const scale = navigator.platform.startsWith('Mac') ? 1 : devicePixelRatio;
      const rect = element.getBoundingClientRect();
      const position = {
        x: (rect.left + rect.width / 2) * scale,
        y: (rect.top + rect.height / 2) * scale,
      };
      return fixture.drop({ payload: { type, paths, position } });
    }, { type, paths });
  }

  scenario('moves focus to drop review so Escape does not interrupt agy', async page => {
    await enterAgy(page);
    const screen = page.locator('.xterm-screen');
    assert.equal(await drag('enter', screen), true);
    assert.equal(await drag('drop', screen), true);
    assert.equal(await review(page).locator('button:focus').count(), 1);
    await page.keyboard.press('Escape');
    assert.equal(await review(page).count(), 0);
    await expectInput(page, '');
    await page.keyboard.press('Escape');
    await expectInput(page, '\x1b');
  });

  scenario('rejects a divider hit and a gesture crossing to a sibling pane at double scale', async page => {
    await enterAgy(page);
    await page.locator('.new-session-button').click();
    const panes = page.locator('.xterm-screen');
    await panes.nth(1).waitFor();
    await panes.first().click();
    for (const pane of [panes.nth(1), panes.first()]) {
      await pane.click();
      assert.equal(await drag('enter', pane), true);
      assert.equal(await drag('drop', pane), true);
      await button(page, 'Cancel').click();
    }
    const divider = page.locator('.terminal-pane-divider[role=separator]');
    assert.deepEqual(await page.evaluate(() =>
      fixture.inspections.map(check => fixture.sessions.findIndex(s => s.id === check.threadId))), [1, 0]);
    assert.equal(await drag('enter', divider), false);
    assert.equal(await drag('drop', divider), false);
    assert.equal(await drag('enter', panes.first()), true);
    assert.equal(await drag('over', panes.nth(1)), false);
    assert.equal(await drag('drop', panes.nth(1)), false);
    assert.equal(await review(page).count(), 0);
    assert.equal(await page.evaluate(() => fixture.inspections.length), 2);
    await expectInput(page, '');
  }, { deviceScaleFactor: 2 });

  scenario('requires explicit agy choice on a Gemini-marked pane and sends only path text', async page => {
    await page.evaluate(() => { fixture.agent = 'gemini'; });
    await output(page, '\x1b[?2004h');
    await page.locator('.terminal-pane-glyph[aria-label="Gemini"]').waitFor();
    const screen = page.locator('.xterm-screen');
    await drag('enter', screen);
    assert.equal(await drag('drop', screen), true);
    assert.equal(await insert(page).count(), 0);
    await button(page, 'Antigravity').click();
    await expectInput(page, '');
    assert.equal(await button(page, 'Paste image path').count(), 0);
    await insert(page).click();
    await review(page).waitFor({ state: 'hidden' });
    await expectInput(page, "'/sample/diagram.png'");
  });

  scenario('preserves the original selection when a second drop arrives during review', async page => {
    const screen = page.locator('.xterm-screen');
    await drag('enter', screen);
    assert.equal(await drag('drop', screen), true);
    await button(page, 'Antigravity').click();
    await drag('enter', screen);
    assert.equal(await drag('drop', screen, ['/sample/different.png']), false);
    await expectInput(page, '');
    await insert(page).click();
    await review(page).waitFor({ state: 'hidden' });
    await expectInput(page, "'/sample/diagram.png'");
    assert.deepEqual(await page.evaluate(() => fixture.inspections.flatMap(i => i.paths)),
      ['/sample/diagram.png', '/sample/diagram.png']);
  });

  scenario('invalidates an in-flight drop when the active project changes', async page => {
    await enterAgy(page);
    const screen = page.locator('.xterm-screen:visible');
    assert.equal(await drag('enter', screen), true);
    await switchProject(page);
    const files = ['/second/diagram.png'];
    assert.equal(await drag('drop', screen, files), false);
    assert.equal(await review(page).count(), 0);
    assert.equal(await page.evaluate(() => fixture.inspections.length), 0);
    await expectInput(page, '', 1);
    assert.equal(await drag('enter', screen, files), true);
    assert.equal(await drag('drop', screen, files), true);
    await button(page, 'Cancel').click();
  });

  scenario('uses the agy planner in the built registry without granting Gemini image input', async page => {
    const plans = await page.evaluate(() => {
      const request = {
        version: 1, source: 'clipboard', intent: 'image',
        capabilities: ['native-image-paste'], items: [{ kind: 'image', id: 'a' }],
      };
      return ['agy', 'gemini'].map(key => window.PsycheTerminalInput.planProviderInput(key, request));
    });
    assert.deepEqual(plans, [
      { status: 'planned', effect: 'native-image-paste', ids: ['a'] },
      { status: 'unsupported', code: 'unavailable' },
    ]);
    await expectInput(page, '');
  });

  scenario('lets Escape cancel a pending drop inspection before the review is populated', async page => {
    await enterAgy(page);
    const screen = page.locator('.xterm-screen');
    await page.evaluate(() => { fixture.holdInspection = true; });
    await drag('enter', screen);
    const dropped = drag('drop', screen);
    await page.waitForFunction(() => !!fixture.releaseInspection);
    assert.equal(await review(page).getAttribute('aria-busy'), 'true');
    assert.equal(await review(page).locator('button:focus').count(), 1);
    await page.keyboard.press('Escape');
    await page.evaluate(() => fixture.releaseInspection());
    assert.equal(await dropped, false);
    assert.equal(await review(page).count(), 0);
    await expectInput(page, '');
    assert.equal(await page.locator('.xterm-helper-textarea:focus').count(), 1);
  });

  scenario('disambiguates text drops and keeps the selected paths in keyboard order', async page => {
    await enterAgy(page);
    await page.setViewportSize({ width: 820, height: 720 });
    const files = ['/sample/z/notes.txt', '/sample/a/notes.txt'];
    const screen = page.locator('.xterm-screen');
    await drag('enter', screen, files);
    assert.equal(await drag('drop', screen, files), true);
    for (const name of ['z/notes.txt', 'a/notes.txt']) {
      assert.equal(await button(page, 'Remove ' + name + ' · file').count(), 1);
    }
    const activate = async control => {
      const buttons = review(page).getByRole('button');
      // macOS WebKit skips buttons with plain Tab under the default keyboard settings.
      const tab = process.platform === 'darwin' ? 'Alt+Tab' : 'Tab';
      const limit = await buttons.count();
      for (let i = 0; i < limit; i++) {
        if (await control.evaluate(node => document.activeElement === node)) break;
        await page.keyboard.press(tab);
      }
      assert.ok(await control.evaluate(node => {
        const item = node.getBoundingClientRect();
        const group = node.closest('[role=group]').getBoundingClientRect();
        return document.activeElement === node && item.left >= group.left && item.right <= group.right;
      }));
      await page.keyboard.press('Enter');
    };
    await activate(button(page, 'Antigravity'));
    await activate(insert(page));
    await review(page).waitFor({ state: 'hidden' });
    await expectInput(page, "'/sample/z/notes.txt' '/sample/a/notes.txt'");
  });
}
