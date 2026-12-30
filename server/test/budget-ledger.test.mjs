import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createPostgresDatabase } from '../dist/db/postgres.js';
import { DomainError } from '../dist/domain/errors.js';
import {
  confirmQuote,
  createQuote,
  getBudgetSummary,
  getQuoteRecord,
  listLedger,
  postLedgerEntry,
  releaseReservation,
  settleReservation,
} from '../dist/domain/budget.js';

/**
 * Shared P1-07 contract: quote does not hold budget, confirming once reserves the ceiling,
 * replays are idempotent, concurrent confirmations never overdraw, settlement books actuals
 * (including overage), releases, manual entries and append-only ledger all agree on both drivers.
 */
async function runBudgetContract(db, label) {
  const now = new Date('2026-12-28T12:00:00.000Z');
  const future = '2099-01-01T00:00:00.000Z';
  const past = '2020-01-01T00:00:00.000Z';
  await db.query("INSERT INTO project (id, name, template, budget_limit) VALUES ('pb1', '预算项目', 'live_drama', 100)");
  await db.query("INSERT INTO project (id, name, budget_limit) VALUES ('pb2', '另一个项目', 50)");
  // P1-06: route classifications backing the quote items used below.
  await db.query("INSERT INTO provider_channel (id, name, protocol, base_url, region, zone, concurrency_limit, rate_limit_per_minute) VALUES ('ch-int', '内网渠道', 'internal_http', 'internal://mock', 'cn', 'internal', 2, 30)");
  await db.query("INSERT INTO provider_channel (id, name, protocol, base_url, region, zone, concurrency_limit, rate_limit_per_minute) VALUES ('ch-ext', '外网渠道', 'xai_video', 'https://api.x.ai/v1', 'us', 'external', 2, 30)");
  await db.query("INSERT INTO route_classification (id, route_id, channel_id, region, zone) VALUES ('rc-img', 'img', 'ch-int', 'cn', 'internal')");
  await db.query("INSERT INTO route_classification (id, route_id, channel_id, region, zone) VALUES ('rc-vid', 'vid', 'ch-ext', 'us', 'external')");
  await db.query("INSERT INTO route_classification (id, route_id, channel_id, region, zone) VALUES ('rc-local', 'local', 'ch-int', 'cn', 'internal')");
  await db.query("INSERT INTO route_classification (id, route_id, channel_id, region, zone) VALUES ('rc-generic-int', 'r', 'ch-int', 'cn', 'internal')");
  await db.query("INSERT INTO shot (id, project_id, shot_no, title) VALUES ('sb1', 'pb1', 1, '第一镜')");
  await db.query("INSERT INTO shot (id, project_id, shot_no, title) VALUES ('sb2', 'pb1', 2, '第二镜')");
  await db.query("INSERT INTO shot (id, project_id, shot_no, title) VALUES ('sb3', 'pb2', 1, '别人的镜')");

  // Creating a quote never reserves budget.
  const q1 = await createQuote(db, {
    projectId: 'pb1', digest: 'digest-q1', rateVersion: 'rates-v1', expiresAt: future,
    items: [
      { shotId: 'sb1', skillId: 'character', operation: 'image.reference', route: 'img', zone: 'internal', quantity: 8, unitAmount: 2 },
      { shotId: 'sb2', skillId: 'motion', operation: 'video.firstFrame', route: 'vid', zone: 'external', quantity: 10, unitAmount: 3 },
    ],
  });
  assert.equal(q1.status, 'open');
  assert.equal(q1.totalAmount, 46);
  assert.equal(q1.reserveCeiling, 46);
  assert.equal(q1.items.length, 2);
  assert.equal(q1.items.find((item) => item.skillId === 'character').amount, 16);
  assert.equal(q1.items.find((item) => item.skillId === 'motion').amount, 30);
  let summary = await getBudgetSummary(db, 'pb1');
  assert.deepEqual(summary, { projectId: 'pb1', budgetLimit: 100, committed: 0, held: 0, spent: 0, disputed: 0, available: 100 });
  assert.equal((await listLedger(db, { projectId: 'pb1' })).entries.length, 0);

  // Input validation.
  await assert.rejects(() => createQuote(db, { projectId: 'pb1', digest: 'd', rateVersion: 'r', expiresAt: future, items: [] }), (e) => e instanceof DomainError && e.code === 'VALIDATION_FAILED');
  await assert.rejects(() => createQuote(db, { projectId: 'pb1', digest: 'd', rateVersion: 'r', expiresAt: future, items: [{ shotId: 'sb3', skillId: 's', operation: 'o', route: 'r', zone: 'internal', quantity: 1, unitAmount: 1 }] }), (e) => e instanceof DomainError && e.code === 'VALIDATION_FAILED');
  await assert.rejects(() => createQuote(db, { projectId: 'pb1', digest: 'd', rateVersion: 'r', expiresAt: future, reserveCeiling: 10, items: [{ skillId: 's', operation: 'o', route: 'r', zone: 'internal', quantity: 2, unitAmount: 10 }] }), (e) => e instanceof DomainError && e.code === 'VALIDATION_FAILED');
  await assert.rejects(() => createQuote(db, { projectId: 'pb1', digest: 'd', rateVersion: 'r', expiresAt: future, items: [{ skillId: 's', operation: 'o', route: 'r', zone: 'internal', quantity: 1.5, unitAmount: 2 }] }), (e) => e instanceof DomainError && e.code === 'VALIDATION_FAILED');

  // First confirmation reserves the ceiling and writes one reserve ledger row.
  const first = await confirmQuote(db, { projectId: 'pb1', quoteId: q1.id, idempotencyKey: 'confirm-q1', now });
  assert.equal(first.replayed, false);
  assert.equal(first.reservation.amount, 46);
  assert.equal(first.reservation.status, 'held');
  assert.equal(first.reservation.settledAmount, null);
  summary = await getBudgetSummary(db, 'pb1');
  assert.equal(summary.committed, 46);
  assert.equal(summary.held, 46);
  assert.equal(summary.available, 54);
  assert.equal((await getQuoteRecord(db, q1.id)).status, 'confirmed');
  assert.equal((await getQuoteRecord(db, q1.id)).reservedAmount, 46);

  // Same key + same quote replays; same key + another quote is a conflict; another key cannot reuse a consumed quote.
  const replay = await confirmQuote(db, { projectId: 'pb1', quoteId: q1.id, idempotencyKey: 'confirm-q1', now });
  assert.equal(replay.replayed, true);
  assert.equal(replay.reservation.id, first.reservation.id);
  const q1b = await createQuote(db, { projectId: 'pb1', digest: 'digest-q1b', rateVersion: 'rates-v1', expiresAt: future, items: [{ skillId: 'style', operation: 'derive.local', route: 'local', zone: 'internal', quantity: 1, unitAmount: 5 }] });
  await assert.rejects(() => confirmQuote(db, { projectId: 'pb1', quoteId: q1b.id, idempotencyKey: 'confirm-q1', now }), (e) => e instanceof DomainError && e.code === 'CONFLICT');
  await assert.rejects(() => confirmQuote(db, { projectId: 'pb1', quoteId: q1.id, idempotencyKey: 'confirm-other', now }), (e) => e instanceof DomainError && e.code === 'CONFLICT');
  await assert.rejects(() => confirmQuote(db, { projectId: 'pb2', quoteId: q1.id, idempotencyKey: 'cross', now }), (e) => e instanceof DomainError && e.code === 'VALIDATION_FAILED');
  assert.equal((await getBudgetSummary(db, 'pb1')).committed, 46, label + ': replays do not double-charge');

  // Expired quotes are rejected and never reserve.
  const expired = await createQuote(db, { projectId: 'pb1', digest: 'digest-exp', rateVersion: 'rates-v1', expiresAt: past, items: [{ skillId: 's', operation: 'o', route: 'r', zone: 'internal', quantity: 1, unitAmount: 5 }] });
  await assert.rejects(() => confirmQuote(db, { projectId: 'pb1', quoteId: expired.id, idempotencyKey: 'exp-key', now }), (e) => e instanceof DomainError && e.code === 'CONFLICT');
  assert.equal((await getQuoteRecord(db, expired.id)).status, 'open');

  // A zero-cost quote is confirmable without creating a positive budget_reservation hold.
  const free = await createQuote(db, { projectId: 'pb1', digest: 'digest-free', rateVersion: 'rates-v1', expiresAt: future, items: [{ skillId: 'style', operation: 'derive.local', route: 'local', zone: 'internal', quantity: 1, unitAmount: 0 }] });
  assert.equal(free.reserveCeiling, 0);
  const freeConfirm = await confirmQuote(db, { projectId: 'pb1', quoteId: free.id, idempotencyKey: 'free-key', now });
  assert.equal(freeConfirm.reservation, null);
  assert.equal(freeConfirm.replayed, false);
  assert.equal((await confirmQuote(db, { projectId: 'pb1', quoteId: free.id, idempotencyKey: 'free-key', now })).replayed, true);
  assert.equal((await getQuoteRecord(db, free.id)).status, 'confirmed');
  assert.equal((await getBudgetSummary(db, 'pb1')).committed, 46);

  // Insufficient budget does NOT block confirmation (cost is statistics-only); hold is recorded and available may go negative.
  const tooBig = await createQuote(db, { projectId: 'pb1', digest: 'digest-big', rateVersion: 'rates-v1', expiresAt: future, items: [{ skillId: 's', operation: 'o', route: 'vid', zone: 'external', quantity: 1, unitAmount: 55 }] });
  const bigConfirm = await confirmQuote(db, { projectId: 'pb1', quoteId: tooBig.id, idempotencyKey: 'big-key', now });
  assert.equal(bigConfirm.reservation.amount, 55);
  assert.equal(bigConfirm.replayed, false);
  assert.equal((await getQuoteRecord(db, tooBig.id)).status, 'confirmed');
  const overSummary = await getBudgetSummary(db, 'pb1');
  assert.equal(overSummary.committed, 101);
  assert.ok(overSummary.available < 0);
  await releaseReservation(db, { reservationId: bigConfirm.reservation.id, projectId: 'pb1' });

  // Settle with actual < hold: hold retired, actual booked.
  const settled = await settleReservation(db, { projectId: 'pb1', reservationId: first.reservation.id, actualAmount: 39 });
  assert.equal(settled.replayed, false);
  assert.equal(settled.reservation.status, 'settled');
  assert.equal(settled.reservation.settledAmount, 39);
  summary = await getBudgetSummary(db, 'pb1');
  assert.equal(summary.held, 0);
  assert.equal(summary.spent, 39);
  assert.equal(summary.committed, 39);
  assert.equal(summary.available, 61);
  const replaySettle = await settleReservation(db, { projectId: 'pb1', reservationId: first.reservation.id, actualAmount: 39 });
  assert.equal(replaySettle.replayed, true);
  await assert.rejects(() => settleReservation(db, { projectId: 'pb1', reservationId: first.reservation.id, actualAmount: 40 }), (e) => e instanceof DomainError && e.code === 'CONFLICT');
  assert.equal((await getBudgetSummary(db, 'pb1')).committed, 39, label + ': settlement replays do not double-book');
  await assert.rejects(() => settleReservation(db, { projectId: 'pb2', reservationId: first.reservation.id, actualAmount: 39 }), (e) => e instanceof DomainError && e.code === 'NOT_FOUND');
  await assert.rejects(() => settleReservation(db, { projectId: 'pb1', reservationId: first.reservation.id, actualAmount: -1 }), (e) => e instanceof DomainError && e.code === 'VALIDATION_FAILED');

  // Second reservation settles with an overage: actual may exceed the hold and is recorded truthfully.
  const over = await confirmQuote(db, { projectId: 'pb1', quoteId: q1b.id, idempotencyKey: 'over-key', now });
  assert.equal(over.replayed, false);
  const overSettled = await settleReservation(db, { projectId: 'pb1', reservationId: over.reservation.id, actualAmount: 7, note: 'bill exceeded quote' });
  assert.equal(overSettled.reservation.settledAmount, 7);
  summary = await getBudgetSummary(db, 'pb1');
  assert.equal(summary.spent, 46);
  assert.equal(summary.committed, 46);
  assert.equal(summary.available, 54);

  // Third reservation is released before dispatch; release is idempotent and frees the hold.
  const q3 = await createQuote(db, { projectId: 'pb1', digest: 'digest-q3', rateVersion: 'rates-v1', expiresAt: future, items: [{ skillId: 'scene', operation: 'image.reference', route: 'img', zone: 'internal', quantity: 2, unitAmount: 5 }] });
  const third = await confirmQuote(db, { projectId: 'pb1', quoteId: q3.id, idempotencyKey: 'rel-key', now });
  assert.equal((await getBudgetSummary(db, 'pb1')).held, 10);
  const released = await releaseReservation(db, { projectId: 'pb1', reservationId: third.reservation.id });
  assert.equal(released.status, 'released');
  const releasedAgain = await releaseReservation(db, { projectId: 'pb1', reservationId: third.reservation.id });
  assert.equal(releasedAgain.status, 'released');
  summary = await getBudgetSummary(db, 'pb1');
  assert.equal(summary.held, 0);
  assert.equal(summary.committed, 46);
  await assert.rejects(() => settleReservation(db, { projectId: 'pb1', reservationId: third.reservation.id, actualAmount: 3 }), (e) => e instanceof DomainError && e.code === 'CONFLICT');

  // Manual entries: refund frees budget, dispute commits pending reconciliation, adjust can go either way.
  await postLedgerEntry(db, { projectId: 'pb1', reservationId: first.reservation.id, quoteId: q1.id, entryType: 'refund', amount: -4, note: 'supplier refund' });
  await postLedgerEntry(db, { projectId: 'pb1', entryType: 'dispute', amount: 2, note: 'pending review' });
  await postLedgerEntry(db, { projectId: 'pb1', entryType: 'adjust', amount: -1, note: 'rounding fix' });
  await assert.rejects(() => postLedgerEntry(db, { projectId: 'pb1', entryType: 'refund', amount: 5 }), (e) => e instanceof DomainError && e.code === 'VALIDATION_FAILED');
  await assert.rejects(() => postLedgerEntry(db, { projectId: 'pb1', entryType: 'dispute', amount: -5 }), (e) => e instanceof DomainError && e.code === 'VALIDATION_FAILED');
  await assert.rejects(() => postLedgerEntry(db, { projectId: 'pb1', entryType: 'adjust', amount: 0 }), (e) => e instanceof DomainError && e.code === 'VALIDATION_FAILED');
  await assert.rejects(() => postLedgerEntry(db, { projectId: 'pb1', entryType: 'reserve', amount: 5 }), (e) => e instanceof DomainError && e.code === 'VALIDATION_FAILED');
  await assert.rejects(() => postLedgerEntry(db, { projectId: 'pb2', reservationId: first.reservation.id, entryType: 'refund', amount: -1 }), (e) => e instanceof DomainError && e.code === 'VALIDATION_FAILED');
  // Guard rails: refund cap, settled-only refunds, matching reservation quote, one currency per project.
  await assert.rejects(() => postLedgerEntry(db, { projectId: 'pb1', reservationId: first.reservation.id, quoteId: q1b.id, entryType: 'refund', amount: -1 }), (e) => e instanceof DomainError && e.code === 'VALIDATION_FAILED');
  await assert.rejects(() => postLedgerEntry(db, { projectId: 'pb1', reservationId: first.reservation.id, entryType: 'refund', amount: -36 }), (e) => e instanceof DomainError && e.code === 'VALIDATION_FAILED');
  await assert.rejects(() => postLedgerEntry(db, { projectId: 'pb1', reservationId: over.reservation.id, entryType: 'refund', amount: -8 }), (e) => e instanceof DomainError && e.code === 'VALIDATION_FAILED');
  await assert.rejects(() => postLedgerEntry(db, { projectId: 'pb1', entryType: 'dispute', amount: 1, currency: 'USD' }), (e) => e instanceof DomainError && e.code === 'VALIDATION_FAILED');
  await assert.rejects(() => postLedgerEntry(db, { projectId: 'pb1', entryType: 'dispute', amount: 1, currency: 'RMBX' }), (e) => e instanceof DomainError && e.code === 'VALIDATION_FAILED');
  summary = await getBudgetSummary(db, 'pb1');
  assert.equal(summary.spent, 42);
  assert.equal(summary.disputed, 2);
  assert.equal(summary.committed, 43);
  assert.equal(summary.available, 57);

  // Ledger is append-only through the API too, and ordered oldest-first with a cursor.
  const ledger = await listLedger(db, { projectId: 'pb1', limit: 3 });
  assert.equal(ledger.entries.length, 3);
  assert.ok(ledger.nextCursor);
  const rest = await listLedger(db, { projectId: 'pb1', limit: 50, after: ledger.nextCursor });
  assert.ok(rest.entries.length >= 5);
  const all = [...ledger.entries, ...rest.entries].map((e) => e.entryType);
  assert.equal(all.length, 13, label + ': all ledger rows paged exactly once');
  const counts = all.reduce((acc, type) => ({ ...acc, [type]: (acc[type] ?? 0) + 1 }), {});
  assert.deepEqual(counts, { reserve: 4, release: 4, settle: 2, refund: 1, dispute: 1, adjust: 1 });
  const signed = ledger.entries.concat(rest.entries).reduce((sum, e) => sum + e.amount, 0);
  assert.equal(signed, 43, label + ': ledger sum matches committed budget');
  await assert.rejects(() => db.query("UPDATE ledger_entry SET amount = 1 WHERE project_id = 'pb1'"), /append-only/i);
  await assert.rejects(() => db.query("DELETE FROM ledger_entry WHERE project_id = 'pb1'"), /append-only/i);
  assert.equal((await getBudgetSummary(db, 'pb1')).committed, 43);

  // The ledger sum equals committed budget for every project.
  const sums = await db.query("SELECT project_id, SUM(amount) AS total FROM ledger_entry GROUP BY project_id ORDER BY project_id");
  assert.deepEqual(sums.rows.map((r) => ({ projectId: r.project_id, total: Number(r.total) })), [{ projectId: 'pb1', total: 43 }]);

  // Concurrent confirmations: cost is statistics-only, all three 90-point quotes succeed and are booked (270 total).
  await confirmAndRace(db, label);
}

