import { randomUUID } from 'node:crypto';
import type { Db } from './db.ts';
import { botBid, botValue, CATALOG } from './engine/bots.ts';
import type { Rules } from './engine/auction.ts';
import { bid, createBidder, createLot, dbNow, listLots, NOW, type Bidder } from './store.ts';

/**
 * Demonstration mode: keeps three sample lots open and lets four bots bid on them, so a lone visitor
 * has something to watch and to bid against. Bots carry a "bot" mark everywhere. Never use this
 * with real sellers: it would be shill bidding.
 */
export async function runHouse(db: Db, rules: Rules, signal: AbortSignal): Promise<void> {
  let bots: Bidder[] = [];
  let next = (await db.query<{ n: number }>('select coalesce(max(id), 0)::int as n from lots'))[0]!.n;

  for (let round = 0; !signal.aborted; round++) {
    try {
      // With several servers, only one plays the house in any given second: whoever gets this lock.
      await db.tx(async (lock) => {
        if (!(await lock.query('select pg_try_advisory_xact_lock(4272) as mine'))[0]!.mine) return;
        if (bots.length < 4) {
          bots = await db.query<Bidder>('select id, paddle, bot from bidders where bot order by paddle limit 4');
          while (bots.length < 4) bots.push(await createBidder(db, true));
        }
        const now = await dbNow(db);
        const open = (await listLots(db)).filter((l) => l.status === 'open');
        for (let i = open.length; i < 3; i++) {
          const item = CATALOG[next++ % CATALOG.length]!;
          await createLot(db, { ...item, lastsMs: (2 + i * 1.5) * 60_000 }); // staggered, so they do not all close together
        }
        for (const lot of open) {
          for (const [i, bot] of bots.entries()) {
            if (lot.leader?.paddle === bot.paddle) continue;
            const offer = botBid(lot, botValue(lot.id, i, lot.startPrice, lot.increment), now);
            if (offer !== null) await bid(db, bot, lot.id, offer, randomUUID(), rules);
          }
        }
        // A demonstration needs no archive: forget lots that closed more than a day ago.
        if (round % 600 === 0) {
          const old = `select id from lots where status <> 'open' and ends_at < ${NOW} - 86400000`;
          await lock.query(`delete from events where lot_id in (${old})`);
          await lock.query(`delete from bids where lot_id in (${old})`);
          await lock.query(`delete from lots where id in (${old})`);
        }
      });
    } catch (err) {
      console.error('house:', err instanceof Error ? err.message : err);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}
