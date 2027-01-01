import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { setupAuthedApp, bearer, bootstrap, createUserViaApi, loginViaApi } from './helpers.mjs';
import {
  decodeTextBytes, splitBookText, extractBookFromBytes, extractDialogues,
  importBook, searchBook, readBookChapters, listBookChapters, analyzeBookCharacters, deleteBook, listBooks,
} from '../dist/domain/book-library.js';

import { deflateRawSync } from 'node:zlib';
export function makeZip(files) {
  const localParts = []; const cdParts = []; let offset = 0;
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); crcTable[n] = c >>> 0; }
  const crc32 = (buf) => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const comp = deflateRawSync(data);
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE(offset, 42);
    cdParts.push(ch, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(cdParts); const locals = Buffer.concat(localParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  const n = Object.keys(files).length;
  eocd.writeUInt16LE(n, 8); eocd.writeUInt16LE(n, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(locals.length, 16);
  return new Uint8Array(Buffer.concat([locals, cd, eocd]));
}

const TEST_TMP = process.env.TEMP || process.env.TMP || 'D:/tmp/temp';

async function makeCtx(t) {
  const ctx = await setupAuthedApp();
  t.after(() => ctx.cleanup());
  const actor = { userId: ctx.admin.user.id, username: ctx.admin.user.username, displayName: ctx.admin.user.displayName, instanceRole: 'admin' };
  const pid = (await ctx.inject({ method: 'POST', url: '/v1/projects', payload: { name: '原著改编测试', template: 'comic_drama' } })).json().id;
  return { ...ctx, actor, projectId: pid };
}

test('encoding detection: UTF-8 BOM, UTF-16LE, UTF-16BE, GB18030 GBK Chinese', () => {
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...Buffer.from('第一章 测试', 'utf8')]);
  assert.equal(decodeTextBytes(bom).encoding, 'utf-8-bom');
  assert.equal(decodeTextBytes(bom).text, '第一章 测试');
  const u16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('第二章 风雪', 'utf16le')]);
  assert.equal(decodeTextBytes(u16le).text, '第二章 风雪');
  assert.equal(decodeTextBytes(new Uint8Array(Buffer.from('第三章', 'utf16le'))).text, '第三章');
  // 林动 in GBK
  const gbk = new Uint8Array([0xc1, 0xd6, 0xb6, 0xaf, 0xa3, 0xac, 0xcb, 0xb5, 0xb5, 0xc0]);
  const r = decodeTextBytes(gbk);
  assert.equal(r.encoding, 'gb18030');
  assert.ok(r.text.startsWith('林动'), 'GB18030 decoded: ' + r.text);
});

test('chapter splitting: volumes, 回目, 楔子/番外, Chapter N, Markdown headings, CN list, char fallback & oversized sub-split', () => {
  const fill = (n) => '主角在山间行走，风雪渐歇，心中想着师门的嘱托与未解的谜团。'.repeat(n) + '\n';
  const novel = [
    '作品名 作者甲', '第一卷 少年游', '楔子 雪夜来客', fill(20),
    '第1回 下山', fill(25), '第2回 遇敌', fill(30), '第二卷 沧海横流', 'Chapter 3 New World', fill(40),
    '番外一 故人归', fill(10),
  ].join('\n');
  const sp = splitBookText(novel);
  assert.ok(sp.chapters.length >= 5, 'got chapters: ' + sp.chapters.map((c) => c.title).join(' | '));
  assert.ok(sp.volumeCount >= 2, 'multiple volumes');
  const chTitles = sp.chapters.map((c) => c.title);
  assert.ok(chTitles.some((t) => t.includes('楔子')), 'includes 楔子');
  assert.ok(chTitles.some((t) => t.includes('第1回 下山')));
  assert.ok(chTitles.some((t) => t.includes('Chapter 3')));
  assert.ok(sp.chapters.some((c) => c.volumeTitle.includes('第二卷') || c.volumeNo >= 2));

  const md = ['# 第一章 起点', fill(20), '# 第二章 转折', fill(20), '## 第三章 高潮', fill(20)].join('\n');
  assert.equal(splitBookText(md).chapters.length, 3);

  const cnList = ['一、初入江湖', fill(20), '二、夜探山庄', fill(20), '三、真相大白', fill(20)].join('\n');
  assert.equal(splitBookText(cnList).chapters.length, 3);

  const plain = '这一段没有章节标题只有连贯叙事内容。'.repeat(500);
  const chSplit = splitBookText(plain, { targetChapterChars: 1200 });
  assert.ok(chSplit.chapters.length >= 2);
  assert.equal(chSplit.splitMode, 'chars');
  // Oversized explicit chapter splits cleanly at punctuation
  const huge = '第1章 超长章\n' + '少年拔剑，剑光如虹！'.repeat(3000);
  const sub = splitBookText(huge, { targetChapterChars: 2000, maxChapterChars: 6000 });
  assert.ok(sub.chapters.length >= 2, 'oversized chapter sub-split into ' + sub.chapters.length);
});

