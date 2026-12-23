import type { BidAnswer, LotView, PublicEvent } from '../wire.ts';

export interface Me { paddle: number }
export interface Room {
  /** How far the auction's clock is ahead of this device's clock, in milliseconds. */
  ahead: number;
  /** True when programs are bidding and nothing is really for sale. */
  demo: boolean;
  /** A bid with less than this left moves the end of the lot this far away. */
  extendMs: number;
  lots: LotView[];
}
export interface OneLot { ahead: number; lot: LotView; yourLimit: number | null }
export type BidResult =
  | { ok: true; answer: BidAnswer }
  /** paddle: no paddle yet. gone: no such lot. wait: too fast. offline: we could not reach the server. */
  | { ok: false; why: 'paddle' | 'gone' | 'wait' | 'offline' | 'error'; seconds?: number };

/** Everything the page needs from "the auction". One version talks to the server, one runs in the browser. */
export interface Backend {
  /** True for the single-file sample, where the other bidders are bots inside this browser. */
  sample: boolean;
  me(): Promise<Me | null>;
  join(): Promise<Me>;
  lots(): Promise<Room>;
  lot(id: number): Promise<OneLot | null>;
  bid(lot: number, max: number, key: string): Promise<BidResult>;
  /** Calls onEvents for every event after number `after`, in order. Returns a function that stops. */
  watch(lot: number, after: number, onEvents: (events: PublicEvent[]) => void, onLink: (up: boolean) => void): () => void;
}
