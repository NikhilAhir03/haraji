import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { audit, auditAll } from '../src/audit.ts';
import { connect, migrate, type Db } from '../src/db.ts';
import { bid, closeDue, createBidder, createLot, eventsAfter, getLot, listLots, myLimit, type BidAnswer, type Bidder } from '../src/store.ts';

// These tests need a real Postgres, because the thing under test is its row lock.
const url = process.env.TEST_DATABASE_URL;
const skip = url ? false : 'set TEST_DATABASE_URL to a Postgres database to run this';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const HOUR = 3_600_000;

let db: Db;
before(async () => {
  if (!url) return;
  db = connect(url, 30);
  await migrate(db);
});
beforeEach(async () => { if (url) await db.query('truncate events, bids, lots, bidders restart identity cascade'); });
after(() => db?.close());

const people = (n: number) => Promise.all(Array.from({ length: n }, () => createBidder(db)));
const lotFor = (lastsMs = HOUR) => createLot(db, { title: 'Mahindra 575 DI tractor', startPrice: 1000, increment: 100, lastsMs });
const ok = (a: BidAnswer | string): BidAnswer => { assert.equal(typeof a, 'object'); return a as BidAnswer; };

test('300 bids at the same moment end in one consistent result', { skip }, async () => {
  const lot = await lotFor();
  const bidders = await people(60);
  let seed = 7;
  const random = (n: number) => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32) * n | 0;
  const plan = Array.from({ length: 300 }, (_, i) => ({ who: bidders[random(60)]!, max: 1000 + random(400) * 50, key: `storm-${i}-key` }));
  const answers = await Promise.all(plan.map((p) => bid(db, p.who, lot.id, p.max, p.key)));
  assert.ok(answers.every((a) => typeof a === 'object'));

  const events = await eventsAfter(db, lot.id, 0, 1000);
  assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i + 1)); // 1, 2, 3 ... no gap, no repeat
  for (let i = 1; i < events.length; i++) assert.ok(events[i]!.price! > events[i - 1]!.price!, 'every event raises the price');
  for (const e of events) assert.ok(Number.isInteger(e.by?.paddle) && Number.isInteger(e.leader?.paddle), 'every event names who bid and who leads');

  // Work out who should have won from the bids, in the order the database served them.
  const rows = await db.query('select bidder, max, accepted from bids where lot_id = $1 order by ord', [lot.id]);
  assert.equal(rows.length, 300);
  const best = new Map<string, { max: number; order: number }>();
  rows.forEach((r, i) => { if (r.accepted && (!best.has(r.bidder) || r.max > best.get(r.bidder)!.max)) best.set(r.bidder, { max: r.max, order: i }); });
  const ranked = [...best].sort((a, b) => b[1].max - a[1].max || a[1].order - b[1].order);
  const [state] = await db.query('select leader, leader_max, price, seq from lots where id = $1', [lot.id]);
  assert.equal(state!.leader, ranked[0]![0]);
  assert.equal(state!.leader_max, ranked[0]![1].max);
  assert.ok(state!.price >= Math.min(ranked[1]![1].max, state!.leader_max) && state!.price <= ranked[1]![1].max + 100);
  assert.equal(state!.seq, events.length);
  assert.equal(events.at(-1)!.price, state!.price);
  assert.equal(answers.filter((a) => (a as BidAnswer).leading).length >= 1, true);
  // And the strongest check: rebuild the lot from the bid log alone. It must match what is stored.
  assert.deepEqual(await audit(db, lot.id), { lot: lot.id, bids: 300, events: events.length, problems: [] });
});

test('the same request sent eight times is one bid with one answer', { skip }, async () => {
  const lot = await lotFor();
  const [asha, bina] = await people(2);
  ok(await bid(db, bina!, lot.id, 1500, 'bina-first-bid'));
  const answers = await Promise.all(Array.from({ length: 8 }, () => bid(db, asha!, lot.id, 3000, 'asha-double-tap')));
  for (const a of answers) assert.deepEqual(a, answers[0]);
  assert.partialDeepStrictEqual(answers[0], { accepted: true, leading: true, price: 1600, yourLimit: 3000 });
  assert.equal((await db.query('select count(*)::int as n from bids where bidder = $1', [asha!.id]))[0]!.n, 1);
  assert.equal((await eventsAfter(db, lot.id, 0)).length, 2);
  // Much later, after others have bid, the old key still gets the old answer and changes nothing.
  ok(await bid(db, bina!, lot.id, 9000, 'bina-second-bid'));
  assert.deepEqual(await bid(db, asha!, lot.id, 3000, 'asha-double-tap'), answers[0]);
  assert.equal((await getLot(db, lot.id))!.leader!.paddle, bina!.paddle);
  // A key belongs to one lot.
  assert.equal(await bid(db, asha!, (await lotFor()).id, 3000, 'asha-double-tap'), 'key_reused');
  assert.equal(await bid(db, asha!, 999_999, 3000, 'another-key-1'), 'no_lot');
});

test('a bid that waited behind another bid sees the leader that bid produced', { skip }, async () => {
  // This is the bug the audit caught. The second bid starts while the first still holds the lot.
  // When the lock is released, the second must work with the new leader, not with a stale read.
  const lot = await lotFor();
  const [asha, bina] = await people(2);
  let second!: Promise<unknown>;
  await db.tx(async (q) => {
    await q.query('select 1 from lots where id = $1 for update', [lot.id]);
    second = bid(db, bina!, lot.id, 2000, 'bina-waits-here'); // blocks on the lock
    await sleep(150);
    // Meanwhile, inside the lock: Asha takes the lead with a higher limit.
    await q.query('update lots set price = start_price, leader = $2, leader_max = 5000, seq = 1 where id = $1', [lot.id, asha!.id]);
  });
  assert.partialDeepStrictEqual(await second, { accepted: true, leading: false, price: 2100 });
  assert.partialDeepStrictEqual((await eventsAfter(db, lot.id, 0)).at(-1), { seq: 2, kind: 'outbid', by: { paddle: bina!.paddle, bot: false }, leader: { paddle: asha!.paddle, bot: false } });
});

