import assert from 'node:assert/strict';
import { test } from 'node:test';
import { botBid, botValue, CATALOG } from '../src/engine/bots.ts';
import { Hub, PAGE } from '../src/hub.ts';
import { addressKey, rateLimiter } from '../src/limits.ts';
import { cookie, sign, verify } from '../src/session.ts';
import { localBackend } from '../src/web/local.ts';
import { applyEvent, describe, needsConfirm, newKey, parseAmount, priceWidth, rupees, timeLeft } from '../src/web/view.ts';
import type { LotView, PublicEvent } from '../src/wire.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const event = (seq: number, over: Partial<PublicEvent> = {}): PublicEvent => ({ seq, kind: 'lead', by: { paddle: 12, bot: false }, leader: { paddle: 12, bot: false }, price: 1000 + seq * 100, endsAt: 5000, extended: false, at: 100 + seq, ...over });

test('a cookie cannot be made or changed without the secret', () => {
  const secret = 'a'.repeat(40);
  const id = '3f1c9a52-7d0e-4b5a-9c11-0a1b2c3d4e5f';
  const token = sign(secret, id);
  assert.equal(verify(secret, token), id);
  assert.equal(verify('b'.repeat(40), token), null, 'another secret');
  assert.equal(verify(secret, token.replace('3f1c', '3f1d')), null, 'another bidder, same signature');
  assert.equal(verify(secret, token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A')), null, 'changed signature');
  for (const junk of [undefined, '', '.', id, `${id}.`, `.${token}`, 'x'.repeat(5000), sign(secret, 'not-a-bidder-id')]) assert.equal(verify(secret, junk), null);
  assert.equal(cookie('a=1; paddle=xyz.abc; b=2', 'paddle'), 'xyz.abc');
  assert.equal(cookie('notpaddle=1', 'paddle'), undefined);
  assert.equal(cookie(undefined, 'paddle'), undefined);
});

test('the limiter lets a burst pass, then makes the caller wait, and forgets old callers', () => {
  let t = 0;
  const allow = rateLimiter(3, 60_000, () => t, 2);
  assert.deepEqual([allow('a'), allow('a'), allow('a')], [0, 0, 0]);
  assert.equal(allow('a'), 20, 'one new token every 20 seconds');
  assert.equal(allow('b'), 0, 'others are not affected');
  t += 20_000;
  assert.equal(allow('a'), 0);
  assert.equal(allow('a'), 20);
  // Only two callers are remembered. A third pushes out the one unheard for longest: "b".
  // "a" stays known and stays limited, so an attacker cannot wash a limit away by inventing callers.
  assert.equal(allow('c'), 0);
  assert.ok(allow('a') > 0);
  assert.equal(rateLimiter(0, 60_000)('anyone'), 0, 'zero switches the limit off');
  assert.equal(addressKey('::ffff:203.0.113.9'), '203.0.113.9');
  assert.equal(addressKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2', 'one home, many addresses, one count');
});

test('the hub gives every watcher every event once, in order', async () => {
  const log: PublicEvent[] = [];
  let reads = 0;
  const hub = new Hub(async (_lot, after) => {
    reads++;
    await sleep(5);
    return log.filter((e) => e.seq > after).slice(0, PAGE);
  });
  log.push(event(1), event(2));
  const early: number[] = [];
  const resumed: number[] = [];
  hub.watch(7, 0, () => true, (e) => early.push(...e.map((x) => x.seq)));
  hub.watch(7, 1, () => true, (e) => resumed.push(...e.map((x) => x.seq)));
  await sleep(40);
  assert.deepEqual([early, resumed], [[1, 2], [2]]);
  // A burst of wake-up calls becomes one read while one is running, plus one more for latecomers.
  reads = 0;
  log.push(event(3));
  for (let i = 0; i < 50; i++) void hub.wake(7);
  log.push(event(4));
  await sleep(40);
  assert.deepEqual([early, resumed], [[1, 2, 3, 4], [2, 3, 4]]);
  assert.ok(reads <= 3, `${reads} reads for 50 calls`);
  assert.equal(hub.size, 2);
});

test('a busy watcher is skipped, never flooded, and catches up when it is free', async () => {
  const log = Array.from({ length: 1200 }, (_, i) => event(i + 1));
  let broken = false;
  const hub = new Hub(async (_lot, after) => {
    if (broken) throw new Error('database away');
    await sleep(1);
    return log.filter((e) => e.seq > after).slice(0, PAGE);
  });
  // A phone on a bad network: after each batch it needs a while before it can take the next.
  let free = true;
  const slow: number[][] = [];
  hub.watch(1, 0, () => free, (e) => {
    slow.push(e.map((x) => x.seq));
    free = false;
  });
  // And somebody who is up to date and just wants the news.
  const live: number[] = [];
  const stop = hub.watch(1, 1200, () => true, (e) => live.push(...e.map((x) => x.seq)));
  await sleep(30);
  assert.deepEqual(slow.map((batch) => batch.length), [500], 'one batch, then nothing while it is busy');
  log.push(event(1201));
  await hub.wake(1);
  assert.deepEqual(live, [1201], 'the news did not wait for the slow one');
  assert.equal(slow.length, 1);
  for (let i = 0; i < 3; i++) {
    free = true; // its connection drained: the server calls wake
    await hub.wake(1);
  }
  assert.deepEqual(slow.map((batch) => batch.length), [500, 500, 201]);
  assert.deepEqual(slow.flat(), log.map((e) => e.seq), 'every event once, in order');

  // The database is away for a moment: nothing breaks, the regular check picks it up.
  broken = true;
  log.push(event(1202));
  await hub.wake(1); // must not throw
  assert.deepEqual(live, [1201]);
  broken = false;
  hub.wakeAll();
  await sleep(20);
  assert.deepEqual(live, [1201, 1202]);
  stop();
  log.push(event(1203));
  await hub.wake(1);
  assert.deepEqual(live, [1201, 1202], 'nothing after it stopped watching');
  assert.equal(hub.size, 1);
});

test('rupees, clocks and typed amounts', () => {
  assert.deepEqual([rupees(500), rupees(265000), rupees(12500000)], ['₹500', '₹2,65,000', '₹1,25,00,000']);
  assert.deepEqual([timeLeft(65_000), timeLeft(9_001), timeLeft(400), timeLeft(0), timeLeft(-5000), timeLeft(3_600_000 * 2 + 600_000)], ['1:05', '0:10', '0:01', '0:00', '0:00', '2 h 10 min']);
  assert.deepEqual(['25000', ' 2,65,000 ', '₹500', '0', '', '12.5', '-5', 'abc', '99999999999', '1000000001'].map(parseAmount), [25000, 265000, 500, null, null, null, null, null, null, null]);
  // 358 px is the room for the price on a common phone. No price may come out wider than that, or tiny.
  for (const n of [1, 500, 8888, 44_000, 250_000, 8_888_888, 123_456_789, 1_000_000_000]) {
    const size = Math.min(184, 358 / priceWidth(rupees(n)));
    assert.ok(size * priceWidth(rupees(n)) <= 358.01 && size >= 56, `${rupees(n)} at ${size.toFixed(0)} px`);
  }
  const keys = new Set(Array.from({ length: 500 }, newKey));
  assert.equal(keys.size, 500);
  assert.match([...keys][0]!, /^[0-9a-f]{32}$/);
});

test('the page keeps the lot right whatever order events arrive in', () => {
  const lot: LotView = { id: 1, title: 'Seed drill', detail: '', startPrice: 1000, increment: 100, endsAt: 5000, status: 'open', price: null, leader: null, seq: 0, minimum: 1000 };
  const one = applyEvent(lot, event(1));
  assert.partialDeepStrictEqual(one, { seq: 1, price: 1100, minimum: 1200, leader: { paddle: 12 } });
  assert.equal(applyEvent(one, event(1, { price: 9 })), one, 'a repeated event changes nothing');
  const three = applyEvent(one, event(3, { endsAt: 9000 })); // event 2 got lost: 3 still carries the whole state
  assert.partialDeepStrictEqual(three, { seq: 3, price: 1300, endsAt: 9000 });
  assert.equal(applyEvent(three, event(2)), three, 'a late old event cannot turn the clock back');
  assert.partialDeepStrictEqual(applyEvent(three, event(4, { kind: 'sold', by: null })), { status: 'sold', seq: 4 });
  assert.deepEqual([needsConfirm(1200, one), needsConfirm(3500, one), needsConfirm(3600, one)], [false, false, true]);
});

test('each line of the story is written for the person reading it', () => {
  const bot = { paddle: 11, bot: true };
  const [me, other] = [{ paddle: 15, bot: false }, { paddle: 12, bot: false }];
  const say = (e: Partial<PublicEvent>, before = null as typeof me | null) => describe(event(1, { price: 2000, ...e }), 15, before);
  assert.deepEqual(say({ by: me, leader: me }), { text: 'You lead at ₹2,000.', mine: true });
  assert.deepEqual(say({ by: other, leader: other }), { text: 'Paddle 12 leads at ₹2,000.', mine: false });
  assert.deepEqual(say({ by: bot, leader: bot }, me), { text: 'Paddle 11 (bot) took the lead from you. The price is now ₹2,000.', mine: true });
  assert.deepEqual(say({ kind: 'outbid', by: me, leader: bot }), { text: 'You bid, but paddle 11 (bot) had a higher limit. The price is now ₹2,000.', mine: true });
  assert.deepEqual(say({ kind: 'outbid', by: other, leader: me, extended: true }, me), { text: 'Paddle 12 bid against you. You still lead. The price is now ₹2,000. Time was added.', mine: true });
  assert.deepEqual(say({ kind: 'outbid', by: other, leader: bot }), { text: 'Paddle 12 bid, but paddle 11 (bot) had a higher limit. The price is now ₹2,000.', mine: false });
  assert.deepEqual(say({ kind: 'sold', by: null, leader: me }, me), { text: 'Sold to you for ₹2,000.', mine: true });
  assert.deepEqual(say({ kind: 'sold', by: null, leader: other }), { text: 'Sold to paddle 12 for ₹2,000.', mine: false });
  assert.deepEqual(say({ kind: 'unsold', by: null, leader: null, price: null }), { text: 'Closed. Nobody bid.', mine: false });
  assert.equal(describe(event(1), null, null).mine, false, 'a visitor without a paddle is nobody');
});

test('bots never pay more than a lot is worth to them, and get busy near the end', () => {
  for (const item of CATALOG) {
    for (let bot = 0; bot < 4; bot++) {
      const value = botValue(3, bot, item.startPrice, item.increment);
      assert.ok(value >= item.startPrice && value <= item.startPrice * 1.5 + item.increment && value % item.increment === 0);
      for (let i = 0; i < 200; i++) {
        const offer = botBid({ minimum: item.startPrice + i * item.increment, increment: item.increment, endsAt: 5000 }, value, 0, () => 0);
        if (offer !== null) assert.ok(offer <= value && offer >= item.startPrice + i * item.increment);
      }
    }
  }
  const lot = { minimum: 1000, increment: 100, endsAt: 100_000 };
  const count = (now: number) => {
    let seed = 5;
    const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    return Array.from({ length: 2000 }, () => botBid(lot, 5000, now, random)).filter((x) => x !== null).length;
  };
  assert.ok(count(95_000) > count(10_000) * 5);
  assert.equal(botBid({ ...lot, minimum: 6000 }, 5000, 99_000, () => 0), null);
});

test('the sample room in the browser plays a whole auction by the same rules', async () => {
  let now = 1_000_000;
  let seed = 3;
  const room = localBackend(() => now, () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32));
  assert.equal(await room.me(), null);
  assert.deepEqual(await room.bid(1, 500_000, 'key-before-joining'), { ok: false, why: 'paddle' });
  assert.deepEqual(await room.join(), { paddle: 15 });
  const first = await room.lots();
  assert.equal(first.lots.length, 3);
  assert.ok(first.lots.every((l) => l.status === 'open') && first.demo && first.extendMs === 30_000);

  const seen: PublicEvent[] = [];
  const stop = room.watch(1, 0, (e) => seen.push(...e), () => {});
  const answer = await room.bid(1, 900_000, 'my-first-bid-key');
  assert.partialDeepStrictEqual(answer, { ok: true, answer: { accepted: true, leading: true, yourLimit: 900_000 } });
  assert.deepEqual(await room.bid(1, 900_000, 'my-first-bid-key'), answer, 'the same key gets the same answer');
  assert.deepEqual(await room.bid(2, 900_000, 'my-first-bid-key'), { ok: false, why: 'error' });
  assert.deepEqual(await room.bid(99, 900_000, 'no-such-lot-key'), { ok: false, why: 'gone' });
  assert.equal((await room.lot(1))!.yourLimit, 900_000);

  // Ten minutes pass, one second at a time. Bots bid, time gets added, lots close, new lots open.
  for (let i = 0; i < 600; i++) {
    now += 1000;
    room.step();
  }
  await sleep(0);
  const lot = (await room.lot(1))!.lot;
  assert.equal(lot.status, 'sold');
  assert.deepEqual(lot.leader, { paddle: 15, bot: false }, 'nobody could pass a limit of nine lakh');
  assert.ok(lot.price! < 900_000, 'and we paid less than our limit');
  assert.deepEqual(seen.map((e) => e.seq), seen.map((_, i) => i + 1));
  assert.equal(seen.at(-1)!.kind, 'sold');
  assert.ok(seen.every((e) => JSON.stringify(e).includes('900000') === false), 'the limit is in no event');
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i]!.price! >= seen[i - 1]!.price! && seen[i]!.endsAt >= seen[i - 1]!.endsAt);
  const later = await room.lots();
  assert.equal(later.lots.filter((l) => l.status === 'open').length, 3, 'three lots are always open');
  assert.ok(later.lots.some((l) => l.status === 'sold' && l.leader?.bot), 'bots won something too');
  assert.partialDeepStrictEqual(await room.bid(1, 950_000, 'too-late-bid-key'), { ok: true, answer: { accepted: false, refusal: 'closed' } });
  stop();

  // The page is replaced by a newer copy: the new one carries on from what the old one saved.
  const quiet = () => 1; // with this "dice" no bot ever bids, so the copy must show exactly what was saved
  const copy = localBackend(() => now, quiet, JSON.parse(JSON.stringify(room.save())));
  assert.deepEqual(await copy.me(), { paddle: 15 });
  assert.deepEqual((await copy.lots()).lots, later.lots);
  assert.deepEqual((await copy.lot(1))!.lot, lot);
  // Rubbish instead of a saved room is ignored, and a fresh room opens.
  for (const junk of [null, 'text', { kept: 'no' }, { kept: [{ id: 7 }] }, { joined: true }]) {
    const fresh = localBackend(() => now, Math.random, junk);
    assert.equal(await fresh.me(), null);
    assert.equal((await fresh.lots()).lots.length, 3);
  }
});
