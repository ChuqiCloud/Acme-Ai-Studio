/**
 * Drives the built studio in a real browser against the preview API and asserts the normal-mode
 * flow from the task: sign in, chat, receive a plan and a quote, narrow the range after an
 * over-budget refusal, re-price, and confirm the whole batch once.
 *
 * It prints a short PASS/FAIL line per step and exits non-zero on the first failure. Screenshots
 * are written next to this script so the layout can be inspected at desktop and mobile widths.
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

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  process.stdout.write((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail) + '\n');
  if (!ok) throw new Error('step failed: ' + name + ' ' + detail);
}

const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
page.setDefaultTimeout(15000);
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (message) => {
  if (message.type() !== 'error') return;
  // The over-budget refusal is a deliberate 422 whose envelope the card renders, so the browser's
  // generic "Failed to load resource" line is expected noise rather than an app error.
  if (message.text().includes('Failed to load resource')) return;
  errors.push(message.text());
});

await mkdir(shots, { recursive: true });
await page.goto(base, { waitUntil: 'networkidle' });
await page.screenshot({ path: shots + '/01-login.png' });
check('login screen renders', await page.locator('.authcard').isVisible());

// Log in through the API first so the fixture project can be created for this run, then sign in
// through the UI: the browser flow itself must not depend on the fixture helper.
const loginResponse = await fetch(apiBase + '/v1/auth/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: 'director', password: 'director-pass-123' }),
});
if (!loginResponse.ok) throw new Error('director login failed: ' + loginResponse.status);
const director = await loginResponse.json();
const fixture = await createFixture(director.token);
process.stdout.write('fixture project ' + fixture.projectId + ' with ' + fixture.shotIds.length + ' shots\n');

await page.fill('input[autocomplete="username"]', 'director');
await page.fill('input[type="password"]', 'director-pass-123');
await page.click('button[type="submit"]');
await page.waitForSelector('.shell');
await page.waitForSelector('.composer textarea');
check('shell and composer render after login', await page.locator('.composer textarea').isVisible());

await page.fill('.composer textarea', '把这一集做成雨夜的雾港，先出分镜再出试拍');
await page.click('.composer button.solid');
await page.waitForSelector('.plan', { timeout: 20000 });
await page.waitForSelector('.bubble.assistant', { timeout: 20000 });
const reply = await page.locator('.bubble.assistant').last().innerText();
check('agent turn produced a plan and a message', reply.includes('报价卡'), reply);
await page.screenshot({ path: shots + '/02-plan.png' });

// Bring the plan's skill list into the quote card, then price the whole shot scope.
await page.click('text=带入报价清单');
check('plan skills populated the quote picker', (await page.locator('.skill.on').count()) === 6);
await page.click('text=生成报价');
await page.waitForSelector('.quoteview, .failure', { timeout: 20000 });
await page.screenshot({ path: shots + '/03-quote.png' });

const quoted = await page.locator('.quoteview').isVisible();
if (!quoted) {
  const failure = await page.locator('.failure').innerText();
  process.stdout.write('quote refused: ' + failure.slice(0, 300) + '\n');
}
check('a quote or a budget refusal is shown', quoted || (await page.locator('.failure').isVisible()));

// If the first quote fit the budget, lower the budget through the store's scenario is not possible,
// so the preview seeds a small budget to force the narrowing path. Either way the next step must
// leave a frozen quote on screen.
if (!quoted) {
  const narrow = page.locator('.failure button.solid');
  check('over-budget refusal offers a narrower range', (await narrow.count()) === 1);
  await narrow.click();
  await page.waitForSelector('.quoteview', { timeout: 20000 });
  check('narrowed range re-priced into a quote', await page.locator('.quoteview').isVisible());
  await page.screenshot({ path: shots + '/04-narrowed.png' });
}

const total = await page.locator('.quoteview header b').first().innerText();
check('quote shows a concrete total', /^¥\d+\.\d{2}$/.test(total.trim()), total);

// Re-quote from the frozen selection: a new quote supersedes the old one and stays confirmable.
await page.click('text=按当前单价重新报价');
await page.waitForSelector('.quoteview', { timeout: 20000 });
await page.waitForFunction(() => document.body.innerText.includes('已重新报价'), undefined, { timeout: 20000 });
check('re-quote keeps a confirmable quote', (await page.locator('.confirmbar button.solid').count()) === 1);
await page.screenshot({ path: shots + '/05-requoted.png' });

// Changing the selection after a quote makes it stale: the confirm button locks until a re-price.
const shotBoxes = page.locator('.shotpick input[type="checkbox"]');
const firstBox = shotBoxes.first();
await firstBox.click();
await page.waitForFunction(() => document.body.innerText.includes('选择已改动，需重新报价'), undefined, { timeout: 5000 });
check('changing the range locks confirmation of the stale quote', await page.locator('.confirmbar button.solid').isDisabled());
await firstBox.click();
await page.waitForFunction(() => !document.body.innerText.includes('选择已改动，需重新报价'), undefined, { timeout: 5000 });
check('restoring the selection unlocks confirmation', await page.locator('.confirmbar button.solid').isEnabled());

// One confirmation for the whole batch; no per-node approval prompt may appear afterwards.
await page.click('.confirmbar button.solid');
await page.waitForSelector('.batch .nodes .node', { timeout: 30000 });
await page.waitForFunction(() => document.body.innerText.includes('整批已确认'), undefined, { timeout: 20000 });
check('confirmation produced a batch with nodes', (await page.locator('.batch .node').count()) > 0);
check('no second per-node confirmation appears', (await page.locator('text=确认整批').count()) === 1);
await page.screenshot({ path: shots + '/06-batch.png' });

// Reload keeps history and shows the batch again.
await page.reload({ waitUntil: 'networkidle' });
await page.waitForSelector('.shell');
const history = await page.locator('.chatlog').innerText();
check('chat history survives reload', history.includes('雾港'), history.slice(0, 200));
await page.screenshot({ path: shots + '/07-reload.png' });

// Narrow viewport: no horizontal overflow.
await page.setViewportSize({ width: 390, height: 844 });
await page.waitForTimeout(300);
const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
check('390px viewport has no horizontal overflow', overflow <= 1, String(overflow));
check('browser console stayed clean', errors.length === 0, errors.join(' | '));
await browser.close();
process.stdout.write('ALL PASS (' + results.length + ' checks)\n');
