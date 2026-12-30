import test from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../dist/app.js';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { bootstrap } from './helpers.mjs';

async function setup() {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  await db.query("INSERT INTO project (id, name, template, budget_limit) VALUES ('p-api', '接口预算项目', 'live_drama', 100)");
  await db.query("INSERT INTO shot (id, project_id, shot_no, title) VALUES ('s-api-1', 'p-api', 1, '第一镜')");
  await db.query("INSERT INTO shot (id, project_id, shot_no, title) VALUES ('s-api-2', 'p-api', 2, '第二镜')");
  const app = buildApp({ logger: false, database: db });
  const admin = await bootstrap(app);
  await db.query("INSERT INTO project_member (project_id, user_id, role) VALUES ('p-api', ?, 'owner')", [admin.user.id]);
  // P1-06: every quote item must reference a classified route whose zone matches the item.
  await db.query("INSERT INTO provider_channel (id, name, protocol, base_url, region, zone, concurrency_limit, rate_limit_per_minute) VALUES ('ch-int', '内网渠道', 'internal_http', 'internal://mock', 'cn', 'internal', 2, 30)");
  await db.query("INSERT INTO provider_channel (id, name, protocol, base_url, region, zone, concurrency_limit, rate_limit_per_minute) VALUES ('ch-ext', '外网渠道', 'xai_video', 'https://api.x.ai/v1', 'us', 'external', 2, 30)");
  await db.query("INSERT INTO route_classification (id, route_id, channel_id, region, zone, classified_by) VALUES ('rc-img', 'img', 'ch-int', 'cn', 'internal', ?)", [admin.user.id]);
  await db.query("INSERT INTO route_classification (id, route_id, channel_id, region, zone, classified_by) VALUES ('rc-vid', 'vid', 'ch-ext', 'us', 'external', ?)", [admin.user.id]);
  await db.query("INSERT INTO route_classification (id, route_id, channel_id, region, zone, classified_by) VALUES ('rc-local', 'local', 'ch-int', 'cn', 'internal', ?)", [admin.user.id]);
  const inject = (opts) => app.inject({ ...opts, headers: { authorization: 'Bearer ' + admin.token, ...(opts.headers ?? {}) } });
  return { db, app, inject };
}

const quoteBody = (overrides = {}) => ({
  digest: 'digest-api-1',
  rateVersion: 'rates-v1',
  expiresAt: '2099-01-01T00:00:00.000Z',
  items: [
    { shotId: 's-api-1', skillId: 'character', operation: 'image.reference', route: 'img', zone: 'internal', quantity: 8, unitAmount: 2 },
    { shotId: 's-api-2', skillId: 'motion', operation: 'video.firstFrame', route: 'vid', zone: 'external', quantity: 10, unitAmount: 3 },
  ],
  ...overrides,
});

