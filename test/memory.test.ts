// The site with no database: everything in the server's memory. These tests need nothing installed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runHouse } from '../src/house.ts';
import { memoryStore } from '../src/memory.ts';
import { bid, createBidder, createLot, eventsAfter, postgresStore, type Store } from '../src/store.ts';
import { HOUR, openDb, serveStore, sleep, until, url, visitor, watch, wipe } from './helpers.ts';

const tractor = (store: Store, lastsMs = HOUR) => store.createLot({ title: 'Mahindra 575 DI tractor', detail: '45 HP', startPrice: 1000, increment: 100, lastsMs });

test('with no database the whole site still works: paddles, bids, live news', async () => {
  const store = memoryStore();
  const s = await serveStore(store);
  try {
    const lot = await tractor(store);
    const [asha, bina] = [visitor(s.base), visitor(s.base)];
    const [pa, pb] = [await asha.join(), await bina.join()];
    assert.deepEqual([pa, pb], [11, 12]);
    const w = await watch(s.base, lot.id);

    const first = await asha.call(`/api/lots/${lot.id}/bids`, { method: 'POST', json: { max: 987_654, key: 'asha-key-0001' } });
    assert.deepEqual(first.body, { accepted: true, leading: true, yourLimit: 987_654, price: 1000, endsAt: lot.endsAt });
    assert.deepEqual(await bina.bid(lot.id, 2000, 'bina-key-0001'), { accepted: true, leading: false, yourLimit: null, price: 2100, endsAt: lot.endsAt });
    assert.partialDeepStrictEqual(await bina.bid(lot.id, 2100, 'bina-key-0002'), { accepted: false, refusal: 'too_low', minimum: 2200 });
    // The same request again gets the same answer, letter for letter, and changes nothing.
    assert.equal((await asha.call(`/api/lots/${lot.id}/bids`, { method: 'POST', json: { max: 987_654, key: 'asha-key-0001' } })).text, first.text);
    // Bina sends Asha's key: she gets an answer of her own, not Asha's.
    assert.partialDeepStrictEqual(await bina.bid(lot.id, 2300, 'asha-key-0001'), { accepted: true, leading: false, yourLimit: null, price: 2400 });
    assert.equal((await asha.call(`/api/lots/${(await tractor(store)).id}/bids`, { method: 'POST', json: { max: 5000, key: 'asha-key-0001' } })).status, 409);
    assert.equal((await asha.call('/api/lots/999/bids', { method: 'POST', json: { max: 5000, key: 'asha-key-0002' } })).status, 404);

    await until(() => w.events.length === 3);
    assert.deepEqual(w.events.map((e) => [e.seq, e.kind, e.by!.paddle, e.leader!.paddle, e.price]), [[1, 'lead', pa, pa, 1000], [2, 'outbid', pb, pa, 2100], [3, 'outbid', pb, pa, 2400]]);
    const forAsha = (await asha.call(`/api/lots/${lot.id}`)).body;
    const forBina = await bina.call(`/api/lots/${lot.id}`);
    assert.partialDeepStrictEqual(forAsha, { yourLimit: 987_654, lot: { price: 2400, leader: { paddle: pa, bot: false }, seq: 3, minimum: 2500 } });
    const seenByBina = [forBina.text, w.raw, (await bina.call('/api/lots')).text, (await bina.call(`/api/lots/${lot.id}/history`)).text].join('\n');
    assert.ok(!seenByBina.includes('987654'), 'the limit leaked');
    // A watcher that comes back gets exactly what it missed.
    const back = await watch(s.base, lot.id, { lastEventId: 1 });
    await until(() => back.events.length === 2);
    assert.deepEqual(back.events, w.events.slice(1));
    assert.deepEqual((await (await fetch(`${s.base}/health`)).json()), { ok: true });
    w.close();
    back.close();
  } finally {
    await s.close();
  }
});

test('500 bids at once in memory: one consistent result, and repeats change nothing', async () => {
  const store = memoryStore();
  const lot = await tractor(store);
  const people = await Promise.all(Array.from({ length: 50 }, () => store.createBidder()));
  let seed = 9;
  const random = (n: number) => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32) * n | 0;
  const plan = Array.from({ length: 500 }, (_, i) => ({ who: people[random(50)]!, max: 1000 + random(500) * 50, key: `storm-${i}-key` }));
  const answers = await Promise.all(plan.map((p) => store.bid(p.who, lot.id, p.max, p.key)));
  const again = await Promise.all(plan.map((p) => store.bid(p.who, lot.id, p.max, p.key)));
  assert.deepEqual(again, answers);
  const events = await store.eventsAfter(lot.id, 0, 1000);
  assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i + 1));
  for (let i = 1; i < events.length; i++) assert.ok(events[i]!.price! > events[i - 1]!.price!);
  // The winner is the highest limit, and of equal limits the first one. In memory, bids are judged in the order they were made.
  const best = plan.reduce((top, p) => (p.max > top.max ? p : top));
  const state = (await store.getLot(lot.id))!;
  assert.equal(state.leader!.paddle, best.who.paddle);
  assert.equal(await store.myLimit(lot.id, best.who.id), best.max);
  assert.equal(state.seq, events.length);
});

