// Run after build:web with node scripts/check-footer.mjs from the Tauri package.
// Mount the production shell in an isolated browser. No native commands leave the fixture.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const web = fileURLToPath(new URL('../web/', import.meta.url));
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  args: process.argv.slice(2),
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
    window.__TAURI__ = {
      event: { listen: async () => () => {} },
      core: {
        async invoke(command) {
          if (command === 'app_environment') return { main_document: 1, acceptance_profile: true };
          if (command === 'native_session_list') return [];
          if (command === 'workspace_metrics') {
            return {
              sampledAtMs: Date.now(),
              workspace: { cpuPercent: 15, memoryBytes: 100 * 1024 ** 2 },
              processes: [],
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
  await expect(page.locator('.boot-error')).toHaveCount(0);
  assert.deepEqual(errors, []);
  console.log('Desktop footer browser checks passed');
} finally {
  await browser.close();
}