test('budget API: quote -> confirm (idempotent) -> settle -> release -> ledger with shared error envelope', async () => {
  const { db, app, inject } = await setup();
  try {
    // Readiness uses the injected database when no explicit check is passed.
    const ready = await inject({ method: 'GET', url: '/health/ready' });
    assert.equal(ready.statusCode, 200);
    assert.equal(ready.json().checks.database, 'ok');

    // Quote creation never reserves budget.
    const created = await inject({ method: 'POST', url: '/v1/projects/p-api/quotes', payload: quoteBody() });
    assert.equal(created.statusCode, 201);
    const quote = created.json();
    assert.equal(quote.status, 'open');
    assert.equal(quote.totalAmount, 46);
    assert.equal(quote.reserveCeiling, 46);
    assert.equal(quote.items.length, 2);
    let budget = (await inject({ method: 'GET', url: '/v1/projects/p-api/budget' })).json();
    assert.deepEqual(budget, { projectId: 'p-api', budgetLimit: 100, committed: 0, held: 0, spent: 0, disputed: 0, available: 100 });

    // Idempotency-Key is required.
    const noKey = await inject({ method: 'POST', url: '/v1/projects/p-api/budget/confirm', payload: { quoteId: quote.id } });
    assert.equal(noKey.statusCode, 400);
    assert.equal(noKey.json().error.code, 'VALIDATION_FAILED');
    assert.ok(noKey.json().error.requestId);

    // First confirm reserves; same key replays (200) and does not double-charge.
    const confirmed = await inject({
      method: 'POST', url: '/v1/projects/p-api/budget/confirm',
      headers: { 'idempotency-key': 'api-confirm-1' }, payload: { quoteId: quote.id },
    });
    assert.equal(confirmed.statusCode, 201);
    const reservation = confirmed.json().reservation;
    assert.equal(confirmed.json().replayed, false);
    assert.equal(reservation.amount, 46);
    assert.equal(reservation.status, 'held');
    const replay = await inject({
      method: 'POST', url: '/v1/projects/p-api/budget/confirm',
      headers: { 'idempotency-key': 'api-confirm-1' }, payload: { quoteId: quote.id },
    });
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.json().replayed, true);
    assert.equal(replay.json().reservation.id, reservation.id);

    // Same key with another quote -> 409 CONFLICT; another key for consumed quote -> 409 CONFLICT.
    const other = (await inject({ method: 'POST', url: '/v1/projects/p-api/quotes', payload: quoteBody({ digest: 'digest-api-2', items: [{ skillId: 'style', operation: 'derive.local', route: 'local', zone: 'internal', quantity: 1, unitAmount: 5 }] }) })).json();
    const reusedKey = await inject({ method: 'POST', url: '/v1/projects/p-api/budget/confirm', headers: { 'idempotency-key': 'api-confirm-1' }, payload: { quoteId: other.id } });
    assert.equal(reusedKey.statusCode, 409);
    assert.equal(reusedKey.json().error.code, 'CONFLICT');
    const secondKey = await inject({ method: 'POST', url: '/v1/projects/p-api/budget/confirm', headers: { 'idempotency-key': 'api-confirm-2' }, payload: { quoteId: quote.id } });
    assert.equal(secondKey.statusCode, 409);
    assert.equal(secondKey.json().error.code, 'CONFLICT');

    // Unknown project -> 404.
    const unknown = await inject({ method: 'GET', url: '/v1/projects/no-such/budget' });
    assert.equal(unknown.statusCode, 404);
    assert.equal(unknown.json().error.code, 'NOT_FOUND');

    // Over-budget confirmation is statistics-only: it succeeds and books the reserve into committed, making available negative.
    const big = (await inject({ method: 'POST', url: '/v1/projects/p-api/quotes', payload: quoteBody({ digest: 'digest-big', items: [{ skillId: 'motion', operation: 'video.firstFrame', route: 'vid', zone: 'external', quantity: 1, unitAmount: 60 }] }) })).json();
    const exceeded = await inject({ method: 'POST', url: '/v1/projects/p-api/budget/confirm', headers: { 'idempotency-key': 'api-big' }, payload: { quoteId: big.id } });
    assert.equal(exceeded.statusCode, 201, exceeded.body);
    assert.equal(exceeded.json().reservation.amount, 60);
    const afterBigBudget = (await inject({ method: 'GET', url: '/v1/projects/p-api/budget' })).json();
    assert.ok(afterBigBudget.available < 0);
    const releaseBig = await inject({ method: 'POST', url: '/v1/projects/p-api/reservations/' + exceeded.json().reservation.id + '/release', payload: {} });
    assert.equal(releaseBig.statusCode, 200, releaseBig.body);

    // Settle: actual 39 retires the 46 hold and books 39 spent; replay is 200.
    const settled = await inject({ method: 'POST', url: `/v1/projects/p-api/reservations/${reservation.id}/settle`, payload: { actualAmount: 39, note: 'actual bill' } });
    assert.equal(settled.statusCode, 200);
    assert.equal(settled.json().replayed, false);
    assert.equal(settled.json().reservation.status, 'settled');
    assert.equal(settled.json().reservation.settledAmount, 39);
    const settleReplay = await inject({ method: 'POST', url: `/v1/projects/p-api/reservations/${reservation.id}/settle`, payload: { actualAmount: 39 } });
    assert.equal(settleReplay.statusCode, 200);
    assert.equal(settleReplay.json().replayed, true);
    const settleConflict = await inject({ method: 'POST', url: `/v1/projects/p-api/reservations/${reservation.id}/settle`, payload: { actualAmount: 40 } });
    assert.equal(settleConflict.statusCode, 409);
    assert.equal(settleConflict.json().error.code, 'CONFLICT');
    budget = (await inject({ method: 'GET', url: '/v1/projects/p-api/budget' })).json();
    assert.equal(budget.spent, 39);
    assert.equal(budget.committed, 39);
    assert.equal(budget.available, 61);

    // Second quote reserves and is released.
    const second = (await inject({ method: 'POST', url: '/v1/projects/p-api/quotes', payload: quoteBody({ digest: 'digest-api-3' }) })).json();
    const secondRes = (await inject({ method: 'POST', url: '/v1/projects/p-api/budget/confirm', headers: { 'idempotency-key': 'api-confirm-3' }, payload: { quoteId: second.id } })).json().reservation;
    const released = await inject({ method: 'POST', url: `/v1/projects/p-api/reservations/${secondRes.id}/release`, payload: { note: 'cancelled before dispatch' } });
    assert.equal(released.statusCode, 200);
    assert.equal(released.json().status, 'released');
    const releasedAgain = await inject({ method: 'POST', url: `/v1/projects/p-api/reservations/${secondRes.id}/release`, payload: {} });
    assert.equal(releasedAgain.statusCode, 200);
    assert.equal(releasedAgain.json().status, 'released');

    // Manual ledger entry (refund) and validation.
    const refund = await inject({ method: 'POST', url: '/v1/projects/p-api/ledger', payload: { entryType: 'refund', amount: -4, note: 'supplier refund', quoteId: quote.id } });
    assert.equal(refund.statusCode, 201);
    assert.equal(refund.json().entryType, 'refund');
    assert.equal(refund.json().amount, -4);
    const badRefund = await inject({ method: 'POST', url: '/v1/projects/p-api/ledger', payload: { entryType: 'refund', amount: 4 } });
    assert.equal(badRefund.statusCode, 400);
    assert.equal(badRefund.json().error.code, 'VALIDATION_FAILED');

    // Ledger pagination: limit + after cursor.
    const page1 = (await inject({ method: 'GET', url: '/v1/projects/p-api/ledger?limit=2' })).json();
    assert.equal(page1.entries.length, 2);
    assert.ok(page1.nextCursor);
    const page2 = (await inject({ method: 'GET', url: `/v1/projects/p-api/ledger?limit=2&after=${page1.nextCursor}` })).json();
    assert.equal(page2.entries.length, 2);
    const page3 = (await inject({ method: 'GET', url: `/v1/projects/p-api/ledger?limit=200&after=${page2.nextCursor}` })).json();
    assert.equal(page3.nextCursor, null);
    const all = [...page1.entries, ...page2.entries, ...page3.entries];
    assert.equal(all.length, 8);
    const counts = all.reduce((acc, e) => ({ ...acc, [e.entryType]: (acc[e.entryType] ?? 0) + 1 }), {});
    assert.deepEqual(counts, { reserve: 3, release: 3, settle: 1, refund: 1 });
    assert.equal(all.reduce((s, e) => s + e.amount, 0), 35);
    assert.equal((await inject({ method: 'GET', url: '/v1/projects/p-api/ledger?after=not-a-cursor' })).statusCode, 400);

    budget = (await inject({ method: 'GET', url: '/v1/projects/p-api/budget' })).json();
    assert.deepEqual(budget, { projectId: 'p-api', budgetLimit: 100, committed: 35, held: 0, spent: 35, disputed: 0, available: 65 });

    // The ledger cannot be edited through SQL either.
    await assert.rejects(() => db.query("UPDATE ledger_entry SET amount = 1 WHERE project_id = 'p-api'"), /append-only/i);
    await assert.rejects(() => db.query("DELETE FROM ledger_entry WHERE project_id = 'p-api'"), /append-only/i);
  } finally {
    await app.close();
    await db.close();
  }
});

test('budget API: malformed bodies and quote lookup errors use the shared envelope', async () => {
  const { db, app, inject } = await setup();
  try {
    const notJson = await inject({ method: 'POST', url: '/v1/projects/p-api/quotes', headers: { 'content-type': 'application/json' }, payload: '{bad' });
    assert.equal(notJson.statusCode, 400);
    assert.equal(notJson.json().error.code, 'VALIDATION_FAILED');

    const arrayBody = await inject({ method: 'POST', url: '/v1/projects/p-api/quotes', payload: [] });
    assert.equal(arrayBody.statusCode, 400);
    assert.equal(arrayBody.json().error.code, 'VALIDATION_FAILED');

    const missingQuote = await inject({ method: 'GET', url: '/v1/quotes/no-such-quote' });
    assert.equal(missingQuote.statusCode, 404);
    assert.equal(missingQuote.json().error.code, 'NOT_FOUND');

    const badLimit = await inject({ method: 'GET', url: '/v1/projects/p-api/ledger?limit=abc' });
    assert.equal(badLimit.statusCode, 400);
    assert.equal(badLimit.json().error.code, 'VALIDATION_FAILED');
  } finally {
    await app.close();
    await db.close();
  }
});
