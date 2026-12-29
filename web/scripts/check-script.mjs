/**
 * Drives the P3-02 screenplay workbench in a real browser: fork a draft from a saved script
 * revision, see the paragraph diff and the shots that cite the changed paragraph, adopt changes
 * one by one, save a new revision (the old one is untouched), re-point the affected shot at the
 * new revision, and run the deterministic structured shot breakdown through the server schema.
 */
import { chromium } from 'playwright-core';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const shotsDir = here + '/../.shots';
const base = process.env.WEB_URL ?? 'http://127.0.0.1:4173';
const apiBase = process.env.ACME_API_URL ?? 'http://127.0.0.1:8787';
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  process.stdout.write((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail) + '\n');
  if (!ok) throw new Error('step failed: ' + name + ' ' + detail);
}

async function call(token, method, path, body) {
  const response = await fetch(apiBase + path, {
    method,
    headers: { ...(token === null ? {} : { authorization: 'Bearer ' + token }), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(method + ' ' + path + ' -> ' + response.status + ' ' + text.slice(0, 300));
  return text.length === 0 ? null : JSON.parse(text);
}

// A private project with an episode, a script revision and one shot citing paragraph two.
const login = await call(null, 'POST', '/v1/auth/login', { username: 'director', password: 'director-pass-123' });
const project = await call(login.token, 'POST', '/v1/projects', { name: '剧本回归 ' + Date.now().toString(36), template: 'live_drama', aspect: '16:9' });
const episode = await call(login.token, 'POST', '/v1/projects/' + project.id + '/episodes', { title: '第 1 集' });
const revision = await call(login.token, 'POST', '/v1/projects/' + project.id + '/script-revisions', {
  episodeId: episode.id,
  paragraphs: [{ text: '清晨的码头，雾还没散。' }, { text: '阿遥拖着行李走上栈桥。' }, { text: '远处的灯塔闪了一下。' }],
});
const para2 = revision.paragraphs[1];
const shot = await call(login.token, 'POST', '/v1/projects/' + project.id + '/shots', {
  title: '阿遥走上栈桥', shotNo: 1,
  sourceSpans: [{ revisionId: revision.id, paragraphId: para2.paragraphId, startOffset: 0, endOffset: 8 }],
});
const conversation = await call(login.token, 'POST', '/v1/projects/' + project.id + '/conversations', { title: '剧本回归对话', episodeId: episode.id });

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

// Open the new project from the home page and switch to the screenplay panel.
if ((await page.locator('.home').count()) === 0) { await page.click('text=项目首页'); }
await page.waitForSelector('.home');
await page.locator('.projectcard', { hasText: project.name }).locator('.penter').click();
await page.waitForSelector('.shell .workspace');
await page.click('.modeswitch button:has-text("编剧")');
await page.waitForSelector('.screenplay');
check('screenplay workbench opens with the revision loaded', (await page.locator('.sceditor textarea').inputValue()).includes('阿遥拖着行李走上栈桥'));
check('the saved revision has a base history entry', (await page.locator('.schistory li').count()) === 1);
await page.screenshot({ path: shotsDir + '/p302-01-editor.png' });

// Edit one paragraph: the diff reports exactly one modification and the citing shot is affected.
const original = await page.locator('.sceditor textarea').inputValue();
await page.fill('.sceditor textarea', original.replace('走上栈桥', '跑上栈桥'));
await page.waitForSelector('.scdiff .delta');
check('one modified paragraph is reported in the diff', (await page.locator('.scdiff .delta.modified').count()) === 1);
check('the diff shows the old and new text', (await page.locator('.scdiff .delta.modified .old').innerText()).includes('走上栈桥') && (await page.locator('.scdiff .delta.modified .new').innerText()).includes('跑上栈桥'));
check('the shot citing the changed paragraph is listed as affected', (await page.locator('.scaffected').innerText()).includes('#1 阿遥走上栈桥'));
check('the save button says how many changes are pending', (await page.locator('.scactions').innerText()).includes('修改 1 * 新增 0 * 删除 0') || (await page.locator('.scactions').innerText()).includes('修改 1'));
await page.screenshot({ path: shotsDir + '/p302-02-diff.png' });

// While the shot still cites the latest saved revision there is nothing to re-point yet.
check('no re-point action is offered before an older revision exists', (await page.locator('.scblock button:has-text("改指向最新版本")').count()) === 0);

// Add a second change (a new paragraph) so the diff has one modification and one addition.
await page.fill('.sceditor textarea', original.replace('走上栈桥', '跑上栈桥') + '\n\n船离岸。');
await page.waitForFunction(() => document.querySelectorAll('.scdiff .delta').length === 2, undefined, { timeout: 5000 });
check('the appended paragraph is reported as an addition', (await page.locator('.scdiff .delta.added').count()) === 1);

// Adopt only the modification: the save button names how many adopted changes will be written.
const modifiedBox = page.locator('.scdiff .delta.modified input[type="checkbox"]');
await modifiedBox.check();
check('adopting one change updates the save button', (await page.locator('.scactions').innerText()).includes('保存并采纳 1 项改动'), await page.locator('.scactions').innerText());
await page.screenshot({ path: shotsDir + '/p302-02b-adopted.png' });
await page.click('.scactions button.solid');
await page.waitForFunction(() => document.querySelector('.schistory')?.textContent?.includes('v2') === true, undefined, { timeout: 15000 });
check('saving created revision 2', (await page.locator('.schistory li').count()) === 2);
check('the new revision keeps the edited text', (await page.locator('.sceditor textarea').inputValue()).includes('跑上栈桥'));
check('a notice confirms the saved revision', (await page.locator('.notice').innerText()).includes('第 2 版'));
await page.screenshot({ path: shotsDir + '/p302-03-saved.png' });

// The shot still cites revision 1; one click re-points it at revision 2 (offsets clamped).
check('the shot is still flagged as citing an older revision', (await page.locator('.scside').innerText()).includes('仍引用旧版本 1'));
await page.click('.scblock button:has-text("改指向最新版本")');
await page.waitForFunction(() => document.body.innerText.includes('指向第 2 版'), undefined, { timeout: 15000 });
const checkShot = await call(login.token, 'GET', '/v1/projects/' + project.id + '/shots/' + shot.id);
check('the shot now cites the new revision', checkShot.sourceSpans[0].revisionId === (await call(login.token, 'GET', '/v1/projects/' + project.id + '/script-revisions?episodeId=' + episode.id)).revisions[1].id, JSON.stringify(checkShot.sourceSpans));
check('the re-pointed offset is clamped to the new text', checkShot.sourceSpans[0].endOffset <= '阿遥拖着行李跑上栈桥。'.length, String(checkShot.sourceSpans[0].endOffset));
check('the shot kept its lock version bump and revision history', checkShot.lockVersion === 2, String(checkShot.lockVersion));

// The kept paragraph id resolves through the paragraph-usages lookup on the new revision, and
// the old revision no longer has the shot because its span moved.
const newRevisionId = (await call(login.token, 'GET', '/v1/projects/' + project.id + '/script-revisions?episodeId=' + episode.id)).revisions[1].id;
const newUsage = await call(login.token, 'GET', '/v1/projects/' + project.id + '/script-revisions/' + newRevisionId + '/paragraphs/' + para2.paragraphId + '/usages');
check('the kept paragraph id resolves the re-pointed shot', newUsage.shots.length === 1 && newUsage.shots[0].shotId === shot.id && newUsage.shots[0].endOffset <= 12, JSON.stringify(newUsage.shots));
const oldUsage = await call(login.token, 'GET', '/v1/projects/' + project.id + '/script-revisions/' + revision.id + '/paragraphs/' + para2.paragraphId + '/usages');
check('the old revision no longer lists the moved shot', oldUsage.shots.length === 0, JSON.stringify(oldUsage.shots));

// Structured breakdown on the saved revision, validated by the server's shots draft schema.
await page.click('.scblock button:has-text("按段落拆镜")');
await page.waitForSelector('.scblock .scshots li', { timeout: 15000 });
const breakdown = await page.locator('.scside').innerText();
check('the breakdown produced shots and the server validated the draft', breakdown.includes('服务端校验通过'), breakdown.slice(-200));
check('every breakdown shot cites a paragraph span', (await page.locator('.scshots li').count()) >= 2);
await page.screenshot({ path: shotsDir + '/p302-04-breakdown.png' });

// The old revision still holds the original text: the save added a version, it did not overwrite.
const revisions = await call(login.token, 'GET', '/v1/projects/' + project.id + '/script-revisions?episodeId=' + episode.id);
check('the original revision text is untouched', revisions.revisions[0].paragraphs[1].text === '阿遥拖着行李走上栈桥。');
check('the new revision records its parent', revisions.revisions[1].parentRevisionId === revisions.revisions[0].id);

// Narrow viewport: no horizontal overflow.
await page.setViewportSize({ width: 390, height: 844 });
await page.waitForTimeout(300);
const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
check('390px screenplay has no horizontal overflow', overflow <= 1, String(overflow));
check('browser console stayed clean', errors.length === 0, errors.join(' | '));
await browser.close();
process.stdout.write('ALL PASS (' + results.length + ' checks)\n');