test('in memory a late bid adds time, the lot closes once, and old lots can be forgotten', async () => {
  let now = 1_000_000;
  const store = memoryStore({ extendMs: 30_000 }, () => now);
  const lot = await tractor(store, 60_000);
  const [asha, bina] = [await store.createBidder(), await store.createBidder()];
  now += 45_000; // fifteen seconds before the end
  assert.partialDeepStrictEqual(await store.bid(asha, lot.id, 5000, 'asha-late-bid-1'), { accepted: true, endsAt: now + 30_000 });
  now += 29_999;
  assert.equal(await store.closeDue(), 0);
  now += 1;
  assert.equal(await store.closeDue(), 1);
  assert.equal(await store.closeDue(), 0);
  assert.partialDeepStrictEqual(await store.bid(bina, lot.id, 9000, 'bina-too-late-1'), { accepted: false, refusal: 'closed' });
  assert.deepEqual((await store.eventsAfter(lot.id, 0)).map((e) => [e.kind, e.extended]), [['lead', true], ['sold', false]]);
  // A bid after the end closes the lot itself, when the closer has not come by yet.
  const second = await tractor(store, 1000);
  now += 5000;
  assert.partialDeepStrictEqual(await store.bid(asha, second.id, 5000, 'asha-after-end-1'), { accepted: false, refusal: 'closed' });
  assert.equal((await store.getLot(second.id))!.status, 'unsold');

  now += 90_000_000; // more than a day later
  const fresh = await tractor(store);
  await store.forget(86_400_000);
  assert.deepEqual((await store.listLots()).map((l) => l.id), [fresh.id]);
  assert.equal(await store.getLot(lot.id), null);
  assert.partialDeepStrictEqual(await store.bid(asha, fresh.id, 5000, 'asha-late-bid-1'), { accepted: true }, 'its old keys were forgotten with it');
});

test('demonstration mode runs in memory too', async () => {
  const store = memoryStore();
  const stop = new AbortController();
  const house = runHouse(store, stop.signal);
  await sleep(2300);
  stop.abort();
  await house;
  const lots = await store.listLots();
  assert.equal(lots.filter((l) => l.status === 'open').length, 3);
  assert.equal((await store.bots(4)).length, 4);
  assert.ok(lots.every((l) => !l.leader || l.leader.bot));
});

test('memory and Postgres tell the same story for the same bids', { skip: url ? false : 'set TEST_DATABASE_URL to compare with Postgres' }, async () => {
  const db = await openDb(5);
  try {
    await wipe(db);
    const memory = memoryStore();
    const real = postgresStore(db);
    const lots = [await tractor(memory), await createLot(db, { title: 'Mahindra 575 DI tractor', detail: '45 HP', startPrice: 1000, increment: 100, lastsMs: HOUR })];
    const inMemory = await Promise.all(Array.from({ length: 12 }, () => memory.createBidder()));
    const inPostgres = [];
    for (let i = 0; i < 12; i++) inPostgres.push(await createBidder(db)); // one by one, so paddles come in the same order
    let seed = 21;
    const random = (n: number) => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32) * n | 0;
    for (let i = 0; i < 300; i++) {
      const [who, max, key] = [random(12), 900 + i * 30 + random(40) * 50, `same-story-${i % 250}`]; // people go higher as the sale goes on. Some keys repeat
      const a = await memory.bid(inMemory[who]!, lots[0]!.id, max, key);
      const b = await bid(db, inPostgres[who]!, lots[1]!.id, max, key);
      // The answers differ only in the end time, because the two lots were created at different moments.
      assert.deepEqual({ ...(a as object), endsAt: 0 }, { ...(b as object), endsAt: 0 }, `bid ${i}`);
    }
    const strip = (events: { endsAt: number; at: number }[]) => events.map((e) => ({ ...e, endsAt: 0, at: 0 }));
    const story = await memory.eventsAfter(lots[0]!.id, 0, 1000);
    assert.ok(story.length > 20);
    assert.deepEqual(strip(story), strip(await eventsAfter(db, lots[1]!.id, 0, 1000)));
    assert.deepEqual({ ...(await memory.getLot(lots[0]!.id)), endsAt: 0, id: 0 }, { ...(await real.getLot(lots[1]!.id)), endsAt: 0, id: 0 });
  } finally {
    await db.close();
  }
});
