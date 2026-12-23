// The auction kept in this process's memory instead of in Postgres. For trying the site out and for
// a small demonstration: one server only, and everything is gone when it stops.
//
// It is the same rule engine. JavaScript runs one thing at a time, and nothing in here waits in the
// middle of a bid, so bids are judged one after the other without any lock.
import { randomUUID } from 'node:crypto';
import { closeLot, minimumBid, placeBid, RULES, type Lot, type Outcome, type Rules } from './engine/auction.ts';
import type { Bidder, NewLot, Store } from './store.ts';
import type { BidAnswer, LotView, PublicEvent, Who } from './wire.ts';

interface Kept { id: number; title: string; detail: string; lot: Lot; events: PublicEvent[] }

/** Answers to old requests are kept for repeats. Beyond this many, the oldest are forgotten. */
const MAX_ANSWERS = 100_000;

export function memoryStore(rules: Rules = RULES, clock: () => number = Date.now): Store {
  const bidders = new Map<string, Bidder>();
  const lots = new Map<number, Kept>();
  const answers = new Map<string, { lot: number; answer: BidAnswer }>();
  const listeners = new Set<(lot: number) => void>();
  const running = new Set<number>();
  let nextPaddle = 11;
  let nextLot = 1;

  const who = (id: string | null): Who | null => {
    const b = id === null ? undefined : bidders.get(id);
    return b ? { paddle: b.paddle, bot: b.bot } : null;
  };
  const view = (k: Kept): LotView => ({
    id: k.id, title: k.title, detail: k.detail, startPrice: k.lot.startPrice, increment: k.lot.increment, endsAt: k.lot.endsAt,
    status: k.lot.status, price: k.lot.price, leader: who(k.lot.leader), seq: k.lot.seq, minimum: minimumBid(k.lot),
  });
  /** Keeps the new state and its events, and tells whoever is listening. */
  const record = (k: Kept, out: Pick<Outcome, 'lot' | 'events'>) => {
    k.lot = out.lot;
    k.events.push(...out.events.map((e) => ({ ...e, by: who(e.by), leader: who(e.leader) })));
    if (out.events.length) for (const wake of listeners) wake(k.id);
  };

  return {
    memory: true,
    rules,
    now: async () => clock(),
    ping: async () => {},

    async createBidder(bot = false) {
      const b: Bidder = { id: randomUUID(), paddle: nextPaddle++, bot };
      bidders.set(b.id, b);
      return b;
    },
    findBidder: async (id) => bidders.get(id) ?? null,
    async bots(count) {
      const have = [...bidders.values()].filter((b) => b.bot).slice(0, count);
      while (have.length < count) have.push(await this.createBidder(true));
      return have;
    },

    async createLot(l: NewLot) {
      const k: Kept = { id: nextLot++, title: l.title, detail: l.detail ?? '', events: [], lot: { startPrice: l.startPrice, increment: l.increment, endsAt: clock() + l.lastsMs, status: 'open', price: null, leader: null, leaderMax: null, seq: 0 } };
      lots.set(k.id, k);
      return view(k);
    },
    async getLot(id) {
      const k = lots.get(id);
      return k ? view(k) : null;
    },
    async listLots() {
      const all = [...lots.values()];
      const open = all.filter((k) => k.lot.status === 'open').sort((a, b) => a.lot.endsAt - b.lot.endsAt).slice(0, 50);
      const closed = all.filter((k) => k.lot.status !== 'open').sort((a, b) => b.lot.endsAt - a.lot.endsAt).slice(0, 6);
      return [...open, ...closed].map(view);
    },
    // Event number n sits at position n - 1, so "everything after n" is a slice.
    eventsAfter: async (lot, after, limit = 500) => lots.get(lot)?.events.slice(after, after + limit) ?? [],
    async myLimit(lot, bidder) {
      const k = lots.get(lot);
      return k && k.lot.status === 'open' && k.lot.leader === bidder ? k.lot.leaderMax : null;
    },

    async bid(me, lotId, max, key) {
      const k = lots.get(lotId);
      if (!k) return 'no_lot';
      const mine = `${me.id} ${key}`;
      const prior = answers.get(mine);
      if (prior) return prior.lot === lotId ? prior.answer : 'key_reused';
      const now = clock();
      // Time is up but the closer has not come by yet: close the lot here, then refuse the bid.
      const closing = closeLot(k.lot, now);
      const out: Outcome = closing ? { accepted: false, refusal: 'closed', lot: closing.lot, events: closing.events } : placeBid(k.lot, me.id, max, now, rules);
      if (out.lot !== k.lot) record(k, out);
      const leading = out.lot.status === 'open' && out.lot.leader === me.id;
      const answer: BidAnswer = {
        accepted: out.accepted,
        ...(out.refusal ? { refusal: out.refusal } : {}),
        ...(out.minimum === undefined ? {} : { minimum: out.minimum }),
        leading,
        yourLimit: leading ? out.lot.leaderMax : null,
        price: out.lot.price,
        endsAt: out.lot.endsAt,
      };
      if (answers.size >= MAX_ANSWERS) answers.delete(answers.keys().next().value!);
      answers.set(mine, { lot: lotId, answer });
      return answer;
    },

    async closeDue() {
      const now = clock();
      let closed = 0;
      for (const k of lots.values()) {
        const out = closeLot(k.lot, now);
        if (!out) continue;
        record(k, out);
        closed++;
      }
      return closed;
    },

    async listen(wake) {
      listeners.add(wake);
      return async () => void listeners.delete(wake);
    },
    /** One process, so "another server" can only be an earlier round of the same job that is still going. */
    async only(key, job) {
      if (running.has(key)) return;
      running.add(key);
      try {
        await job();
      } finally {
        running.delete(key);
      }
    },
    async forget(olderThanMs) {
      const before = clock() - olderThanMs;
      const gone = new Set<number>();
      for (const k of lots.values()) if (k.lot.status !== 'open' && k.lot.endsAt < before) gone.add(k.id);
      for (const id of gone) lots.delete(id);
      for (const [key, a] of answers) if (gone.has(a.lot)) answers.delete(key);
    },
  };
}
