import { randomUUID } from 'node:crypto';
import { botBid, botValue, CATALOG } from './engine/bots.ts';
import type { Bidder, Store } from './store.ts';

/**
 * Demonstration mode: keeps three sample lots open and lets four bots bid on them, so a lone visitor
 * has something to watch and to bid against. Bots carry a "bot" mark everywhere. Never use this
 * with real sellers: it would be shill bidding.
 */
export async function runHouse(store: Store, signal: AbortSignal): Promise<void> {
  let bots: Bidder[] = [];
  let next = (await store.listLots()).reduce((most, l) => Math.max(most, l.id), 0);

  for (let round = 0; !signal.aborted; round++) {
    try {
      // With several servers, only one plays the house in any given second.
      await store.only(4272, async () => {
        if (bots.length < 4) bots = await store.bots(4);
        const now = await store.now();
        const open = (await store.listLots()).filter((l) => l.status === 'open');
        for (let i = open.length; i < 3; i++) {
          const item = CATALOG[next++ % CATALOG.length]!;
          await store.createLot({ ...item, lastsMs: (2 + i * 1.5) * 60_000 }); // staggered, so they do not all close together
        }
        for (const lot of open) {
          for (const [i, bot] of bots.entries()) {
            if (lot.leader?.paddle === bot.paddle) continue;
            const offer = botBid(lot, botValue(lot.id, i, lot.startPrice, lot.increment), now);
            if (offer !== null) await store.bid(bot, lot.id, offer, randomUUID());
          }
        }
        // A demonstration needs no archive: forget lots that closed more than a day ago.
        if (round % 600 === 0) await store.forget(86_400_000);
      });
    } catch (err) {
      console.error('house:', err instanceof Error ? err.message : err);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}