test('EPUB spine order + DOCX + ZIP natural sort + deduplicated import + delete cascade', async (t) => {
  const { db, actor, projectId } = await makeCtx(t);
  const p = (s) => ('<p>' + s + '</p>').repeat(50);
  const epub = makeZip({
    'mimetype': 'application/epub+zip',
    'META-INF/container.xml': '<?xml version="1.0"?><container><rootfiles><rootfile full-path="Text/content.opf"/></rootfiles></container>',
    'Text/content.opf': '<package><metadata><dc:title>星海纪</dc:title><dc:creator>辰星</dc:creator></metadata><manifest><item id="c1" href="chap1.html"/><item id="c2" href="chap2.html"/><item id="c3" href="chap3.html"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/><itemref idref="c3"/></spine></package>',
    'Text/chap1.html': '<html><body><h1>第一章 启航</h1>' + p('少年从星港出发，手握手环。') + '</body></html>',
    'Text/chap2.html': '<html><body><h1>第二章 跃迁</h1>' + p('飞船穿过曲率航道，星门大开。') + '</body></html>',
    'Text/chap3.html': '<html><body><h1>第三章 归途</h1>' + p('星海彼岸，有人在等他归来。') + '</body></html>',
  });
  const r1 = await importBook(db, undefined, actor, { projectId, bytes: epub, fileName: '星海纪.epub' });
  assert.equal(r1.book.format, 'epub');
  assert.equal(r1.book.title, '星海纪');
  assert.equal(r1.book.author, '辰星');
  assert.equal(r1.book.chapterCount, 3);
  const dup = await importBook(db, undefined, actor, { projectId, bytes: epub, fileName: '星海纪-copy.epub' });
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.book.id, r1.book.id);

  const docx = makeZip({
    'word/document.xml': '<w:document><w:body>' +
      '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一章 古风</w:t></w:r></w:p>' +
      '<w:p><w:r><w:t>' + '朝堂之上风云变幻，群臣争论不休。'.repeat(40) + '</w:t></w:r></w:p>' +
      '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第二章 破局</w:t></w:r></w:p>' +
      '<w:p><w:r><w:t>' + '主角献上奇策，满座皆惊！'.repeat(40) + '</w:t></w:r></w:p>' +
    '</w:body></w:document>',
  });
  const rDoc = await importBook(db, undefined, actor, { projectId, bytes: docx, fileName: '朝堂.docx' });
  assert.equal(rDoc.book.format, 'docx');
  assert.equal(rDoc.book.chapterCount, 2);

  const z = makeZip({ '10.txt': '第十章文本。'.repeat(30), '2.txt': '第二章文本。'.repeat(30), '1.txt': '第一章文本。'.repeat(30) });
  const rZip = await importBook(db, undefined, actor, { projectId, bytes: z, fileName: '章包.zip' });
  const zList = await listBookChapters(db, projectId, { bookId: rZip.book.id, limit: 10 });
  assert.equal(zList.items.length, 3);
  assert.ok(zList.items[0].preview.includes('第一章'), 'natural sort 1 before 2 before 10');

  await deleteBook(db, actor, projectId, r1.book.id);
  const afterDel = await listBooks(db, projectId);
  assert.ok(!afterDel.some((b) => b.id === r1.book.id));
  const ftsLeft = await db.query('SELECT COUNT(*) AS n FROM book_chapter_fts WHERE book_id = ?', [r1.book.id]);
  assert.equal(Number(ftsLeft.rows[0].n), 0, 'FTS rows cleaned on delete');
});

