import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyAttachmentKind, formatByteSize, extractClipboardFiles, validateNewAttachments, toAttachmentPayload,
} from './composerAttachments.ts';

test('classifyAttachmentKind distinguishes images from other files', () => {
  assert.equal(classifyAttachmentKind('a.png', 'image/png'), 'image');
  assert.equal(classifyAttachmentKind('shot.JPG', ''), 'image');
  assert.equal(classifyAttachmentKind('icon.svg', 'image/svg+xml'), 'file');
  assert.equal(classifyAttachmentKind('script.txt', 'text/plain'), 'file');
  assert.equal(classifyAttachmentKind('data.zip', 'application/zip'), 'file');
});

test('formatByteSize formats B / KB / MB cleanly', () => {
  assert.equal(formatByteSize(512), '512 B');
  assert.equal(formatByteSize(2048), '2 KB');
  assert.equal(formatByteSize(1536 * 1024), '1.5 MB');
});

test('plain-text paste yields no files while image clipboard items produce named files', () => {
  const plain = extractClipboardFiles({ items: [{ kind: 'string', type: 'text/plain' }], files: [] });
  assert.equal(plain.length, 0);

  const blob = new File(['fake-png-bytes'], 'image.png', { type: 'image/png' });
  const pasted = extractClipboardFiles({ items: [{ kind: 'file', type: 'image/png', getAsFile: () => blob }], files: [] });
  assert.equal(pasted.length, 1);
  assert.match(pasted[0].name, /^粘贴图片-/);
  assert.match(pasted[0].name, /\.png$/);

  const named = new File(['hello'], 'notes.txt', { type: 'text/plain' });
  const pastedTxt = extractClipboardFiles({ files: [named] });
  assert.equal(pastedTxt[0].name, 'notes.txt');
});

test('validateNewAttachments enforces count and 4MB limits', () => {
  assert.equal(validateNewAttachments([{ name: 'a.png', contentType: 'image/png', byteSize: 100 }], 0).ok, true);
  assert.equal(validateNewAttachments([{ name: 'big.png', contentType: 'image/png', byteSize: 5 * 1024 * 1024 }], 0).ok, false);
  assert.equal(validateNewAttachments(Array(5).fill({ name: 'x.png', contentType: 'image/png', byteSize: 10 }), 6).ok, false);
});

test('toAttachmentPayload only includes uploaded items with fileId', () => {
  const items = [
    { localId: '1', name: 'a.png', contentType: 'image/png', byteSize: 10, kind: 'image', uploading: false, fileId: 'fid-1' },
    { localId: '2', name: 'b.png', contentType: 'image/png', byteSize: 10, kind: 'image', uploading: true },
  ];
  const out = toAttachmentPayload(items);
  assert.equal(out.length, 1);
  assert.equal(out[0].fileId, 'fid-1');
});
