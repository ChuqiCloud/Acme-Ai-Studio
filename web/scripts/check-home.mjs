/**
 * Drives the P3-01 project home in a real browser: the three template entries, the import
 * wizard (project facts → script text → confirm), the resulting editable project, and the
 * activity records written by the import.
 */
import { chromium } from 'playwright-core';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const shots = here + '/../.shots';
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
await mkdir(shots, { recursive: true });
await page.goto(base, { waitUntil: 'networkidle' });
await page.fill('input[autocomplete="username"]', 'director');
await page.fill('input[type="password"]', 'director-pass-123');
await page.click('button[type="submit"]');
await page.waitForSelector('.shell');

// Open the project home from the studio top bar.
await page.click('text=项目首页');
await page.waitForSelector('.home');
check('home shows three template entries', (await page.locator('.tplcard').count()) === 3);
check('template entries name all three kinds', (await page.locator('.templates').innerText()).includes('漫剧') && (await page.locator('.templates').innerText()).includes('短剧') && (await page.locator('.templates').innerText()).includes('宣传片'));
await page.screenshot({ path: shots + '/p301-01-home.png' });

// Template entry → import wizard.
const projectName = '导入测试 ' + Date.now().toString(36);
await page.locator('.tplcard', { hasText: '宣传片' }).locator('button.solid').click();
await page.waitForSelector('.wizard');
check('template entry opens the import wizard with that template', (await page.locator('.wizard').innerText()).includes('宣传片'));
await page.fill('.wizard input[placeholder^="例如"]', projectName);
await page.fill('.wizard input[inputmode="decimal"]', '120.00');
await page.click('.wizard button:has-text("下一步：导入剧本")');
await page.waitForSelector('.wizard .scriptbox');
await page.fill('.wizard .scriptbox', '清晨的码头，雾还没散。\n\n阿遥拖着行李走上栈桥。\n\n远处的灯塔闪了一下。');
check('wizard parsed the pasted script into three paragraphs', (await page.locator('.scriptpreview').innerText()).includes('3 段'));
await page.screenshot({ path: shots + '/p301-02-wizard-script.png' });
await page.click('.wizard button:has-text("下一步：确认")');
await page.waitForSelector('.wizard .summary');
check('confirmation summarises the import', (await page.locator('.wizard .summary').innerText()).includes('3 段'));
await page.click('.wizard button:has-text("创建项目并导入")');
await page.waitForSelector('.workspace .chat', { timeout: 20000 });
await page.waitForFunction((name) => document.querySelector('.topbar')?.textContent?.includes(name) === true, projectName, { timeout: 15000 });
check('studio opens on the newly imported project', (await page.locator('.topbar').innerText()).includes(projectName));
check('import notice confirms script and project', (await page.locator('.notice').innerText()).includes('已导入 3 段剧本'));
await page.screenshot({ path: shots + '/p301-03-imported.png' });

// Back to the home page: the project is listed and its activity log records the import.
await page.click('text=项目首页');
await page.waitForSelector('.home');
await page.locator('.projectcard', { hasText: projectName }).locator('.pselect').click();
await page.waitForSelector('.activity .eventlist li');
const activity = await page.locator('.activity').innerText();
check('activity lists the script revision from the import', activity.includes('保存剧本修订') && activity.includes('第 1 版 · 3 段'), activity.slice(0, 200));
check('activity lists project creation and template', activity.includes('创建项目') && activity.includes('宣传片'), activity.slice(0, 200));
await page.screenshot({ path: shots + '/p301-04-activity.png' });

// Reload keeps the project in the list.
await page.reload({ waitUntil: 'networkidle' });
await page.waitForSelector('.shell');
if ((await page.locator('.home').count()) === 0) { await page.click('text=项目首页'); await page.waitForSelector('.home'); }
check('reload still lists the imported project', (await page.locator('.projectcards').innerText()).includes(projectName));

// Narrow viewport: no horizontal overflow.
await page.setViewportSize({ width: 390, height: 844 });
await page.waitForTimeout(300);
const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
check('390px home has no horizontal overflow', overflow <= 1, String(overflow));
check('browser console stayed clean', errors.length === 0, errors.join(' | '));
await browser.close();
process.stdout.write('ALL PASS (' + results.length + ' checks)\n');
