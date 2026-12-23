// What travels between the server and the page. Nothing in here is secret.
import type { Lot, LotEvent, Refusal } from './engine/auction.ts';

/** How other people see a bidder: a paddle number, like in a real auction room. */
export interface Who { paddle: number; bot: boolean }

/** An event as everybody sees it: paddle numbers, never ids or limits. */
export interface PublicEvent extends Omit<LotEvent, 'by' | 'leader'> { by: Who | null; leader: Who | null }

export interface LotView {
  id: number;
  title: string;
  detail: string;
  startPrice: number;
  increment: number;
  endsAt: number;
  status: Lot['status'];
  price: number | null;
  leader: Who | null;
  seq: number;
  /** The lowest limit a new bidder may offer. */
  minimum: number;
}

export interface BidAnswer {
  accepted: boolean;
  refusal?: Refusal;
  minimum?: number;
  /** True when the person who asked leads after this bid. */
  leading: boolean;
  /** Their own limit while they lead. Only ever sent to them. */
  yourLimit: number | null;
  price: number | null;
  endsAt: number;
}
