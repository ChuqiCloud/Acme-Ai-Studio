/**
 * P4-01 browser regression: responsive widths without horizontal overflow, keyboard-only main
 * flow, import wizard dialog focus behaviour, touch targets, reduced motion, and the bounded
 * media request budget on the professional mode monitor.
 *
 * Requires the preview API (web/scripts/preview-server.mjs) and the built web (web/scripts/serve.mjs).
 * Prints PASS/FAIL per check and exits non-zero on the first failure.
 */
import { chromium } from 'playwright-core';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createFixture } from './fixture.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const shots = here + '/../.shots';
const base = process.env.WEB_URL ?? 'http://127.0.0.1:4173';
const apiBase = process.env.ACME_API_URL ?? 'http://127.0.0.1:8787';
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  process.stdout.write((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail) + '\n');
  if (!ok) throw new Error('step failed: ' + name + ' ' + detail);
}

const loginResponse = await fetch(apiBase + '/v1/auth/login', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: 'director', password: 'director-pass-123' }),
});
if (!loginResponse.ok) throw new Error('director login failed: ' + loginResponse.status);
const director = await loginResponse.json();
const fixture = await createFixture(director.token);
const shotIds = fixture.shotIds;
const projectId = fixture.projectId;

await mkdir(shots, { recursive: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
page.setDefaultTimeout(15000);
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (message) => { if (message.type() === 'error' && !message.text().includes('Failed to load resource')) errors.push(message.text()); });

await page.goto(base, { waitUntil: 'networkidle' });
check('login screen is keyboard-focusable', await page.locator('.authcard input[autocomplete="username"]').isVisible());

// 1. Keyboard-only sign in: focus the account field, type, Tab, type, Enter.
await page.locator('input[autocomplete="username"]').focus();
// The login form pre-fills "admin" for convenience; a keyboard user selects it all before typing.
await page.keyboard.press('Control+A');
await page.keyboard.type('director');
await page.keyboard.press('Tab');
await page.keyboard.type('director-pass-123');
await page.keyboard.press('Enter');
await page.waitForSelector('.shell .workspace, .homeshell');
if (await page.locator('.homeshell').count() > 0) {
  // A fresh preview server starts on the home page; jump to the studio through the keyboard.
  await page.locator('.topbar button:has-text("返回工作台")').focus();
  await page.keyboard.press('Enter');
}
await page.waitForSelector('.modeswitch[aria-label="工作区面板"]');
check('keyboard-only login reaches the studio', (await page.locator('.topbar').count()) > 0);

// 2. Roving tablist: arrow keys move focus and activate each panel, wrapping at the ends.
const tabLabels = ['对话', '编剧', '资产', '连续性', '专业模式', '粗剪'];
await page.locator('.modeswitch[aria-label="工作区面板"] [role="tab"]:has-text("对话")').focus();
const activeTabs = [];
for (let i = 0; i < tabLabels.length; i += 1) {
  await page.keyboard.press('ArrowRight');
  const state = await page.evaluate(() => {
    const active = document.activeElement;
    const selected = document.querySelector('.modeswitch[aria-label="工作区面板"] [role="tab"][aria-selected="true"]');
    return { focus: active?.textContent ?? '', selected: selected?.textContent ?? '' };
  });
  activeTabs.push(state.focus + '|' + state.selected);
}
check('ArrowRight walks every panel with matching focus and selection', activeTabs.every((entry) => { const [f, s] = entry.split('|'); return f === s; }) && activeTabs.map((e) => e.split('|')[0]).join(',') === tabLabels.slice(1).join(',') + ',对话', JSON.stringify(activeTabs));
check('ArrowRight wraps from 粗剪 back to 对话', activeTabs[tabLabels.length - 1].startsWith('对话'));
await page.keyboard.press('End');
const afterEnd = await page.evaluate(() => document.activeElement?.textContent ?? '');
check('End jumps to the last tab', afterEnd === tabLabels[tabLabels.length - 1], afterEnd);
await page.keyboard.press('Home');
const afterHome = await page.evaluate(() => document.activeElement?.textContent ?? '');
check('Home jumps to the first tab', afterHome === '对话', afterHome);

// 3. Import wizard: modal focus trap, Escape closes, focus returns to the opener.
await page.locator('.topbar button:has-text("项目首页")').focus();
await page.keyboard.press('Enter');
await page.waitForSelector('.home');
const templateButton = page.locator('.tplcard button.solid').first();
await templateButton.focus();
await page.keyboard.press('Enter');
await page.waitForSelector('.wizard');
const insideAtOpen = await page.evaluate(() => { const w = document.querySelector('.wizard'); return w !== null && w.contains(document.activeElement); });
check('wizard receives focus when opened', insideAtOpen);
let stayedInside = true;
for (let i = 0; i < 25; i += 1) {
  await page.keyboard.press('Tab');
  const inside = await page.evaluate(() => { const w = document.querySelector('.wizard'); return w !== null && w.contains(document.activeElement); });
  if (!inside) stayedInside = false;
}
check('Tab stays inside the wizard (focus trap)', stayedInside);
await page.keyboard.press('Escape');
await page.waitForFunction(() => document.querySelector('.wizard') === null);
const restored = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? '');
check('Escape closes the wizard and returns focus to the opener', restored === (await templateButton.innerText()).trim(), restored);