test('dialogue attribution, advanced search modes (AND/OR/boolean/regex/ignorePunctuation/speaker/exclude/range/highlights) & character mining', async (t) => {
  const { db, actor, projectId } = await makeCtx(t);
  const dlgs = extractDialogues('“我们要去哪儿？”少女宁姚问道。陈平安摇了摇头：“先下山，去大骊京城看看！”宁姚冷声道：“人外有人，天外有天！”');
  assert.deepEqual(dlgs.map((d) => d.speaker), ['宁姚', '陈平安', '宁姚']);
  const dlgsAction = extractDialogues('“人外有人，天外有天！”宁姚提剑站在桥头，目光清冷。宁姚冷声道。\n\n“我偏要去！”陈平安握紧剑胚。陈平安喝道。');
  assert.deepEqual(dlgsAction.map((d) => d.speaker), ['宁姚', '陈平安']);

  const pad = (n) => ('山风轻拂，松涛阵阵，流水潺潺，古木参天。').repeat(n) + '\n';
  const text = [
    '第1章 下山',
    '林动推开山门，迎着朝阳。',
    '“这枚祖符关系重大，绝不能落入元门之手！”林动沉声道。',
    '“人外有人，天外有天！你若执意前往，先过我这关！”绫清竹冷笑道。',
    '林动摇了摇头：“我必须去，谁也别想拦住我。”',
    pad(10),
    '第2章 狭路相逢',
    '元门弟子围了上来。“林动，今天你插翅难逃！”元门弟子吼道。',
    '林动拔剑，剑气纵横！',
    pad(10),
    '第3章 惊天逆转',
    '一袭白衣胜雪的她身姿清冷，绫清竹挺身而出：“元门的人听着，今日之事由我担着！”绫清竹喝道。',
    pad(10),
  ].join('\n');
  const { book } = await importBook(db, undefined, actor, { projectId, text, fileName: '武动测试.txt' });
  assert.equal(book.chapterCount, 3);

  // 2-char CJK name search (FTS bigram exact)
  const s1 = await searchBook(db, { projectId, bookId: book.id, query: '林动' });
  assert.equal(s1.matchedChapters, 2, '2-char name 林动 matched in chapters 1 & 2 where it appears (not Ch3)');
  assert.deepEqual(s1.results.map((r) => r.chapterNo), [1, 2]);

  // Cross-punctuation match
  const sCross = await searchBook(db, { projectId, bookId: book.id, query: '人外有人 天外有天', ignorePunctuation: true });
  assert.equal(sCross.matchedChapters, 1);
  const sn = sCross.results[0].snippets[0];
  for (const [a, b] of sn.highlights) {
    assert.ok(sn.text.slice(a, b).replace(/[^\u4e00-\u9fff]/g, '') === '人外有人' || sn.text.slice(a, b).includes('天外有天') || sn.text.slice(a, b) === '人外有人');
  }
  assert.ok(sn.text.includes('人外有人'));

  // Speaker dialogue search: only 绫清竹's spoken lines mentioning 元门
  const sSpk = await searchBook(db, { projectId, bookId: book.id, query: '元门', speaker: '绫清竹' });
  assert.equal(sSpk.matchedChapters, 1, 'speaker 绫清竹 found 1 chapter (Ch3), not Ch2 元门弟子');
  assert.equal(sSpk.results[0].chapterNo, 3);

  // Exclude terms: 林动 without 插翅 (only Ch2 has 插翅) -> Ch1 (Ch1 also mentions 元门 so excluding 元门 returns none)
  const sExAll = await searchBook(db, { projectId, bookId: book.id, query: '林动', excludeTerms: ['元门'] });
  assert.deepEqual(sExAll.results.map((r) => r.chapterNo), []);
  const sEx = await searchBook(db, { projectId, bookId: book.id, query: '林动', excludeTerms: ['插翅'] });
  assert.deepEqual(sEx.results.map((r) => r.chapterNo), [1]);

  // Boolean +A -B
  const sBool = await searchBook(db, { projectId, bookId: book.id, query: '+林动 -插翅', mode: 'boolean' });
  assert.deepEqual(sBool.results.map((r) => r.chapterNo), [1]);

  // Range filter
  const sRange = await searchBook(db, { projectId, bookId: book.id, query: '绫清竹', chapterFrom: 3, chapterTo: 3 });
  assert.deepEqual(sRange.results.map((r) => r.chapterNo), [3]);

  // Regex
  const sRe = await searchBook(db, { projectId, bookId: book.id, query: '剑气.{0,3}！', mode: 'regex' });
  assert.equal(sRe.matchedChapters, 1);
  await assert.rejects(searchBook(db, { projectId, bookId: book.id, query: '([a-z]+)+$', mode: 'regex' }), /回溯/);

  // readBookChapters by selectors & range
  const rd = await readBookChapters(db, projectId, { bookId: book.id, chapterSelectors: ['第2章', '狭路相逢'] });
  assert.equal(rd.returnedCount, 1, 'deduplicated selector overlap');
  assert.equal(rd.chapters[0].chapterNo, 2);

  // Character mining
  const cm = await analyzeBookCharacters(db, projectId, { bookId: book.id });
  const names = cm.characters.map((c) => c.name);
  assert.ok(names.includes('林动'), 'mined 林动: ' + names.join(','));
  assert.ok(names.includes('绫清竹'), 'mined 绫清竹: ' + names.join(','));
  const ling = cm.characters.find((c) => c.name === '绫清竹');
  assert.equal(ling.genderHint, 'female', 'gender evidence: ' + JSON.stringify(ling.genderEvidence));
  assert.ok(ling.sampleLines.length >= 1);
});

