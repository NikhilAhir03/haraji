import type { Q } from './db.ts';
import { closeLot, placeBid, RULES, type Lot, type LotEvent, type Rules } from './engine/auction.ts';

export interface Audit { lot: number; bids: number; events: number; problems: string[] }

/**
 * Rebuilds a lot from nothing but its bid log, through the same rules, and compares the result with
 * what the database holds. If a bug, a crash or a race ever damaged a lot, this finds it.
 */
export async function audit(db: Q, lotId: number, rules: Rules = RULES): Promise<Audit> {
  const [row] = await db.query('select * from lots where id = $1', [lotId]);
  if (!row) return { lot: lotId, bids: 0, events: 0, problems: ['no such lot'] };
  const bids = await db.query('select bidder, max, at, accepted from bids where lot_id = $1 order by ord', [lotId]);
  const stored = await db.query('select seq, data from events where lot_id = $1 order by seq', [lotId]);
  const paddle = new Map((await db.query('select id, paddle from bidders where id in (select bidder from bids where lot_id = $1)', [lotId])).map((b) => [b.id, b.paddle]));
  const problems: string[] = [];

  let lot: Lot = { startPrice: row.start_price, increment: row.increment, endsAt: row.planned_end, status: 'open', price: null, leader: null, leaderMax: null, seq: 0 };
  const events: LotEvent[] = [];
  bids.forEach((b, i) => {
    const closing = closeLot(lot, b.at);
    const out = closing ? { ...closing, accepted: false } : placeBid(lot, b.bidder, b.max, b.at, rules);
    if (out.accepted !== b.accepted) problems.push(`bid ${i + 1}: stored as ${b.accepted ? 'accepted' : 'refused'}, the rules say ${out.accepted ? 'accepted' : 'refused'}`);
    lot = out.lot;
    events.push(...out.events);
  });
  if (row.status !== 'open') {
    const closing = closeLot(lot, lot.endsAt);
    if (closing) {
      lot = closing.lot;
      events.push(...closing.events);
    }
  }

  const same = (name: string, rebuilt: unknown, kept: unknown) => {
    if (rebuilt !== kept) problems.push(`${name}: the bids give ${rebuilt}, the database holds ${kept}`);
  };
  same('status', lot.status, row.status);
  same('price', lot.price, row.price);
  same('leader', lot.leader, row.leader);
  same('limit', lot.leaderMax, row.leader_max);
  same('end', lot.endsAt, row.ends_at);
  same('last event number', lot.seq, row.seq);
  same('number of events', events.length, stored.length);
  events.slice(0, stored.length).forEach((e, i) => {
    const kept = stored[i]!.data;
    const rebuilt = { ...e, by: e.by && paddle.get(e.by), leader: e.leader && paddle.get(e.leader) };
    const view = { ...kept, by: kept.by?.paddle ?? null, leader: kept.leader?.paddle ?? null };
    if (stored[i]!.seq !== e.seq || JSON.stringify(Object.entries(rebuilt).sort()) !== JSON.stringify(Object.entries(view).sort())) problems.push(`event ${e.seq} differs: ${JSON.stringify(rebuilt)} against ${JSON.stringify(view)}`);
  });
  return { lot: lotId, bids: bids.length, events: stored.length, problems };
}

/** Audits every lot. */
export async function auditAll(db: Q, rules: Rules = RULES): Promise<{ lots: number; bids: number; events: number; problems: string[] }> {
  const total = { lots: 0, bids: 0, events: 0, problems: [] as string[] };
  for (const { id } of await db.query<{ id: number }>('select id from lots order by id')) {
    const a = await audit(db, id, rules);
    total.lots += 1;
    total.bids += a.bids;
    total.events += a.events;
    total.problems.push(...a.problems.map((p) => `lot ${id}: ${p}`));
  }
  return total;
}