// 3b. Phone pairing dialog: focus trap, QR + six-character code, Escape close, focus returns.
const pairButton = page.locator('.topbar button:has-text("手机配对")').first();
await pairButton.focus();
await page.keyboard.press('Enter');
await page.waitForSelector('.pairing');
await page.waitForSelector('.pairing .pairingcode');
const pairInside = await page.evaluate(() => { const d = document.querySelector('.pairing'); return d !== null && d.contains(document.activeElement); });
check('pairing dialog receives focus when opened', pairInside);
let pairTrapped = true;
for (let i = 0; i < 25; i += 1) {
  await page.keyboard.press('Tab');
  const inside = await page.evaluate(() => { const d = document.querySelector('.pairing'); return d !== null && d.contains(document.activeElement); });
  if (!inside) pairTrapped = false;
}
check('Tab stays inside the pairing dialog (focus trap)', pairTrapped);
const pairingShape = await page.evaluate(() => {
  const d = document.querySelector('.pairing');
  if (d === null) return { ok: false, why: 'no dialog' };
  const code = d.querySelector('.pairingcode')?.textContent?.trim() ?? '';
  const svg = d.querySelector('.pairingqr svg');
  const path = svg?.querySelector('path');
  const box = d.getBoundingClientRect();
  return {
    ok: /^[A-HJ-NP-Z2-9]{3}-[A-HJ-NP-Z2-9]{3}$/.test(code) && svg !== null && (path?.getAttribute('d')?.length ?? 0) > 50 && box.left >= 0 && box.right <= window.innerWidth + 1,
    code, hasSvg: svg !== null, pathLength: path?.getAttribute('d')?.length ?? 0,
  };
});
check('pairing dialog shows a QR code and a six-character code within the viewport', pairingShape.ok, JSON.stringify(pairingShape));
await page.keyboard.press('Escape');
await page.waitForFunction(() => document.querySelector('.pairing') === null);
const pairRestored = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? '');
check('Escape closes the pairing dialog and returns focus to the opener', pairRestored === '手机配对', pairRestored);

// 4. Width sweep 320–1440 across every panel: no horizontal overflow anywhere.
const widths = [320, 375, 768, 1024, 1440];
await page.locator('.topbar button:has-text("返回工作台")').click();
await page.waitForSelector('.modeswitch[aria-label="工作区面板"]');
for (const width of widths) {
  await page.setViewportSize({ width, height: width <= 375 ? 640 : 900 });
  await page.waitForTimeout(120);
  for (const label of tabLabels) {
    await page.locator('.modeswitch[aria-label="工作区面板"] [role="tab"]:has-text("' + label + '")').click();
    await page.waitForTimeout(label === '专业模式' ? 500 : 250);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(width + 'px · ' + label + ' has no horizontal overflow', overflow <= 1, String(overflow));
    if (label === '连续性' || label === '专业模式') {
      const inner = await page.evaluate(() => document.documentElement.scrollWidth);
      check(width + 'px · ' + label + ' content stays within viewport', inner <= width + 1, String(inner));
    }
    if (width === 320 || width === 1440) await page.screenshot({ path: shots + '/p401-' + width + '-' + label + '.png' });
  }
}

// 5. Touch targets under a coarse pointer context.
const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
const mp = await mobile.newPage();
mp.setDefaultTimeout(15000);
await mp.goto(base, { waitUntil: 'networkidle' });
await mp.fill('input[autocomplete="username"]', 'director');
await mp.fill('input[type="password"]', 'director-pass-123');
await mp.tap('button[type="submit"]');
await mp.waitForSelector('.modeswitch[aria-label="工作区面板"]');
const coarse = await mp.evaluate(() => window.matchMedia('(pointer: coarse)').matches);
if (coarse) {
  const heights = await mp.evaluate(() => Array.from(document.querySelectorAll('.modeswitch [role="tab"], .topbar button, .projectlist button')).map((el) => ({ label: el.textContent?.trim() ?? '', h: el.getBoundingClientRect().height })));
  const small = heights.filter((entry) => entry.h < 40);
  check('touch controls reach at least 40px on coarse pointers', small.length === 0, JSON.stringify(small.slice(0, 6)));
} else {
  process.stdout.write('SKIP touch target height check (context has no coarse pointer)\n');
}
await mobile.close();

// 6. Reduced motion stops transitions.
await page.emulateMedia({ reducedMotion: 'reduce' });
await page.locator('.modeswitch[aria-label="工作区面板"] [role="tab"]:has-text("对话")').click();
await page.waitForTimeout(100);
const motion = await page.evaluate(() => {
  const probe = document.createElement('div');
  probe.className = 'progress';
  probe.innerHTML = '<div class="bar"><span style="width:50%"></span></div>';
  document.body.appendChild(probe);
  const duration = getComputedStyle(probe.querySelector('span')).transitionDuration;
  probe.remove();
  return duration;
});
check('reduced motion collapses transition durations', parseFloat(motion) <= 0.001, motion);
await page.emulateMedia({ reducedMotion: 'no-preference' });

