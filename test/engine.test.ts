import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closeLot, minimumBid, placeBid, type Lot } from '../src/engine/auction.ts';

const open = (over: Partial<Lot> = {}): Lot => ({ startPrice: 1000, increment: 100, endsAt: 1_000_000, status: 'open', price: null, leader: null, leaderMax: null, seq: 0, ...over });
const T = 1000; // long before the end
const rules = { extendMs: 30_000 };

/** Plays bids one after another and returns the lot at the end. */
function play(lot: Lot, bids: Array<[bidder: string, max: number]>, at = T) {
  for (const [bidder, max] of bids) lot = placeBid(lot, bidder, max, at, rules).lot;
  return lot;
}

test('the first bidder leads at the start price, whatever their limit', () => {
  const r = placeBid(open(), 'asha', 5000, T, rules);
  assert.partialDeepStrictEqual(r.lot, { price: 1000, leader: 'asha', leaderMax: 5000, seq: 1 });
  assert.partialDeepStrictEqual(r.events, [{ seq: 1, kind: 'lead', by: 'asha', price: 1000, leader: 'asha', extended: false }]);
});

test('a higher limit takes the lead and pays one step above the old limit', () => {
  const lot = play(open(), [['asha', 2000], ['bina', 5000]]);
  assert.partialDeepStrictEqual(lot, { price: 2100, leader: 'bina', leaderMax: 5000 });
});

test('a lower limit pushes the price up but the leader stays', () => {
  const r = placeBid(play(open(), [['asha', 5000]]), 'bina', 2000, T, rules);
  assert.partialDeepStrictEqual(r.lot, { price: 2100, leader: 'asha', leaderMax: 5000 });
  assert.equal(r.events[0]?.kind, 'outbid');
  assert.equal(r.accepted, true); // the bid counted, it just did not win
});

test('nobody pays more than their limit, and a tie goes to whoever bid first', () => {
  assert.partialDeepStrictEqual(play(open(), [['asha', 2000], ['bina', 2050]]), { price: 2050, leader: 'bina' }); // one step would be 2100
  assert.partialDeepStrictEqual(play(open(), [['asha', 2000], ['bina', 1950]]), { price: 2000, leader: 'asha' });
  assert.partialDeepStrictEqual(play(open(), [['asha', 2000], ['bina', 2000]]), { price: 2000, leader: 'asha' });
});

test('the leader can raise their limit in silence, but not lower it', () => {
  const lot = play(open(), [['asha', 2000]]);
  const raised = placeBid(lot, 'asha', 6000, T, rules);
  assert.deepEqual(raised.events, []); // nothing for the others to see
  assert.partialDeepStrictEqual(raised.lot, { price: 1000, leaderMax: 6000, seq: 1 });
  assert.partialDeepStrictEqual(placeBid(lot, 'asha', 2000, T, rules), { accepted: false, refusal: 'not_higher', minimum: 2001 });
  assert.partialDeepStrictEqual(placeBid(lot, 'asha', 1500, T, rules), { accepted: false, refusal: 'not_higher' });
});

test('a bid below the next step is refused and told the minimum', () => {
  assert.partialDeepStrictEqual(placeBid(open(), 'asha', 999, T, rules), { accepted: false, refusal: 'too_low', minimum: 1000 });
  const lot = play(open(), [['asha', 5000], ['bina', 2000]]); // price 2100
  assert.equal(minimumBid(lot), 2200);
  const r = placeBid(lot, 'bina', 2199, T, rules);
  assert.partialDeepStrictEqual(r, { accepted: false, refusal: 'too_low', minimum: 2200 });
  assert.equal(r.lot, lot); // a refused bid changes nothing
});

