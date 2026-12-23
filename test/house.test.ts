import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { auditAll } from '../src/audit.ts';
import type { Db } from '../src/db.ts';
import { runHouse } from '../src/house.ts';
import { bid, createBidder, createLot, listLots, postgresStore } from '../src/store.ts';
import { openDb, skip, sleep, url, wipe } from './helpers.ts';

let db: Db;
before(async () => { if (url) db = await openDb(); });
beforeEach(async () => { if (url) await wipe(db); });
after(() => db?.close());

test('demonstration mode: three sample lots stay open, bots are marked, and several servers do not multiply it', { skip }, async () => {
  // A lot that closed two days ago, with a bid: the house clears such things away.
  const old = await createLot(db, { title: 'Sold the day before yesterday', startPrice: 1000, increment: 100, lastsMs: 60_000 });
  const visitor = await createBidder(db);
  await bid(db, visitor, old.id, 1500, 'a-bid-long-ago');
  await db.query(`update lots set status = 'sold', planned_end = planned_end - 172800000, ends_at = ends_at - 172800000 where id = $1`, [old.id]);

  const stop = new AbortController();
  const rules = { extendMs: 30_000 };
  const houses = Array.from({ length: 4 }, () => runHouse(postgresStore(db, rules), stop.signal)); // as if four servers were running
  await sleep(4200);
  stop.abort();
  await Promise.all(houses);

  const lots = await listLots(db);
  assert.equal(lots.filter((l) => l.status === 'open').length, 3, 'exactly three open lots, not twelve');
  assert.ok(!lots.some((l) => l.id === old.id), 'the old lot is gone');
  assert.equal((await db.query('select count(*)::int as n from bids where lot_id = $1', [old.id]))[0]!.n, 0);
  const bots = await db.query('select paddle from bidders where bot');
  assert.equal(bots.length, 4, 'four bots, not sixteen');
  const leaders = lots.filter((l) => l.leader);
  assert.ok(leaders.every((l) => l.leader!.bot), 'whoever leads a sample lot here is marked as a bot');
  assert.deepEqual((await auditAll(db, rules)).problems, []);
});
