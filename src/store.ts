import type { Db, Q, Row } from './db.ts';
import { closeLot, minimumBid, placeBid, RULES, type Lot, type Outcome, type Rules } from './engine/auction.ts';
import type { BidAnswer, LotView, PublicEvent, Who } from './wire.ts';

export const CHANNEL = 'haraji_lot';

export type { BidAnswer, LotView, PublicEvent, Who } from './wire.ts';
export interface Bidder extends Who { id: string }

/** The database's clock in milliseconds: the only clock that decides anything. */
export const NOW = '(extract(epoch from clock_timestamp()) * 1000)::bigint';
const LOT = `select l.*, b.paddle as leader_paddle, b.bot as leader_bot from lots l left join bidders b on b.id = l.leader`;

const toLot = (r: Row): Lot => ({ startPrice: r.start_price, increment: r.increment, endsAt: r.ends_at, status: r.status, price: r.price, leader: r.leader, leaderMax: r.leader_max, seq: r.seq });
const leaderOf = (r: Row): Who | null => (r.leader ? { paddle: r.leader_paddle, bot: r.leader_bot } : null); // only for plain reads, never under a lock
const toView = (r: Row): LotView => ({
  id: r.id, title: r.title, detail: r.detail, startPrice: r.start_price, increment: r.increment, endsAt: r.ends_at,
  status: r.status, price: r.price, leader: leaderOf(r), seq: r.seq, minimum: minimumBid(toLot(r)),
});

/**
 * Locks one lot and reads what a decision needs: the lot, the clock and the leader's paddle.
 *
 * Two things here are easy to get wrong.
 * 1. The lock makes bids on one lot wait for each other. Two bids can arrive in the same
 *    millisecond, they are still judged strictly one after the other.
 * 2. Everything else is read in a second statement, after the lock is ours. Postgres sees fresh
 *    data only at the start of each statement. A join inside the locking statement would give the
 *    new lot with the leader's paddle as it was before we waited. (An earlier version did that.
 *    The audit caught it.)
 */
async function lockLot(q: Q, lotId: number, me?: { id: string; key: string }) {
  const [row] = await q.query('select * from lots where id = $1 for update', [lotId]);
  if (!row) return null;
  // The clock is read with the lock in hand: a bid that waited in the queue is judged at the
  // moment it is served, so time never runs backwards between two events of a lot.
  const [ctx] = await q.query(
    `select ${NOW} as now,
            (select jsonb_build_object('paddle', paddle, 'bot', bot) from bidders where id = $1) as leader,
            (select json_build_object('lot', lot_id, 'answer', answer) from bids where bidder = $2 and key = $3) as prior`,
    [row.leader, me?.id ?? null, me?.key ?? null],
  );
  const people = new Map<string, Who>(row.leader ? [[row.leader, ctx!.leader]] : []);
  return { lot: toLot(row), now: ctx!.now as number, prior: ctx!.prior as { lot: number; answer: BidAnswer } | null, people };
}

/** Writes the new state of the lot and its events in one statement, and wakes every server that has watchers. */
async function save(q: Q, lotId: number, out: Outcome, people: Map<string, Who>) {
  const who = (id: string | null): Who | null => {
    if (id === null) return null;
    const w = people.get(id);
    if (!w) throw new Error('an event names a bidder we did not load'); // better no bid than a wrong event
    return w;
  };
  const events: PublicEvent[] = out.events.map((e) => ({ ...e, by: who(e.by), leader: who(e.leader) }));
  const l = out.lot;
  await q.query(
    `with l as (update lots set price = $2, leader = $3, leader_max = $4, ends_at = $5, status = $6, seq = $7 where id = $1),
          e as (insert into events (lot_id, seq, data) select $1, (x ->> 'seq')::int, x from jsonb_array_elements($8::jsonb) x)
     select case when $9 then pg_notify('${CHANNEL}', $1::text) end`,
    [lotId, l.price, l.leader, l.leaderMax, l.endsAt, l.status, l.seq, JSON.stringify(events), events.length > 0],
  );
}