test("nobody else ever sees the leader's limit", { skip }, async () => {
  const lot = await lotFor();
  const [asha, bina] = await people(2);
  ok(await bid(db, asha!, lot.id, 987_654, 'asha-secret-limit'));
  const toBina = ok(await bid(db, bina!, lot.id, 2000, 'bina-tries-2000'));
  const everything = JSON.stringify([toBina, await getLot(db, lot.id), await listLots(db), await eventsAfter(db, lot.id, 0)]);
  assert.ok(!everything.includes('987654'), 'the limit leaked');
  assert.equal(toBina.yourLimit, null);
  assert.equal(await myLimit(db, lot.id, bina!.id), null);
  assert.equal(await myLimit(db, lot.id, asha!.id), 987_654); // only the leader can ask for it
});

test('a late bid moves the end, then the lot closes exactly once', { skip }, async () => {
  const rules = { extendMs: 1200 };
  const lot = await lotFor(500);
  const [asha, bina] = await people(2);
  const first = ok(await bid(db, asha!, lot.id, 5000, 'asha-late-bid-1', rules));
  assert.ok(first.endsAt > lot.endsAt + 500, 'the end did not move');
  assert.equal((await eventsAfter(db, lot.id, 0))[0]!.extended, true);
  assert.equal(await closeDue(db), 0); // not yet
  await sleep(first.endsAt - Date.now() + 150);
  assert.deepEqual(await Promise.all(Array.from({ length: 6 }, () => closeDue(db))).then((n) => n.reduce((a, b) => a + b)), 1);
  const events = await eventsAfter(db, lot.id, 0);
  assert.partialDeepStrictEqual(events.at(-1), { kind: 'sold', price: 1000, leader: { paddle: asha!.paddle, bot: false } });
  assert.equal(events.filter((e) => e.kind === 'sold').length, 1);
  assert.partialDeepStrictEqual(ok(await bid(db, bina!, lot.id, 9000, 'bina-too-late-1', rules)), { accepted: false, refusal: 'closed', leading: false });
  assert.deepEqual((await audit(db, lot.id, rules)).problems, []);
});

test('a bid that arrives after the end closes the lot itself', { skip }, async () => {
  const lot = await lotFor(150);
  const [asha] = await people(1);
  await sleep(250); // the closer has not run
  assert.partialDeepStrictEqual(ok(await bid(db, asha!, lot.id, 5000, 'asha-after-end')), { accepted: false, refusal: 'closed' });
  assert.equal((await getLot(db, lot.id))!.status, 'unsold');
  assert.equal(await closeDue(db), 0);
  assert.deepEqual((await eventsAfter(db, lot.id, 0)).map((e) => e.kind), ['unsold']);
  assert.deepEqual((await audit(db, lot.id)).problems, []);
});

test('ten closers at once close forty lots once each', { skip }, async () => {
  const [asha] = await people(1);
  const lots = await Promise.all(Array.from({ length: 40 }, () => lotFor(300)));
  await Promise.all(lots.slice(0, 20).map((l, i) => bid(db, asha!, l.id, 2000, `asha-on-lot-${i}`, { extendMs: 0 })));
  await sleep(450);
  const counts = await Promise.all(Array.from({ length: 10 }, () => closeDue(db)));
  assert.equal(counts.reduce((a, b) => a + b), 40);
  const kinds = await db.query(`select data ->> 'kind' as kind, count(*)::int as n from events where data ->> 'kind' in ('sold', 'unsold') group by 1 order by 1`);
  assert.deepEqual(kinds, [{ kind: 'sold', n: 20 }, { kind: 'unsold', n: 20 }]);
  assert.partialDeepStrictEqual(await auditAll(db, { extendMs: 0 }), { lots: 40, bids: 20, problems: [] });
});

test('the audit notices a lot that was changed behind the back of the rules', { skip }, async () => {
  const lot = await lotFor();
  const [asha, bina] = await people(2);
  ok(await bid(db, asha!, lot.id, 3000, 'asha-honest-bid'));
  ok(await bid(db, bina!, lot.id, 2000, 'bina-honest-bid'));
  assert.deepEqual((await audit(db, lot.id)).problems, []);
  await db.query('update lots set price = 1500 where id = $1', [lot.id]); // somebody "fixes" the price by hand
  assert.match((await audit(db, lot.id)).problems.join(), /price: the bids give 2100, the database holds 1500/);
  await db.query('update lots set price = 2100, leader = $2 where id = $1', [lot.id, bina!.id]); // or hands the lot to a friend
  assert.match((await audit(db, lot.id)).problems.join(), /leader/);
});

test('the database itself refuses an impossible lot', { skip }, async () => {
  const lot = await lotFor();
  const [asha] = await people(1);
  ok(await bid(db, asha!, lot.id, 2000, 'asha-normal-bid'));
  await assert.rejects(db.query('update lots set price = 5000 where id = $1', [lot.id]), /price_in_range/); // above the leader's limit
  await assert.rejects(db.query('update lots set leader = null where id = $1', [lot.id]), /leader_all_or_nothing/);
  await assert.rejects(db.query(`update lots set status = 'unsold' where id = $1`, [lot.id]), /unsold_has_no_leader/);
  await assert.rejects(db.query(`insert into events (lot_id, seq, data) values ($1, 1, '{}')`, [lot.id]), /events_pkey/); // an event number can be used once
});
