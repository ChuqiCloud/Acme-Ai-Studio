/**
 * Drives the P3-03 asset library in a real browser: create a character asset with its first look
 * revision from the asset panel, see it listed with no shot citing it yet, restrict it to
 * internal use, revoke its licence, restore it, finalize a new look revision, and confirm that
 * every decision appended a ledger row (the earlier rows stayed untouched) and that the server
 * keeps the effective licence and the final generation.
 */
import { chromium } from 'playwright-core';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const shotsDir = here + '/../.shots';
const base = process.env.WEB_URL ?? 'http://127.0.0.1:4173';
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  process.stdout.write((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail) + '\n');
  if (!ok) throw new Error('step failed: ' + name + ' ' + detail);
}

const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
page.setDefaultTimeout(15000);
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (message) => { if (message.type() === 'error' && !message.text().includes('Failed to load resource')) errors.push(message.text()); });
await mkdir(shotsDir, { recursive: true });
await page.goto(base, { waitUntil: 'networkidle' });
await page.fill('input[autocomplete="username"]', 'director');
await page.fill('input[type="password"]', 'director-pass-123');
await page.click('button[type="submit"]');
await page.waitForSelector('.shell');

// The fresh preview has no projects: the quick form creates one and enters the studio directly.
if ((await page.locator('.quickstart').count()) === 0) { await page.click('text=项目首页'); }
await page.waitForSelector('.quickstart');
const projectName = '资产库回归 ' + Date.now().toString(36);
await page.fill('.quickstart input', projectName);
await page.click('.quickstart button.solid');
await page.waitForSelector('.shell .workspace');

// Open the asset library panel from the top bar mode switch.
await page.click('.modeswitch button:has-text("资产")');
await page.waitForSelector('.assetlib');
check('asset library opens empty for a fresh project', (await page.locator('.assetlib .empty').count()) > 0);

// Create a character asset with its first look revision through the panel form.
await page.fill('.alnew input[placeholder="如：阿遥"]', '阿遥');
await page.fill('.alnew input[placeholder="如：橙色风衣"]', '橙色风衣');
await page.click('.alnew button.solid');
await page.waitForSelector('.assetlib .acard');
check('the created asset is listed', (await page.locator('.acard').innerText()).includes('阿遥'));
check('its first revision defaults to external_allowed + active', (await page.locator('.arevhead').innerText()).includes('可外发'), await page.locator('.arevhead').innerText());
check('the notice confirms the creation', (await page.locator('.notice').innerText()).includes('已新建角色资产'));
await page.screenshot({ path: shotsDir + '/p303-01-created.png' });

// Restrict to internal: a new licence row is appended (sequence 1) and the chip flips.
await page.click('.arev .arevactions button:has-text("改为仅限内部")');
await page.waitForFunction(() => document.querySelector('.arevhead')?.textContent?.includes('仅限内部') === true, undefined, { timeout: 10000 });
check('restricting to internal flips the licence chip', (await page.locator('.arevhead').innerText()).includes('仅限内部'));
check('the licence history now holds one row', (await page.locator('.alhistory li').count()) === 1);
check('the single row is the effective internal_only licence', (await page.locator('.alhistory li').innerText()).includes('仅限内部 · 有效') && (await page.locator('.alhistory li').innerText()).includes('当前生效'));
await page.screenshot({ path: shotsDir + '/p303-02-internal.png' });

// Revoke: the second row is effective, the first stays in history untouched.
await page.click('.arev .arevactions button:has-text("撤销许可")');
await page.waitForFunction(() => document.querySelector('.arevhead')?.textContent?.includes('许可已撤销') === true, undefined, { timeout: 10000 });
check('revoking marks the revision as revoked', (await page.locator('.arevhead').innerText()).includes('许可已撤销'));
check('both licence rows are kept', (await page.locator('.alhistory li').count()) === 2);
check('the latest row is the effective revoked licence', (await page.locator('.alhistory li.on').innerText()).includes('已撤销'));
await page.screenshot({ path: shotsDir + '/p303-03-revoked.png' });

// Restore the licence: a third row keeping the scope it had (internal_only); earlier rows remain.
await page.click('.arev .arevactions button:has-text("恢复授权")');
await page.waitForFunction(() => document.querySelector('.arevhead')?.textContent?.includes('仅限内部') === true && document.querySelector('.arevhead')?.textContent?.includes('许可已撤销') === false, undefined, { timeout: 10000 });
check('restoring appends a third licence row', (await page.locator('.alhistory li').count()) === 3);
check('the effective row is active again with the internal-only scope', (await page.locator('.alhistory li.on').innerText()).includes('仅限内部 · 有效'));
check('the first row is still the original internal_only decision', (await page.locator('.alhistory li').last().innerText()).includes('第 1 次') && (await page.locator('.alhistory li').last().innerText()).includes('仅限内部 · 有效'), await page.locator('.alhistory li').last().innerText());

// Allow external again: a fourth row flips the scope back.
await page.click('.arev .arevactions button:has-text("允许外发")');
await page.waitForFunction(() => document.querySelector('.arevhead')?.textContent?.includes('可外发') === true && document.querySelector('.arevhead')?.textContent?.includes('仅限内部') === false, undefined, { timeout: 10000 });
check('allowing external appends a fourth licence row', (await page.locator('.alhistory li').count()) === 4);

