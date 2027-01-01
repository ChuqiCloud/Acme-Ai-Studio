import test from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createConversation, createTurn, appendMessage, listMessages } from '../dist/domain/conversations.js';
import { createProject } from '../dist/domain/projects.js';
import { bootstrapAdmin } from '../dist/domain/identity.js';

test('listMessages window=latest returns newest N messages in ascending seq order (fixes landing on old user message)', async () => {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  try {
    const admin = await bootstrapAdmin(db, { username: 'admin', password: 'admin-password-123', displayName: 'Admin' });
    const actor = { userId: admin.user.id, username: 'admin', displayName: 'Admin', instanceRole: 'admin' };
    const proj = await createProject(db, actor, { name: '长会话项目', template: 'brand_film' });
    const conv = await createConversation(db, actor, { projectId: proj.id, title: '长会话' });
    // Seed 60 messages directly via appendMessage on a turn-free conversation (turnId null allowed for history? createTurn required -> use createTurn once and append directly).
    for (let i = 1; i <= 60; i++) {
      await appendMessage(db, { conversationId: conv.id, role: i % 2 ? 'user' : 'assistant', content: '消息 #' + i });
    }
    const defaultList = await listMessages(db, conv.id, 20, { window: 'latest' });
    assert.equal(defaultList.length, 20);
    assert.equal(defaultList[0].content, '消息 #41', 'oldest of the latest 20 window');
    assert.equal(defaultList[defaultList.length - 1].content, '消息 #60', 'newest message MUST be last so UI lands at the bottom');
    for (let i = 1; i < defaultList.length; i++) assert.ok(defaultList[i].seq > defaultList[i - 1].seq, 'ascending seq');
    const firstList = await listMessages(db, conv.id, 20, { window: 'first' });
    assert.equal(firstList[0].content, '消息 #1');
    assert.equal(firstList[19].content, '消息 #20');
  } finally {
    await db.close();
  }
});
