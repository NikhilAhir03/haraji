// The sample page: the whole auction inside one browser tab. It uses the same rule engine as the
// server, so what you see here is what the server would do. The other bidders are bots.
import { closeLot, minimumBid, placeBid, RULES, type Lot } from '../engine/auction.ts';
import { botBid, botValue, CATALOG } from '../engine/bots.ts';
import type { BidAnswer, LotView, PublicEvent, Who } from '../wire.ts';
import type { Backend } from './backend.ts';

interface Kept { id: number; title: string; detail: string; lot: Lot; events: PublicEvent[] }

/** Everything the sample room knows, as plain data, so that it can survive a reload of the page. */
export interface SavedRoom { joined: boolean; kept: Kept[] }

export function localBackend(now: () => number = Date.now, random: () => number = Math.random, saved?: unknown): Backend & { step(): void; save(): SavedRoom } {
  const people = new Map<string, Who>([['bot-0', { paddle: 11, bot: true }], ['bot-1', { paddle: 12, bot: true }], ['bot-2', { paddle: 13, bot: true }], ['bot-3', { paddle: 14, bot: true }]]);
  const kept: Kept[] = [];
  const answers = new Map<string, { lot: number; answer: BidAnswer }>();
  const watchers = new Map<number, Set<(e: PublicEvent[]) => void>>();
  let joined = false;
  // Pick up where an earlier copy of this page stopped, if what it left looks like a room.
  const old = saved as Partial<SavedRoom> | undefined;
  if (old && Array.isArray(old.kept) && old.kept.every((k, i) => k?.id === i + 1 && typeof k.title === 'string' && Number.isFinite(k.lot?.endsAt) && Array.isArray(k.events))) {
    kept.push(...old.kept);
    joined = old.joined === true;
    if (joined) people.set('you', { paddle: 15, bot: false });
  }

  const view = (k: Kept): LotView => ({
    id: k.id, title: k.title, detail: k.detail, startPrice: k.lot.startPrice, increment: k.lot.increment, endsAt: k.lot.endsAt,
    status: k.lot.status, price: k.lot.price, leader: k.lot.leader ? people.get(k.lot.leader)! : null, seq: k.lot.seq, minimum: minimumBid(k.lot),
  });
  const record = (k: Kept, out: { lot: Lot; events: { by: string | null; leader: string | null }[] }) => {
    k.lot = out.lot;
    const fresh = out.events.map((e) => ({ ...e, by: e.by ? people.get(e.by)! : null, leader: e.leader ? people.get(e.leader)! : null }) as PublicEvent);
    k.events.push(...fresh);
    if (fresh.length) for (const tell of watchers.get(k.id) ?? []) tell(fresh);
  };
  const offer = (k: Kept, who: string, max: number) => {
    const closing = closeLot(k.lot, now());
    const out = closing ? { ...closing, accepted: false, refusal: 'closed' as const } : placeBid(k.lot, who, max, now(), RULES);
    if (out.lot !== k.lot) record(k, out);
    return out;
  };

  /** One second in the life of the room: close what is over, keep three lots open, let the bots think. */
  function step() {
    for (const k of kept) {
      const closing = closeLot(k.lot, now());
      if (closing) record(k, closing);
    }
    for (let open = kept.filter((k) => k.lot.status === 'open').length; open < 3; open++) {
      const item = CATALOG[kept.length % CATALOG.length]!;
      const endsAt = now() + (1.5 + open * 1.25) * 60_000;
      kept.push({ id: kept.length + 1, title: item.title, detail: item.detail, events: [], lot: { startPrice: item.startPrice, increment: item.increment, endsAt, status: 'open', price: null, leader: null, leaderMax: null, seq: 0 } });
    }
    for (const k of kept) {
      if (k.lot.status !== 'open') continue;
      for (let i = 0; i < 4; i++) {
        if (k.lot.leader === `bot-${i}`) continue;
        const max = botBid({ minimum: minimumBid(k.lot), increment: k.lot.increment, endsAt: k.lot.endsAt }, botValue(k.id, i, k.lot.startPrice, k.lot.increment), now(), random);
        if (max !== null) offer(k, `bot-${i}`, max);
      }
    }
  }
  step();

  return {
    sample: true,
    step,
    save: () => ({ joined, kept }),
    me: async () => (joined ? { paddle: 15 } : null),
    async join() {
      joined = true;
      people.set('you', { paddle: 15, bot: false });
      return { paddle: 15 };
    },
    async lots() {
      const open = kept.filter((k) => k.lot.status === 'open').sort((x, y) => x.lot.endsAt - y.lot.endsAt);
      const closed = kept.filter((k) => k.lot.status !== 'open').sort((x, y) => y.lot.endsAt - x.lot.endsAt).slice(0, 6);
      return { ahead: 0, demo: true, extendMs: RULES.extendMs, lots: [...open, ...closed].map(view) };
    },
    async lot(id) {
      const k = kept.find((x) => x.id === id);
      return k ? { ahead: 0, lot: view(k), yourLimit: k.lot.status === 'open' && k.lot.leader === 'you' ? k.lot.leaderMax : null } : null;
    },
    async bid(lotId, max, key) {
      if (!joined) return { ok: false, why: 'paddle' };
      const k = kept.find((x) => x.id === lotId);
      if (!k) return { ok: false, why: 'gone' };
      const before = answers.get(key);
      if (before) return before.lot === lotId ? { ok: true, answer: before.answer } : { ok: false, why: 'error' };
      const out = offer(k, 'you', max);
      const leading = out.lot.status === 'open' && out.lot.leader === 'you';
      const answer: BidAnswer = {
        accepted: out.accepted, ...(out.refusal ? { refusal: out.refusal } : {}), ...(out.minimum === undefined ? {} : { minimum: out.minimum }),
        leading, yourLimit: leading ? out.lot.leaderMax : null, price: out.lot.price, endsAt: out.lot.endsAt,
      };
      answers.set(key, { lot: lotId, answer });
      return { ok: true, answer };
    },
    watch(lotId, after, onEvents, onLink) {
      const k = kept.find((x) => x.id === lotId);
      const set = watchers.get(lotId) ?? new Set();
      watchers.set(lotId, set);
      let live = true;
      const tell = (e: PublicEvent[]) => { if (live) onEvents(e); };
      // Like the network: the past arrives a moment later, never in the middle of the caller's own work.
      queueMicrotask(() => {
        onLink(true);
        const past = k?.events.filter((e) => e.seq > after) ?? [];
        if (past.length) tell(past);
        set.add(tell);
      });
      return () => {
        live = false;
        set.delete(tell);
      };
    },
  };
}
