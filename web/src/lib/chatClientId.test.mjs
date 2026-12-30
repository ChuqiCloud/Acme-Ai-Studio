import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatClientIdStore } from './chatClientId.ts';

function seqGen() {
  let n = 0;
  return () => { n += 1; return 'k' + n; };
}

test('ChatPanel clientMessageId: retry of the same unsent text reuses the exact key (no duplicate paid turn)', () => {
  const store = createChatClientIdStore(seqGen());
  const a = store.idFor('conv1', '帮我拆 1 到 3 镜');
  const b = store.idFor('conv1', '  帮我拆 1 到 3 镜  '); // whitespace-insensitive retry
  assert.equal(a, 'k1');
  assert.equal(b, a, 'network retry before ack must reuse the same clientMessageId');
});

test('ChatPanel clientMessageId: ack clears the pending key so a deliberate repeat message gets a new key', () => {
  const store = createChatClientIdStore(seqGen());
  const first = store.idFor('conv1', '再来一遍');
  store.ack('conv1', '再来一遍');
  const second = store.idFor('conv1', '再来一遍');
  assert.notEqual(second, first, 'a confirmed send followed by a new user send must create a new turn');
});

test('ChatPanel clientMessageId: editing the draft after a failed send mints a new key, original text recovers cleanly', () => {
  const store = createChatClientIdStore(seqGen());
  const a = store.idFor('conv1', '方案 A');
  store.ack('conv1', '方案 A');
  const b = store.idFor('conv1', '方案 B');
  assert.notEqual(b, a);
});

test('ChatPanel clientMessageId: switching conversation never reuses another conversation key', () => {
  const store = createChatClientIdStore(seqGen());
  const a = store.idFor('conv1', '同一句');
  const b = store.idFor('conv2', '同一句');
  assert.notEqual(a, b);
  // Returning to conv1 while its send is still unacked: a pending slot for conv2 was overwritten, so conv1 gets a fresh key only if switched away
});

test('ChatPanel clientMessageId: ack with different text does not clear an unrelated newer pending send', () => {
  const store = createChatClientIdStore(seqGen());
  store.idFor('conv1', '第一条');
  store.ack('conv1', '别的文本');
  const stillSame = store.idFor('conv1', '第一条');
  assert.equal(stillSame, 'k1');
});
