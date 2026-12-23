// The rules of the auction, and nothing else: no database, no network, no clock of its own.
// The server runs this inside a transaction. The demo page runs the very same code in the browser.

export interface Rules {
  /** A bid in the last moments moves the end, so nobody can win by bidding in the final second. */
  extendMs: number;
}
export const RULES: Rules = { extendMs: 30_000 };

export interface Lot {
  startPrice: number;
  /** The least a new bidder must add to the price. */
  increment: number;
  /** Milliseconds since 1970. */
  endsAt: number;
  status: 'open' | 'sold' | 'unsold';
  /** What the leader pays if nobody else bids. Null before the first bid. */
  price: number | null;
  leader: string | null;
  /** The most the leader agreed to pay. Secret. */
  leaderMax: number | null;
  /** Number of the last event. */
  seq: number;
}

/** Something everybody watching is told. */
export interface LotEvent {
  seq: number;
  /**
   * lead:   `by` now leads.
   * outbid: `by` bid, but the leader's limit was higher, so the leader still leads at a higher price.
   * sold / unsold: the lot closed.
   */
  kind: 'lead' | 'outbid' | 'sold' | 'unsold';
  by: string | null;
  price: number | null;
  leader: string | null;
  endsAt: number;
  /** True when this bid moved the end of the lot. */
  extended: boolean;
  /** When it happened. A sale happens at the moment the lot ends, not when somebody notices. */
  at: number;
}

export type Refusal = 'closed' | 'too_low' | 'not_higher';

export interface Outcome {
  accepted: boolean;
  refusal?: Refusal;
  /** With a refusal: the lowest limit that would have been accepted. */
  minimum?: number;
  lot: Lot;
  events: LotEvent[];
}

/** The lowest limit a new bidder may offer right now. */
export const minimumBid = (lot: Lot): number => (lot.price === null ? lot.startPrice : lot.price + lot.increment);

/**
 * A bidder says the most they would pay (`max`). They only pay as much as is needed to stay ahead:
 * one increment above the second-highest limit, and never more than their own.
 */
export function placeBid(lot: Lot, bidder: string, max: number, at: number, rules: Rules = RULES): Outcome {
  const refuse = (refusal: Refusal, minimum?: number): Outcome => ({ accepted: false, refusal, ...(minimum === undefined ? {} : { minimum }), lot, events: [] });
  if (lot.status !== 'open' || at >= lot.endsAt) return refuse('closed');

  if (lot.leader === bidder) {
    // The leader can raise their own limit. The price does not move, so nobody can tell it happened.
    if (max <= lot.leaderMax!) return refuse('not_higher', lot.leaderMax! + 1);
    return { accepted: true, lot: { ...lot, leaderMax: max }, events: [] };
  }

  const minimum = minimumBid(lot);
  if (max < minimum) return refuse('too_low', minimum);

  let next: Lot;
  let kind: 'lead' | 'outbid';
  if (lot.leader === null) {
    next = { ...lot, price: lot.startPrice, leader: bidder, leaderMax: max };
    kind = 'lead';
  } else if (max > lot.leaderMax!) {
    // The newcomer wins the lead and pays one step above the old leader's limit, or their own limit if that is less.
    next = { ...lot, price: Math.min(max, lot.leaderMax! + lot.increment), leader: bidder, leaderMax: max };
    kind = 'lead';
  } else {
    // The leader's limit is at least as high. On a tie the earlier bidder keeps the lot.
    next = { ...lot, price: Math.min(lot.leaderMax!, max + lot.increment) };
    kind = 'outbid';
  }

  const extended = next.endsAt - at < rules.extendMs;
  if (extended) next.endsAt = at + rules.extendMs;
  next.seq = lot.seq + 1;
  return { accepted: true, lot: next, events: [{ seq: next.seq, kind, by: bidder, price: next.price, leader: next.leader, endsAt: next.endsAt, extended, at }] };
}

/** Closes the lot when its time is up. Returns null when there is nothing to do, so calling it twice is harmless. */
export function closeLot(lot: Lot, at: number): Outcome | null {
  if (lot.status !== 'open' || at < lot.endsAt) return null;
  const next: Lot = { ...lot, status: lot.leader ? 'sold' : 'unsold', seq: lot.seq + 1 };
  return { accepted: true, lot: next, events: [{ seq: next.seq, kind: next.status as 'sold' | 'unsold', by: null, price: next.price, leader: next.leader, endsAt: next.endsAt, extended: false, at: next.endsAt }] };
}