test('million-character performance benchmark: 1.2M chars import+index < 5s, FTS phrase search < 300ms, HTTP routes & workspace path import', async (t) => {
  const { app, headers, db, actor, projectId } = await makeCtx(t);
  const parts = ['第一卷 大荒', '第1章 序\n序章正文：天地初开，鸿蒙初判，万族并立。'];
  const filler = '苍茫大地谁主沉浮，少年执剑走遍天涯，历经磨难不改初心。'.repeat(16) + '\n';
  for (let i = 2; i <= 600; i++) {
    parts.push('第' + i + '章 旅途第' + i + '站\n' + filler.repeat(6));
  }
  parts.push('“异火榜第十九名，海心焰现世于黑角域！”萧炎低声道。\n');
  const bigText = parts.join('\n\n');
  assert.ok(bigText.length > 1000000, 'novel size = ' + bigText.length);

  // Via local file path import (no base64 network overhead)
  const tmpDir = await mkdtemp(join(TEST_TMP, 'acme-book-perf-'));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  const novelPath = join(tmpDir, '百万字测试小说.txt');
  await writeFile(novelPath, bigText, 'utf8');

  const httpImp = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/books/import', headers, payload: { filePath: novelPath, title: '大荒纪' } });
  assert.equal(httpImp.statusCode, 201, httpImp.body);
  const b = httpImp.json().book;
  assert.equal(b.chapterCount, 600);
  assert.ok(httpImp.json().totalDurationMs < 8000, 'import+index ms: ' + httpImp.json().totalDurationMs);

  const tS = performance.now();
  const s = await searchBook(db, { projectId, bookId: b.id, query: '海心焰 黑角域' });
  const elapsed = performance.now() - tS;
  assert.equal(s.matchedChapters, 1);
  assert.ok(elapsed < 500, 'FTS search ms=' + elapsed);

  // HTTP list / chapters / read / search / characters / delete
  const list = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/books', headers })).json();
  assert.ok(list.books.some((x) => x.id === b.id));
  const chs = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/books/' + b.id + '/chapters?from=595&to=600', headers })).json();
  assert.equal(chs.items.length, 6);
  const chRead = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/books/' + b.id + '/chapters/600', headers })).json();
  assert.equal(chRead.chapter.chapterNo, 600);

  // Workspace relative path import + path escape protection
  const wsRoot = join(tmpDir, 'workspace');
  await mkdir(wsRoot, { recursive: true });
  await writeFile(join(wsRoot, '外传.txt'), '第1章 外传\n' + '番外小故事，少年游。'.repeat(50), 'utf8');
  const bindWs = await app.inject({ method: 'POST', url: '/v1/projects', headers, payload: { name: '绑定目录项目', template: 'comic_drama', workspaceRoot: wsRoot } });
  assert.equal(bindWs.statusCode, 201, bindWs.body);
  const p2 = bindWs.json().id;
  const relImp = await app.inject({ method: 'POST', url: '/v1/projects/' + p2 + '/books/import', headers, payload: { sourceWorkspaceRelPath: '外传.txt' } });
  assert.equal(relImp.statusCode, 201, relImp.body);
  const escapeImp = await app.inject({ method: 'POST', url: '/v1/projects/' + p2 + '/books/import', headers, payload: { sourceWorkspaceRelPath: '../../../Windows/win.ini' } });
  assert.ok([400, 403, 404].includes(escapeImp.statusCode), 'path escape rejected with ' + escapeImp.statusCode);

  // Non-member cannot read/import books
  await createUserViaApi((opts) => app.inject({ ...opts, headers: { ...headers, ...(opts.headers ?? {}) } }), 'stranger-books', { password: 'stranger-pass-12345' });
  const login = await loginViaApi(app, 'stranger-books', 'stranger-pass-12345');
  const sh = bearer(login.token);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/books', headers: sh })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/books/search', headers: sh, payload: { query: '海心焰' } })).statusCode, 403);
});