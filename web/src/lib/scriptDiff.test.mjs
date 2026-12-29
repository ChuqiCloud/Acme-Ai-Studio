import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { build } from 'esbuild';

/**
 * The screenplay rules the browser uses to show what changed, what a shot cites, and what a
 * breakdown draft looks like. They are bundled from the same TypeScript the app compiles, so
 * the diff and the adoption logic tested here is exactly what ships.
 */
const root = fileURLToPath(new URL('../../', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'scriptdiff-test-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const entry = join(dir, 'entry.ts');
writeFileSync(entry, 'export * from ' + JSON.stringify(join(root, 'src', 'lib', 'scriptDiff').replace(/\\/g, '/')) + ';\n', 'utf8');
const outfile = join(dir, 'bundle.mjs');
await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'browser', outfile, logLevel: 'silent' });
const m = await import(pathToFileURL(outfile).href);

const base = [
  { paragraphId: 'p1', text: '清晨的码头，雾还没散。' },
  { paragraphId: 'p2', text: '阿遥拖着行李走上栈桥。' },
  { paragraphId: 'p3', text: '远处的灯塔闪了一下。' },
];

test('unchanged text yields no changes', () => {
  const items = m.diffParagraphs(base, base.map((p) => ({ ...p })));
  assert.deepEqual(m.countChanges(items), { modified: 0, added: 0, removed: 0 });
  assert.equal(items.every((i) => i.kind === 'same'), true);
});

test('an edited paragraph keeps its paragraph id and is reported as modified', () => {
  const next = [{ paragraphId: 'p1', text: '清晨的码头，雾还没散。' }, { paragraphId: 'p2', text: '阿遥拖着行李跑上栈桥。' }, { paragraphId: 'p3', text: '远处的灯塔闪了一下。' }];
  const items = m.diffParagraphs(base, next);
  const modified = items.filter((i) => i.kind === 'modified');
  assert.equal(modified.length, 1);
  assert.equal(modified[0].paragraphId, 'p2');
  assert.equal(modified[0].baseText, '阿遥拖着行李走上栈桥。');
  assert.equal(modified[0].nextText, '阿遥拖着行李跑上栈桥。');
  assert.equal(items.length, 3);
});

test('inserted and removed paragraphs are reported around untouched anchors', () => {
  const next = [{ paragraphId: 'p1', text: base[0].text }, { paragraphId: 'p3', text: base[2].text }];
  const items = m.diffParagraphs(base, next);
  assert.deepEqual(m.countChanges(items), { modified: 0, added: 0, removed: 1 });
  const added = m.diffParagraphs(base, [...base.map((p) => ({ ...p })), { text: '船离岸。' }]);
  assert.deepEqual(m.countChanges(added), { modified: 0, added: 1, removed: 0 });
});

test('adopting only some changes assembles a revision with those changes applied', () => {
  const next = [{ paragraphId: 'p1', text: base[0].text }, { paragraphId: 'p2', text: '阿遥拖着行李跑上栈桥。' }, { paragraphId: 'p3', text: base[2].text }, { text: '船离岸。' }];
  const items = m.diffParagraphs(base, next);
  const pending = items.filter((i) => i.kind !== 'same');
  assert.equal(pending.length, 2);
  // Adopt only the addition, leave the modification out.
  const addedKey = pending.find((i) => i.kind === 'added').key;
  const partial = m.assembleRevision(items, new Set([addedKey]));
  assert.equal(partial.length, 4);
  assert.equal(partial[1].text, '阿遥拖着行李走上栈桥。');
  assert.equal(partial[1].paragraphId, 'p2');
  assert.equal(partial[3].text, '船离岸。');
  assert.equal(partial[3].paragraphId, undefined);
  // Adopt everything: delete a removed paragraph and apply an edit.
  const withRemoval = m.diffParagraphs(base, [{ paragraphId: 'p1', text: base[0].text }, { paragraphId: 'p2', text: '改。' }]);
  const all = m.assembleRevision(withRemoval, new Set(withRemoval.filter((i) => i.kind !== 'same').map((i) => i.key)));
  assert.deepEqual(all, [{ paragraphId: 'p1', text: base[0].text }, { paragraphId: 'p2', text: '改。' }]);
});

test('removing an adopted paragraph keeps the base when it is not adopted', () => {
  const items = m.diffParagraphs(base, [{ paragraphId: 'p1', text: base[0].text }, { paragraphId: 'p3', text: base[2].text }]);
  const kept = m.assembleRevision(items, new Set());
  assert.equal(kept.length, 3);
  assert.equal(kept[1].paragraphId, 'p2');
  const removed = items.filter((i) => i.kind === 'removed');
  const dropped = m.assembleRevision(items, new Set(removed.map((i) => i.key)));
  assert.deepEqual(dropped.map((p) => p.paragraphId), ['p1', 'p3']);
});

