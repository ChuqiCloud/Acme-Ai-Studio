import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseBingHtml, parseBingRss, unwrapBingUrl, webFetchPage } from '../dist/domain/web-tools.js';
import { listWorkspaceDirectory, readWorkspaceFile, writeWorkspaceFile, assertValidWorkspaceRoot, resolveWorkspacePath } from '../dist/domain/project-fs.js';

test('unwrapBingUrl decodes Bing /ck/a u=a1 base64url links to real URLs', () => {
  const target = 'https://baike.baidu.com/item/%E4%BA%BA%E5%B7%A5/4377695';
  const b64 = Buffer.from(target, 'utf8').toString('base64url');
  const wrapped = 'https://www.bing.com/ck/a?!&&p=abc&u=a1' + b64 + '&ntb=1';
  assert.equal(unwrapBingUrl(wrapped.replace(/&/g, '&amp;')), target);
  assert.equal(unwrapBingUrl('https://example.com/a'), 'https://example.com/a');
});

test('parseBingHtml extracts titles, real URLs and snippets from b_algo blocks', () => {
  const html = '<html><body><li class="b_algo"><h2 class=""><a target="_blank" href="https://www.bing.com/ck/a?u=a1' + Buffer.from('https://example.org/post1', 'utf8').toString('base64url') + '">标题&lt;一&gt;</a></h2><div class="b_caption"><p class="b_lineclamp2">这是摘要 &amp; 说明。</p></div></li></body></html>';
  const items = parseBingHtml(html, 5);
  assert.equal(items.length, 1);
  assert.equal(items[0].url, 'https://example.org/post1');
  assert.ok(items[0].title.includes('标题'));
  assert.ok(items[0].snippet.includes('摘要'));
});

test('parseBingRss parses RSS items as fallback', () => {
  const xml = '<?xml version="1.0"?><rss><channel><item><title>Hello</title><link>https://example.com</link><description>World</description></item></channel></rss>';
  const items = parseBingRss(xml);
  assert.equal(items.length, 1);
  assert.equal(items[0].engine, 'bing_rss');
});

test('webFetchPage blocks loopback and private IP targets (SSRF guard)', async () => {
  await assert.rejects(() => webFetchPage('http://127.0.0.1:8787/health'), /本机|内网/);
  await assert.rejects(() => webFetchPage('http://localhost:3000/'), /本机|内网/);
  await assert.rejects(() => webFetchPage('http://192.168.1.1/'), /内网/);
  await assert.rejects(() => webFetchPage('file:///C:/Windows/win.ini'), /只允许/);
});

test('project-fs enforces workspace root boundary, rejects .. escape and symlink escape, reads and writes text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acme-ws-'));
  const outside = await mkdtemp(join(tmpdir(), 'acme-out-'));
  try {
    await writeFile(join(outside, 'secret.txt'), 'OUTSIDE_SECRET', 'utf8');
    await writeFile(join(dir, 'script.md'), '第一集：深夜归家', 'utf8');
    await mkdir(join(dir, '素材'), { recursive: true });

    assert.throws(() => assertValidWorkspaceRoot(process.platform === 'win32' ? 'D:\\' : '/'), /根目录/);
    await assert.rejects(() => readWorkspaceFile(dir, '../' + outside.split(/[\\/]/).pop() + '/secret.txt'), /超出项目授权目录/);
    await assert.rejects(() => writeWorkspaceFile(dir, '../../evil.txt', 'bad'), /超出项目授权目录/);

    try {
      await symlink(outside, join(dir, 'link-out'), 'junction');
      await assert.rejects(() => readWorkspaceFile(dir, 'link-out/secret.txt'), /符号链接|超出项目授权目录/);
    } catch (e) {
      if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
    }

    const read = await readWorkspaceFile(dir, 'script.md');
    assert.match(read.text, /深夜归家/);

    const written = await writeWorkspaceFile(dir, '输出/第1集.txt', '成片文案');
    assert.equal(written.path, '输出/第1集.txt');
    const again = await readWorkspaceFile(dir, '输出/第1集.txt');
    assert.equal(again.text, '成片文案');

    const listed = await listWorkspaceDirectory(dir, '');
    assert.ok(listed.entries.some((e) => e.name === '素材' && e.isDir));
    assert.ok(listed.entries.some((e) => e.name === 'script.md' && !e.isDir));
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
