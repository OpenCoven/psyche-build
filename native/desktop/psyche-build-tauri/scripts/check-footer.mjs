// Run after build:web with node scripts/check-footer.mjs from the Tauri package.
// Mount the production shell in an isolated browser. No native commands leave the fixture.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, webkit } from '@playwright/test';

const web = fileURLToPath(new URL('../web/', import.meta.url));
// Use --webkit to check Safari-style pointer focus behavior.
const engine = process.argv.includes('--webkit') ? webkit : chromium;
const browser = await engine.launch({
  executablePath: engine === webkit
    ? process.env.PLAYWRIGHT_WEBKIT_EXECUTABLE_PATH
    : process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  args: process.argv.slice(2).filter(arg => arg !== '--webkit'),
});
try {
  const page = await browser.newPage({ viewport: { width: 980, height: 600 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.name));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const file = resolve(web, '.' + url.pathname);
    if (url.origin !== 'http://footer.test' || !file.startsWith(web) || file.endsWith(sep) || !existsSync(file)) {
      return route.abort();
    }
    return route.fulfill({ path: file });
  });
  await page.addInitScript(() => {
    window.fixtureWrites = 0;
    window.fixturePolls = 0;
    window.__TAURI__ = {
      event: { listen: async () => () => {} },
      core: {
        async invoke(command, args) {
          if (command === 'pty_write') window.fixtureWrites++;
          if (command === 'workspace_load' && sessionStorage.getItem('restore')) {
            return {
              version: 3,
              activeProjectId: 'fixture',
              activeThreadId: 'a',
              projects: [{ id: 'fixture', root: '/fixture' }],
              sessions: ['a', 'b'].map(id => ({
                id, projectId: 'fixture', worktreePath: '/fixture',
                name: id === 'a' ? 'Build shell' : 'Test shell', kind: 'shell', launchKind: 'shell',
              })),
            };
          }
          if (command === 'canonical_project_path') return args.root;
          if (command === 'pty_attach') return { generation: 1 };
          if (command === 'native_session_capture' || command === 'native_session_activity') return [];
          if (command === 'app_environment') return { main_document: 1, acceptance_profile: true };
          if (command === 'native_session_list') return sessionStorage.getItem('restore') ? ['a', 'b'] : [];
          if (command === 'workspace_metrics') {
            window.fixturePolls++;
            if (window.holdNextPoll) {
              window.holdNextPoll = false;
              await new Promise(resolve => { window.releasePoll = resolve; });
            }
            const threadId = args.scope?.threadId;
            const cpuPercent = threadId === 'a' ? 9 : threadId === 'b' ? 6 : 15;
            return {
              sampledAtMs: Date.now(),
              workspace: { cpuPercent, memoryBytes: 100 * 1024 ** 2 },
              processes: threadId ? [{ threadId, cpuPercent }] : [],
              totalMemoryBytes: 16 * 1024 ** 3,
              usedMemoryBytes: 8 * 1024 ** 3,
              memoryPressurePercent: 50,
            };
          }
          return null;
        },
      },
    };
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async text => { window.fixtureCopy = text; } },
    });
  });
  const detail = page.locator('#status-detail');
  const perf = page.locator('.status-metric[data-metric="performance"]');
  const more = page.locator('#status-more-button');
  const composer = page.locator('#command-input');
  await page.goto('http://footer.test/index.html');
  await expect(perf).toContainText('15%');
  await page.keyboard.press('Escape');
  await perf.press('Enter');
  await expect(detail).toContainText('System memory');
  await expect(page.locator('#status-detail-scope-focused')).toBeDisabled();
  await page.locator('#status-detail-pin').click();
  await expect(page.locator('#status-detail-pin')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#status-detail-copy').click();
  await expect(page.locator('#status-detail-copy')).toHaveText('Copied');
  assert.match(await page.evaluate(() => window.fixtureCopy), /Scope: workspace/);
  await page.keyboard.press('Meta+Shift+k');
  await expect(composer).toBeFocused();
  await composer.fill('fixture');
  await composer.press('Escape');
  await expect(detail).toBeVisible();
  await page.locator('#status-detail-close').click();
  await expect(perf).toBeFocused();
  await page.reload();
  await expect(perf).toContainText('15%');
  await page.keyboard.press('Escape');
  await perf.click();
  await expect(page.locator('#status-detail-pin')).toHaveAttribute('aria-pressed', 'true');
  for (const width of [800, 980, 1024, 1440, 1728]) {
    await page.setViewportSize({ width, height: 600 });
    await expect(detail).toBeVisible();
    assert.ok(await detail.evaluate(el => el.scrollWidth <= el.clientWidth && el.offsetHeight <= innerHeight * 0.4));
    await more.click();
    const menu = page.locator('#status-more-menu');
    await expect(menu).toBeVisible();
    assert.ok(await menu.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.left >= el.parentElement.getBoundingClientRect().left && rect.right <= innerWidth;
    }));
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();
  }
  // Restore two real xterm widgets backed by synthetic attach and sample responses.
  await page.evaluate(() => sessionStorage.setItem('restore', '1'));
  await page.reload();
  await expect(page.locator('.xterm')).toHaveCount(2);
  await page.locator('#status-scope-focused').click();
  await expect(perf).toContainText('9%');
  await perf.click();
  await expect(detail).toContainText('Build shell');
  await page.locator('.terminal-pane[data-thread-id="b"] .xterm').click();
  await expect(detail).toContainText('Test shell');
  await expect(detail).toContainText('Peak 6%');
  await expect(detail).not.toContainText('Peak 9%');
  await page.locator('#status-detail-copy').click();
  await expect(page.locator('#status-detail-copy')).toBeFocused();
  const copy = await page.evaluate(() => window.fixtureCopy);
  assert.match(copy, /Scope: focused/);
  assert.match(copy, /CPU: 6%/);
  assert.doesNotMatch(copy, /Test shell|Build shell/);
  await page.keyboard.press('Escape');
  await expect(detail).toBeHidden();
  const output = page.locator('.status-metric[data-metric="activity"]');
  await output.click();
  await expect(detail).toContainText('line breaks');
  await expect(output).toBeFocused();
  await page.locator('#status-detail-scope-workspace').click();
  await expect(page.locator('#status-detail-scope-workspace')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(detail).toBeHidden();
  await more.click();
  for (const key of ['more-later:performance', 'more-show:fps']) {
    const control = page.locator(`[data-focus-key="${key}"]`);
    await control.click();
    await expect(control).toBeFocused();
    const polls = await page.evaluate(() => window.fixturePolls);
    await page.waitForFunction(before => window.fixturePolls > before, polls);
    await expect(control).toBeFocused();
  }
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();
  // A hidden WebView can still receive a new selection through macOS accessibility.
  await page.locator('#status-scope-focused').click();
  await perf.click();
  await expect(detail).toContainText('Peak 6%');
  await page.evaluate(() => { window.holdNextPoll = true; });
  await page.waitForFunction(() => typeof window.releasePoll === 'function');
  const beforeHide = await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    return window.fixturePolls;
  });
  await page.locator('.terminal-pane[data-thread-id="a"] .xterm').click();
  await expect(detail).toContainText('Build shell');
  await expect(detail).not.toContainText('Peak 6%');
  await page.evaluate(() => window.releasePoll());
  // Let the late native promise and the refresh queue drain before restoring visibility.
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
  assert.equal(await page.evaluate(() => window.fixturePolls), beforeHide);
  await expect(detail).not.toContainText('Peak 6%');
  await page.evaluate(() => {
    Reflect.deleteProperty(document, 'visibilityState');
    Reflect.deleteProperty(document, 'hidden');
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(detail).toContainText('Peak 9%');
  assert.equal(await page.evaluate(() => window.fixtureWrites), 0);
  await expect(page.locator('.boot-error')).toHaveCount(0);
  assert.deepEqual(errors, []);
  console.log('Desktop footer browser checks passed');
} finally {
  await browser.close();
}