test('affected shots are those citing a modified or removed paragraph of the base', () => {
  const shots = [
    { id: 's1', shotNo: 1, title: '全景', lockVersion: 2, sourceSpans: [{ revisionId: 'rev-a', paragraphId: 'p1', startOffset: 0, endOffset: 5 }] },
    { id: 's2', shotNo: 2, title: '中景', lockVersion: 1, sourceSpans: [{ revisionId: 'rev-a', paragraphId: 'p2', startOffset: 2, endOffset: 8 }] },
    { id: 's3', shotNo: 3, title: '特写', lockVersion: 1, sourceSpans: [{ revisionId: 'rev-other', paragraphId: 'p2', startOffset: 0, endOffset: 3 }] },
    { id: 's4', shotNo: 4, title: '无关', lockVersion: 1, sourceSpans: [{ revisionId: 'rev-a', paragraphId: 'p3', startOffset: 0, endOffset: 3 }] },
  ];
  const items = m.diffParagraphs(base, [{ paragraphId: 'p1', text: base[0].text }, { paragraphId: 'p2', text: '改了' }, { paragraphId: 'p3', text: base[2].text }]);
  const impacted = m.impactedShots(shots, items, 'rev-a');
  assert.deepEqual(impacted.map((i) => i.shotId), ['s2']);
  assert.equal(impacted[0].reasons[0].kind, 'modified');
  assert.equal(impacted[0].lockVersion, 1);
});

test('re-pointing a span clamps offsets to the new text and leaves removed paragraphs alone', () => {
  const spans = [
    { revisionId: 'rev-a', paragraphId: 'p2', startOffset: 0, endOffset: 12 },
    { revisionId: 'rev-a', paragraphId: 'gone', startOffset: 0, endOffset: 4 },
    { revisionId: 'rev-b', paragraphId: 'p2', startOffset: 0, endOffset: 2 },
  ];
  const texts = new Map([['p2', '短句。']]);
  const moved = m.rebaseShotSpans(spans, 'rev-a', 'rev-new', texts);
  assert.deepEqual(moved[0], { revisionId: 'rev-new', paragraphId: 'p2', startOffset: 0, endOffset: 3 });
  assert.deepEqual(moved[1], spans[1]);
  assert.deepEqual(moved[2], spans[2]);
});

test('draft paragraphs recover ids from the base text and pair edits positionally', () => {
  // An edit in place keeps the base id of the paragraph it replaced.
  const aligned = m.alignDraft(base, ['清晨的码头，雾还没散。', '阿遥拖着行李跑上栈桥。', '远处的灯塔闪了一下。']);
  assert.deepEqual(aligned.map((p) => p.paragraphId), ['p1', 'p2', 'p3']);
  assert.equal(aligned[1].text, '阿遥拖着行李跑上栈桥。');
  // Appending a paragraph after unchanged text leaves every existing id in place and gives the
  // appended paragraph no id, so the server assigns a fresh one.
  const appended = m.alignDraft(base, ['清晨的码头，雾还没散。', '阿遥拖着行李走上栈桥。', '远处的灯塔闪了一下。', '船离岸。']);
  assert.deepEqual(appended.map((p) => p.paragraphId), ['p1', 'p2', 'p3', undefined]);
  assert.equal(appended[3].text, '船离岸。');
});

test('sentence segmentation keeps offsets into the original paragraph', () => {
  const text = '清晨的码头。雾还没散！阿遥走上栈桥？';
  const spans = m.segmentSentences(text);
  assert.deepEqual(spans.map((s) => s.text), ['清晨的码头。', '雾还没散！', '阿遥走上栈桥？']);
  for (const span of spans) assert.equal(text.slice(span.start, span.end), span.text);
});

test('the breakdown is deterministic and every shot cites its exact source span', () => {
  const paragraphs = [
    { paragraphId: 'p1', ordinal: 0, text: '清晨的码头，雾还没散。阿遥拖着行李走上栈桥。远处的灯塔闪了一下。' },
    { paragraphId: 'p2', ordinal: 1, text: '船离岸。' },
  ];
  const first = m.breakdownShots(paragraphs);
  const second = m.breakdownShots(paragraphs);
  assert.deepEqual(first, second);
  assert.ok(first.length >= 2, 'the paragraph becomes several shots');
  for (const draft of first) {
    assert.equal(draft.sources.length, 1);
    const source = draft.sources[0];
    const para = paragraphs.find((p) => p.paragraphId === source.paragraphId);
    assert.ok(para !== undefined);
    assert.equal(para.text.slice(source.startOffset, source.endOffset), source.excerpt);
  }
  const payload = m.shotsDraftPayload(first);
  assert.equal(payload.shots.length, first.length);
  assert.equal(Object.keys(payload.shots[0]).sort().join(','), 'description,sources,title');
});