async function confirmAndRace(db, label) {
  await db.query("INSERT INTO project (id, name, budget_limit) VALUES ('race1', '并发项目', 100)");
  const mk = (n) => createQuote(db, { projectId: 'race1', digest: 'race-' + n, rateVersion: 'rates-v1', expiresAt: '2099-01-01T00:00:00.000Z', items: [{ skillId: 'motion', operation: 'video.firstFrame', route: 'vid', zone: 'external', quantity: 30, unitAmount: 3 }] });
  const [qa, qb, qc] = await Promise.all([mk('a'), mk('b'), mk('c')]);
  const attempts = await Promise.all([
    confirmQuote(db, { projectId: 'race1', quoteId: qa.id, idempotencyKey: 'race-a' }).then((r) => ({ ok: true, r }), (e) => ({ ok: false, e })),
    confirmQuote(db, { projectId: 'race1', quoteId: qb.id, idempotencyKey: 'race-b' }).then((r) => ({ ok: true, r }), (e) => ({ ok: false, e })),
    confirmQuote(db, { projectId: 'race1', quoteId: qc.id, idempotencyKey: 'race-c' }).then((r) => ({ ok: true, r }), (e) => ({ ok: false, e })),
  ]);
  const wins = attempts.filter((a) => a.ok);
  assert.equal(wins.length, 3, label + ': all three concurrent confirmations succeed under statistics-only pricing');
  const raceSummary = await getBudgetSummary(db, 'race1');
  assert.equal(raceSummary.committed, 270);
  assert.equal(raceSummary.held, 270);
  assert.equal(raceSummary.available, 100 - 270);
  const rows = await db.query("SELECT COUNT(*) AS n FROM budget_reservation WHERE project_id = 'race1'");
  assert.equal(Number(rows.rows[0].n), 3);
}

test('sqlite: P1-07 budget, reservations and ledger contract (local default driver)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acme-budget-'));
  const db = createSqliteDatabase(join(dir, 'budget.sqlite'));
  try {
    await db.migrate();
    await runBudgetContract(db, 'sqlite');
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const pgUrl = process.env.DATABASE_URL && !/^sqlite:/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : undefined;
test('postgres: P1-07 budget, reservations and ledger contract (online / CI driver)', { skip: !pgUrl }, async () => {
  const url = pgUrl;
  const schema = 'acme_budget_' + randomUUID().replace(/-/g, '').slice(0, 12);
  const admin = new pg.Pool({ connectionString: url });
  await admin.query('CREATE SCHEMA ' + schema);
  const db = createPostgresDatabase(url, { options: '-c search_path=' + schema });
  try {
    await db.migrate();
    await runBudgetContract(db, 'postgres');
  } finally {
    await db.close();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  }
});