/**
 * One bid, from start to finish, in one transaction.
 *
 * `key` is chosen by the bidder's browser. If the same request arrives again (a retry after a lost
 * answer, a double tap), it gets the first answer again and nothing else happens.
 */
export async function bid(db: Db, me: Bidder, lotId: number, max: number, key: string, rules: Rules = RULES): Promise<BidAnswer | 'no_lot' | 'key_reused'> {
  try {
    return await db.tx(async (q) => {
      const held = await lockLot(q, lotId, { id: me.id, key });
      if (!held) return 'no_lot';
      if (held.prior) return held.prior.lot === lotId ? held.prior.answer : 'key_reused';
      const { lot, now, people } = held;
      people.set(me.id, { paddle: me.paddle, bot: me.bot });

      // Time is up but the closer has not come by yet: close the lot here, then refuse the bid.
      const closing = closeLot(lot, now);
      const out: Outcome = closing ? { accepted: false, refusal: 'closed', lot: closing.lot, events: closing.events } : placeBid(lot, me.id, max, now, rules);
      if (out.lot !== lot) await save(q, lotId, out, people);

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
      await q.query('insert into bids (bidder, key, lot_id, max, at, accepted, answer) values ($1, $2, $3, $4, $5, $6, $7)', [me.id, key, lotId, max, now, out.accepted, JSON.stringify(answer)]);
      return answer;
    });
  } catch (err) {
    // The same key, sent for two different lots at the same moment.
    if ((err as { code?: string }).code === '23505') return 'key_reused';
    throw err;
  }
}

/** Closes every lot whose time is up. Any number of servers can run this at once: each lot closes once. */
export async function closeDue(db: Db): Promise<number> {
  const due = await db.query<{ id: number }>(`select id from lots where status = 'open' and ends_at <= ${NOW} order by ends_at limit 200`);
  let closed = 0;
  for (const { id } of due) {
    closed += await db.tx(async (q) => {
      const held = await lockLot(q, id);
      // Another server may have closed it, or a last bid may have moved the end, while we waited.
      const out = held && closeLot(held.lot, held.now);
      if (!out) return 0;
      await save(q, id, out, held.people);
      return 1;
    });
  }
  return closed;
}

export async function createBidder(db: Q, bot = false): Promise<Bidder> {
  const [b] = await db.query<Bidder>('insert into bidders (bot) values ($1) returning id, paddle, bot', [bot]);
  return b!;
}

export async function findBidder(db: Q, id: string): Promise<Bidder | null> {
  return (await db.query<Bidder>('select id, paddle, bot from bidders where id = $1', [id]))[0] ?? null;
}

export interface NewLot { title: string; detail?: string; startPrice: number; increment: number; lastsMs: number }

export async function createLot(db: Q, l: NewLot): Promise<LotView> {
  const [row] = await db.query(
    `insert into lots (title, detail, start_price, increment, planned_end, ends_at) select $1, $2, $3, $4, t, t from (select ${NOW} + $5::bigint as t) returning *`,
    [l.title, l.detail ?? '', l.startPrice, l.increment, l.lastsMs],
  );
  return toView(row!);
}

export async function getLot(db: Q, id: number): Promise<LotView | null> {
  const [row] = await db.query(`${LOT} where l.id = $1`, [id]);
  return row ? toView(row) : null;
}

/** Open lots, the one ending soonest first, then the last few that closed. */
export async function listLots(db: Q): Promise<LotView[]> {
  const rows = await db.query(
    `(${LOT} where l.status = 'open' order by l.ends_at limit 50) union all (${LOT} where l.status <> 'open' order by l.ends_at desc limit 6)`,
  );
  return rows.map(toView);
}

export async function eventsAfter(db: Q, lotId: number, after: number, limit = 500): Promise<PublicEvent[]> {
  return (await db.query<{ data: PublicEvent }>('select data from events where lot_id = $1 and seq > $2 order by seq limit $3', [lotId, after, limit])).map((r) => r.data);
}

