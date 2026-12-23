// Small pure functions the page is built from. No DOM in here, so they are tested in Node.
import type { LotView, PublicEvent, Who } from '../wire.ts';

const indian = new Intl.NumberFormat('en-IN');
/** 265000 becomes ₹2,65,000: grouped the Indian way. */
export const rupees = (n: number) => `₹${indian.format(n)}`;

// How wide each letter of a price is in the display font (Teko 600), in thousandths of the font size.
const ADVANCE: Record<string, number> = { '₹': 422, ',': 219, 0: 459, 1: 290, 2: 415, 3: 431, 4: 453, 5: 445, 6: 452, 7: 372, 8: 457, 9: 450 };
/** The width of a price in font sizes. The page divides the room it has by this, so any price fills the line exactly. */
export const priceWidth = (text: string) => ([...text].reduce((sum, ch) => sum + (ADVANCE[ch] ?? 460), 0) / 1000) * 1.02;

/** "1:05", "0:09", "2 h 10 min". Rounded up, so 0:00 means the time really is over. */
export function timeLeft(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  if (s >= 3600) return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')} min`;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** A lot after one more event. Events carry the whole public state, so an old or repeated event changes nothing. */
export function applyEvent(lot: LotView, e: PublicEvent): LotView {
  if (e.seq <= lot.seq) return lot;
  const status = e.kind === 'sold' || e.kind === 'unsold' ? e.kind : 'open';
  return { ...lot, seq: e.seq, status, price: e.price, leader: e.leader, endsAt: e.endsAt, minimum: e.price === null ? lot.startPrice : e.price + lot.increment };
}

const name = (w: Who, capital = false) => `${capital ? 'P' : 'p'}addle ${w.paddle}${w.bot ? ' (bot)' : ''}`;

/** One line for the list of what happened, written for the person reading it. `before` is who led until now. */
export function describe(e: PublicEvent, me: number | null, before: Who | null): { text: string; mine: boolean } {
  const iAm = (w: Who | null) => w !== null && w.paddle === me;
  const price = e.price === null ? '' : rupees(e.price);
  let text: string;
  if (e.kind === 'sold') text = iAm(e.leader) ? `Sold to you for ${price}.` : `Sold to ${name(e.leader!)} for ${price}.`;
  else if (e.kind === 'unsold') text = 'Closed. Nobody bid.';
  else if (e.kind === 'lead') {
    if (iAm(e.by)) text = `You lead at ${price}.`;
    else if (iAm(before)) text = `${name(e.by!, true)} took the lead from you. The price is now ${price}.`;
    else text = `${name(e.by!, true)} leads at ${price}.`;
  } else if (iAm(e.by)) text = `You bid, but ${name(e.leader!)} had a higher limit. The price is now ${price}.`;
  else if (iAm(e.leader)) text = `${name(e.by!, true)} bid against you. You still lead. The price is now ${price}.`;
  else text = `${name(e.by!, true)} bid, but ${name(e.leader!)} had a higher limit. The price is now ${price}.`;
  if (e.extended) text += ' Time was added.';
  return { text, mine: iAm(e.by) || iAm(e.leader) || iAm(before) };
}

/** A slip of the finger can add a zero. Far above the price, we ask once more. */
export const needsConfirm = (limit: number, lot: LotView) => limit >= Math.max(lot.minimum * 3, lot.minimum + 20 * lot.increment);

/** A fresh key for one bid. Sent again with every retry of that bid, so a retry can never become a second bid. */
export function newKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** What a person typed, as whole rupees. Null when it is not a number we can use. */
export function parseAmount(text: string): number | null {
  const digits = text.replace(/[\s,₹]/g, '');
  if (!/^\d{1,10}$/.test(digits)) return null;
  const n = Number(digits);
  return n >= 1 && n <= 1_000_000_000 ? n : null;
}
