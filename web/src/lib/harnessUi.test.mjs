import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, symlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const webRoot = fileURLToPath(new URL('../../', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'harness-ui-test-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

mkdirSync(join(dir, 'node_modules'), { recursive: true });
for (const pkg of ['react', 'react-dom', 'scheduler']) {
  try {
    symlinkSync(join(webRoot, 'node_modules', pkg), join(dir, 'node_modules', pkg), process.platform === 'win32' ? 'junction' : 'dir');
  } catch { /* already present */ }
}

const toPosix = (p) => p.replace(/\\/g, '/');
const entry = join(dir, 'entry.ts');
writeFileSync(entry, [
  "export { Markdown } from '" + toPosix(join(webRoot, 'src/components/Markdown.tsx')) + "';",
  "export { ScreenplayFlowCard } from '" + toPosix(join(webRoot, 'src/components/ScreenplayFlowCard.tsx')) + "';",
].join('\n'), 'utf8');
const outFile = join(dir, 'bundle.mjs');
await build({
  entryPoints: [entry], bundle: true, platform: 'node', format: 'esm',
  external: ['react', 'react-dom', '@tanstack/react-query'], outfile: outFile, logLevel: 'silent',
});
const mod = await import(pathToFileURL(outFile).href);

test('Markdown renders headings, tables, lists, fenced code and inline formatting as safe HTML', () => {
  const md = [
    '# 第一集剧本方案',
    '',
    '这是一场 **悬疑短剧**，包含 *雨夜* 和 `inlineCode` 与 ~~删除线~~。',
    '',
    '- 角色 A',
    '  - 子项 1',
    '  - 子项 2',
    '- 角色 B',
    '',
    '1. 第一步写剧本',
    '2. 第二步拆镜',
    '',
    '| 镜头 | 景别 | 时长 |',
    '| --- | --- | --- |',
    '| 1 | 全景 | 4s |',
    '',
    '> 引用台词：雨夜见。',
    '',
    '```ts',
    'const x = 1 < 2;',
    '```',
    '',
    '[正常链接](https://example.com/docs) [脚本链接](javascript:alert(1))',
  ].join('\n');
  const html = renderToStaticMarkup(createElement(mod.Markdown, { content: md }));
  assert.ok(html.includes('<h1'));
  assert.ok(html.includes('<strong>悬疑短剧</strong>'));
  assert.ok(html.includes('<code>inlineCode</code>'));
  assert.ok(html.includes('<ul') && html.includes('<ol'));
  assert.ok(html.includes('<table>') && html.includes('>景别</th>'));
  assert.ok(html.includes('<blockquote'));
  assert.ok(html.includes('const x = 1 &lt; 2;'));
  assert.ok(html.includes('href="https://example.com/docs"'));
  assert.ok(!html.includes('href="javascript:'));
});

test('Markdown never uses dangerouslySetInnerHTML and escapes raw HTML script / event handler payloads', () => {
  const src = readFileSync(join(webRoot, 'src/components/Markdown.tsx'), 'utf8');
  assert.ok(!src.includes('dangerouslySetInnerHTML='));
  const evil = '<script>window.__pwned=1</script><img src=x onerror="window.__pwned=2">\n\n[click](javascript:window.__pwned=3)';
  const html = renderToStaticMarkup(createElement(mod.Markdown, { content: evil }));
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(!html.includes('href="javascript:'));
});

test('ScreenplayFlowCard SSR renders stage pipeline, screenplay formatting, storyboard shots, and action buttons', () => {
  const card = {
    type: 'screenplay_flow', version: 1, projectId: 'p1',
    episode: { episodeId: 'e1', episodeNo: 1, title: '第一集' },
    stages: [
      { key: 'script', label: '剧本', done: true, current: false, detail: '第 1 版 · 3 段' },
      { key: 'breakdown', label: '拆镜', done: true, current: false, detail: '2 个分镜' },
      { key: 'assets', label: '角色与场景', done: true, current: false, detail: '1 个设定资产' },
      { key: 'keyframes', label: '首帧', done: false, current: true, detail: '待生成首帧' },
      { key: 'video', label: '视频镜头', done: false, current: false, detail: '待生成视频' },
      { key: 'cut', label: '粗剪', done: false, current: false, detail: '尚未粗剪' },
      { key: 'export', label: '导出', done: false, current: false, detail: '待导出' },
    ],
    script: { revisionId: 'rev-1', revisionNo: 1, title: '雨夜', paragraphCount: 3, paragraphs: [
      { ordinal: 1, kind: 'scene_heading', text: '1. 内景 咖啡馆 · 夜' },
      { ordinal: 2, kind: 'dialogue', speaker: '阿遥', text: '你来了。' },
      { ordinal: 3, kind: 'action', text: '雨声渐密。' },
    ] },
    totalShotCount: 2,
    shots: [
      { shotId: 's1', shotNo: 1, title: '全景咖啡馆', description: '雨夜外景', shotSize: '全景', cameraMove: '推', durationSeconds: 4, status: 'draft', assetNames: ['阿遥'], keyframeFileId: null, videoFileId: null },
      { shotId: 's2', shotNo: 2, title: '特写', description: '眼神特写', shotSize: '特写', cameraMove: '固定', durationSeconds: 3, status: 'ready', assetNames: [], keyframeFileId: null, videoFileId: null },
    ],
    assets: [{ assetId: 'a1', kind: 'character', name: '阿遥', description: '侦探', coverFileId: null }],
    cut: null, renders: [],
  };
  const html = renderToStaticMarkup(createElement(mod.ScreenplayFlowCard, { card, projectId: 'p1', onQuickPrompt: () => {} }));
  assert.ok(html.includes('sf-card'));
  assert.ok(html.includes('剧本') && html.includes('拆镜') && html.includes('首帧') && html.includes('导出'));
  assert.ok(html.includes('1. 内景 咖啡馆 · 夜'));
  assert.ok(html.includes('阿遥') && html.includes('你来了。'));
  assert.ok(html.includes('全景咖啡馆'));
  assert.ok(html.includes('sf-next-btn'));
});