// 7. Media request budget: duplicate renders and remounts never re-download a file.
const readyCandidate = (id, version, fileId, reviewState, index) => ({
  id, generationId: 'gen-' + id, projectId, candidateIndex: index, status: 'ready',
  mediaObjectId: 'mo-' + fileId, fileId, checksum: 'chk-' + id, contentType: 'image/png', byteSize: PNG.length,
  width: 1, height: 1, errorCode: null, errorMessage: null, jobId: 'job-' + id, createdAt: '2026-12-30T00:00:00.000Z',
  completedAt: '2026-12-30T00:00:01.000Z', version, variantCount: 1, operation: 'image.generate', prompt: 'p',
  route: { routeId: 'r', channelId: 'c', modelId: 'm', modelVersion: '1', region: 'cn', zone: 'cn' },
  generationStatus: 'succeeded', generationCreatedAt: '2026-12-30T00:00:00.000Z', reviewState,
});
const stateForShot = (shotId, shotNo, title, fileA) => {
  const c1 = readyCandidate('c' + shotNo + 'a', 1, fileA, 'adopted', 0);
  const c2 = readyCandidate('c' + shotNo + 'b', 1, fileA, 'pending', 1);
  return {
    shotId, shotNo, title, shotStatus: 'planned', shotSize: 'wide', cameraMove: 'static', durationFrames: 120, lockVersion: 1,
    updatedAt: '2026-12-30T00:00:00.000Z', projectId,
    current: { id: 'ad' + shotNo, projectId, shotId, generationId: c1.generationId, candidateId: c1.id, sequence: 1, previousAdoptionId: null, note: '', adoptedBy: null, createdAt: '2026-12-30T00:00:02.000Z' },
    history: [],
    generations: [],
    candidates: [c1, c2],
    counts: { total: 2, ready: 2, pending: 0, failed: 0, adopted: 1, unsaved: 1 },
  };
};
const fileRequests = new Map();
await page.route('**/pro-shots', async (route) => {
  const list = [stateForShot(shotIds[0], 1, '雾港全景', 'file-shared'), stateForShot(shotIds[1], 2, '灯塔第一次闪烁', 'file-second')];
  await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ shots: list }) });
});
await page.route('**/v1/projects/*/files/*/content', async (route) => {
  await route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
});
// Reload with the interceptors already installed: the earlier panel sweep cached the fixture's
// real (empty) shot list, and the query cache would otherwise serve it instead of the stub.
page.on('request', (request) => {
  const match = /\/files\/([^/]+)\/content$/.exec(new URL(request.url()).pathname);
  if (match !== null) fileRequests.set(match[1], (fileRequests.get(match[1]) ?? 0) + 1);
});
await page.setViewportSize({ width: 1440, height: 920 });
await page.reload({ waitUntil: 'networkidle' });
await page.waitForSelector('.modeswitch[aria-label="工作区面板"]');
await page.locator('.modeswitch[aria-label="工作区面板"] [role="tab"]:has-text("专业模式")').click();
await page.waitForSelector('.promonitorimg');
await page.waitForFunction(() => Array.from(document.querySelectorAll('.promonitorimg')).every((img) => img.complete && img.naturalWidth > 0));
check('monitor image decoded from the authenticated file route', (await page.locator('.promonitorimg').count()) >= 1 && fileRequests.get('file-shared') === 1, JSON.stringify([...fileRequests]));
await page.locator('.proshotrow:has-text("灯塔第一次闪烁")').click();
await page.waitForFunction(() => { const img = document.querySelector('.promonitorimg'); return img !== null && img.complete && img.naturalWidth > 0 && img.src.length > 0; });
await page.waitForFunction(() => document.querySelector('.promonitorhead')?.textContent?.includes('2 镜') === true, undefined, { timeout: 5000 });
check('second shot loads only its own file', fileRequests.get('file-second') === 1, JSON.stringify([...fileRequests]));
await page.locator('.proshotrow:has-text("雾港全景")').click();
await page.waitForTimeout(400);
check('returning to the first shot reuses the cached blob (no second request)', fileRequests.get('file-shared') === 1, JSON.stringify([...fileRequests]));
// Selecting the other candidate of the same shot points at the same fileId: still no new request.
await page.locator('.procand').nth(1).click();
await page.waitForTimeout(400);
check('switching candidate with the same fileId does not re-fetch', fileRequests.get('file-shared') === 1, JSON.stringify([...fileRequests]));
await page.screenshot({ path: shots + '/p401-pro-media-budget.png' });

const totalMedia = [...fileRequests.values()].reduce((a, b) => a + b, 0);
check('total media requests stay proportional to distinct files', totalMedia === 2, JSON.stringify([...fileRequests]));
check('browser console stayed clean', errors.length === 0, errors.join(' | '));

await browser.close();
process.stdout.write('ALL PASS (' + results.length + ' checks)\n');