test('a bid in the last moments moves the end, an early bid does not', () => {
  const lot = open({ endsAt: 100_000 });
  assert.equal(placeBid(lot, 'asha', 1000, 60_000, rules).lot.endsAt, 100_000);
  const late = placeBid(lot, 'asha', 1000, 99_000, rules);
  assert.equal(late.lot.endsAt, 129_000);
  assert.equal(late.events[0]?.extended, true);
  // Raising your own limit in silence must not move the clock: it would tell everyone you did it.
  assert.equal(placeBid(late.lot, 'asha', 9000, 128_500, rules).lot.endsAt, 129_000);
});

test('after the end nothing is accepted, and the lot closes exactly once', () => {
  const lot = play(open({ endsAt: 100_000 }), [['asha', 3000]]);
  assert.equal(placeBid(lot, 'bina', 9000, 100_000, rules).refusal, 'closed');
  assert.equal(closeLot(lot, 99_999), null);
  const closed = closeLot(lot, 100_000)!;
  assert.partialDeepStrictEqual(closed.lot, { status: 'sold', leader: 'asha', price: 1000, seq: 2 });
  assert.equal(closeLot(closed.lot, 200_000), null);
  assert.equal(placeBid(closed.lot, 'bina', 9000, 50_000, rules).refusal, 'closed');
  assert.equal(closeLot(open({ endsAt: 5 }), 10)!.lot.status, 'unsold');
});

test('10,000 random auctions: the rules of a fair sale always hold', () => {
  // A small random number maker with a fixed start, so a failure can be repeated.
  let seed = 20261223;
  const random = (n: number) => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32) * n | 0;

  for (let game = 0; game < 10_000; game++) {
    const increment = [1, 10, 50, 100, 250][random(5)]!;
    let lot = open({ startPrice: 100 + random(5000), increment, endsAt: 500_000 });
    const best = new Map<string, { max: number; order: number }>(); // each bidder's highest accepted limit and when they set it
    let at = 0;

    for (let i = 0, n = 1 + random(40); i < n; i++) {
      at += random(20_000);
      const bidder = `b${random(6)}`;
      const max = lot.startPrice - 200 + random(increment * 30 + 400);
      const before = lot;
      const r = placeBid(lot, bidder, max, at, rules);
      lot = r.lot;

      if (!r.accepted) {
        assert.equal(lot, before);
        assert.deepEqual(r.events, []);
        continue;
      }
      if (!best.has(bidder) || max > best.get(bidder)!.max) best.set(bidder, { max, order: i });
      assert.ok(lot.price! >= (before.price ?? lot.startPrice), 'the price went down');
      assert.ok(lot.price! <= lot.leaderMax!, 'the leader would pay more than their limit');
      assert.ok(lot.endsAt >= before.endsAt, 'the end moved backwards');
      assert.equal(lot.seq, before.seq + r.events.length);
    }

    const closed = closeLot(lot, lot.endsAt);
    if (!closed) continue; // every bid came after the end
    if (best.size === 0) {
      assert.equal(closed.lot.status, 'unsold');
      continue;
    }
    // The winner has the highest limit. Among equals, the one who set it first.
    const ranked = [...best].sort((a, b) => b[1].max - a[1].max || a[1].order - b[1].order);
    const [winner, top] = ranked[0]!;
    const second = ranked[1]?.[1].max;
    assert.equal(closed.lot.leader, winner, `game ${game}`);
    assert.equal(closed.lot.status, 'sold');
    // The winner pays at least the runner-up's limit, at most one step more, and never above their own.
    const price = closed.lot.price!;
    assert.ok(price <= top.max, `game ${game}: paid ${price}, limit ${top.max}`);
    assert.ok(price >= Math.min(lot.startPrice, top.max), `game ${game}`);
    if (second !== undefined) {
      assert.ok(price >= Math.min(second, top.max), `game ${game}: paid ${price}, runner-up ${second}`);
      assert.ok(price <= Math.max(lot.startPrice, second + increment), `game ${game}: paid ${price}, runner-up ${second}, step ${increment}`);
    } else assert.equal(price, lot.startPrice);
  }
});