/** The asking bidder's own limit on a lot, while they lead it. */
export async function myLimit(db: Q, lotId: number, bidderId: string): Promise<number | null> {
  const [row] = await db.query<{ leader_max: number }>(`select leader_max from lots where id = $1 and leader = $2 and status = 'open'`, [lotId, bidderId]);
  return row?.leader_max ?? null;
}

export const dbNow = async (db: Q): Promise<number> => (await db.query<{ now: number }>(`select ${NOW} as now`))[0]!.now;

/**
 * What the server needs from "the place that keeps the auction". There are two: Postgres, for real
 * use with any number of servers, and this process's memory (src/memory.ts), for trying it out.
 */
export interface Store {
  /** True when everything lives in this process and is gone when it stops. */
  readonly memory: boolean;
  readonly rules: Rules;
  /** The clock that decides whether a bid was in time. */
  now(): Promise<number>;
  createBidder(bot?: boolean): Promise<Bidder>;
  findBidder(id: string): Promise<Bidder | null>;
  /** The demonstration's bots, created on first use. */
  bots(count: number): Promise<Bidder[]>;
  createLot(lot: NewLot): Promise<LotView>;
  getLot(id: number): Promise<LotView | null>;
  listLots(): Promise<LotView[]>;
  eventsAfter(lot: number, after: number, limit?: number): Promise<PublicEvent[]>;
  myLimit(lot: number, bidder: string): Promise<number | null>;
  bid(me: Bidder, lot: number, max: number, key: string): Promise<BidAnswer | 'no_lot' | 'key_reused'>;
  closeDue(): Promise<number>;
  /** Calls wake(lot) whenever a lot has news, whichever server took the bid. Returns a function that stops. */
  listen(wake: (lot: number) => void): Promise<() => Promise<void>>;
  /** Runs the job unless another server is running the same job at this moment. */
  only(key: number, job: () => Promise<void>): Promise<void>;
  /** Removes lots that closed longer ago than this, with their bids and events. */
  forget(olderThanMs: number): Promise<void>;
  /** Throws when the store cannot be reached. */
  ping(): Promise<void>;
}

export function postgresStore(db: Db, rules: Rules = RULES): Store {
  return {
    memory: false,
    rules,
    now: () => dbNow(db),
    ping: async () => void (await db.query('select 1')),
    createBidder: (bot) => createBidder(db, bot),
    findBidder: (id) => findBidder(db, id),
    async bots(count) {
      const have = await db.query<Bidder>('select id, paddle, bot from bidders where bot order by paddle limit $1', [count]);
      while (have.length < count) have.push(await createBidder(db, true));
      return have;
    },
    createLot: (lot) => createLot(db, lot),
    getLot: (id) => getLot(db, id),
    listLots: () => listLots(db),
    eventsAfter: (lot, after, limit) => eventsAfter(db, lot, after, limit),
    myLimit: (lot, bidder) => myLimit(db, lot, bidder),
    bid: (me, lot, max, key) => bid(db, me, lot, max, key, rules),
    closeDue: () => closeDue(db),
    listen: (wake) => db.listen(CHANNEL, (payload) => wake(Number(payload))),
    // The lock lives as long as this transaction. The job itself uses other connections.
    only: (key, job) =>
      db.tx(async (q) => {
        if ((await q.query('select pg_try_advisory_xact_lock($1) as mine', [key]))[0]!.mine) await job();
      }),
    async forget(olderThanMs) {
      await db.tx(async (q) => {
        const old = (await q.query<{ id: number }>(`select id from lots where status <> 'open' and ends_at < ${NOW} - $1::bigint`, [Math.round(olderThanMs)])).map((r) => r.id);
        if (!old.length) return;
        await q.query('delete from events where lot_id = any($1)', [old]);
        await q.query('delete from bids where lot_id = any($1)', [old]);
        await q.query('delete from lots where id = any($1)', [old]);
      });
    },
  };
}