// Append a second look revision, then finalize it.
const revName = '雨夜斗篷';
await page.fill('.alappend input', revName);
await page.click('.alappend button');
await page.waitForFunction(() => document.querySelectorAll('.arev').length === 2, undefined, { timeout: 10000 });
check('appending a revision adds a second immutable look version', (await page.locator('.arev').count()) === 2);
const secondRev = page.locator('.arev').nth(1);
check('the new revision starts on the default licence', (await secondRev.locator('.arevhead').innerText()).includes('可外发'));
await secondRev.locator('.arevactions button:has-text("定为定稿")').click();
await page.waitForFunction(() => Array.from(document.querySelectorAll('.arevhead')).some((node) => node.textContent?.includes('定稿') === true), undefined, { timeout: 10000 });
check('the finalized revision shows the final badge', (await page.locator('.arev').nth(1).locator('.arevhead').innerText()).includes('定稿'));
check('the finalization record lists generation 1', (await page.locator('.alhistory').last().locator('li').count()) === 1 && (await page.locator('.alhistory').last().innerText()).includes('第 1 代定稿'));
check('the side panel names the final revision', (await page.locator('.scside .scblockhead').first().innerText()).includes('定稿 v2'), await page.locator('.scside .scblockhead').first().innerText());
await page.screenshot({ path: shotsDir + '/p303-04-finalized.png' });

// Re-query the server: the browser view matches the persisted ledgers, and no earlier row moved.
const token = await page.evaluate(() => window.localStorage.getItem('acme.studio.token'));
const projectId = await page.evaluate(async () => {
  const res = await fetch('/v1/projects', { headers: { authorization: 'Bearer ' + window.localStorage.getItem('acme.studio.token') } });
  const json = await res.json();
  return json.projects[0].id;
});
const govRes = await fetch(base + '/v1/projects/' + projectId + '/asset-governance', { headers: { authorization: 'Bearer ' + token } });
const govList = await govRes.json();
const summary = govList.assets[0];
const oneRes = await fetch(base + '/v1/projects/' + projectId + '/assets/' + summary.assetId + '/governance', { headers: { authorization: 'Bearer ' + token } });
const one = await oneRes.json();
check('server kept all four licence rows in order', one.licenses.length === 4 && one.licenses.map((row) => row.sequence).sort().join(',') === '1,2,3,4');
check('the first row still records internal_only (append-only)', one.licenses.find((row) => row.sequence === 1).scope === 'internal_only');
check('the effective licence is the last appended row', one.licenses.find((row) => row.effective).sequence === 4 && one.licenses.find((row) => row.effective).status === 'active' && one.licenses.find((row) => row.effective).scope === 'external_allowed');
check('the final revision is the second look version', one.finalRevisionId === one.revisions[1].revisionId && one.finalGeneration === 1);
check('the first revision is no longer final', one.revisions[0].isFinal === false && one.revisions[1].isFinal === true);

// A shot citing the finalized revision names its exact revision, not just the asset.
await page.click('.modeswitch button:has-text("对话")');
const created = await fetch(base + '/v1/projects/' + projectId + '/shots', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
  body: JSON.stringify({ title: '阿遥立在雨里', shotNo: 1, bindings: [{ assetRevisionId: one.revisions[1].revisionId, role: 'character' }] }),
});
check('a shot can bind the finalized revision', created.ok, String(created.status));
await page.click('.modeswitch button:has-text("资产")');
await page.waitForSelector('.assetlib');
await page.reload({ waitUntil: 'networkidle' });
await page.waitForSelector('.assetlib, .shell');
if ((await page.locator('.assetlib').count()) === 0) {
  await page.click('.modeswitch button:has-text("资产")');
  await page.waitForSelector('.assetlib');
}
await page.locator('.acard').first().waitFor();
check('the citing shot is listed on the revision it binds', (await page.locator('.arev').nth(1).innerText()).includes('#1 阿遥立在雨里'), await page.locator('.arev').nth(1).innerText());
check('the other revision still has no citing shot', (await page.locator('.arev').nth(0).innerText()).includes('没有被镜头引用'));
await page.screenshot({ path: shotsDir + '/p303-05-cited.png' });

// Reloading keeps the same persisted state (nothing was only local).
check('after reload the licence chips still match the server', (await page.locator('.arevhead').first().innerText()).includes('可外发') && (await page.locator('.arevhead').last().innerText()).includes('定稿') && (await page.locator('.arev').count()) === 2);
check('browser console stayed clean', errors.length === 0, errors.join(' | '));

// Narrow viewport: no horizontal overflow in the asset library.
await page.setViewportSize({ width: 390, height: 844 });
await page.waitForTimeout(300);
const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
check('390px asset library has no horizontal overflow', overflow <= 1, String(overflow));
await page.screenshot({ path: shotsDir + '/p303-06-mobile.png' });
await browser.close();
process.stdout.write('ALL PASS (' + results.length + ' checks)\n');
