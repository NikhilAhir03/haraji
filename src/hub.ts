import type { PublicEvent } from './wire.ts';

export interface Watcher {
  /** Number of the last event this watcher was given. */
  sent: number;
  /** False while its connection is still busy sending what it was given. It is skipped until it is free again. */
  ready(): boolean;
  send(events: PublicEvent[]): void;
}

/** How many events one read returns at most. */
export const PAGE = 500;

/**
 * Tells everyone watching a lot what happened, in order, without gaps.
 *
 * There is one path only: "read the events after the last one this watcher got". A new watcher,
 * a watcher coming back after a lost connection and a live update all use it, so nothing can fall
 * between "catching up" and "live".
 *
 * Each watcher is served at its own pace. One on a slow phone, or one reading a long history,
 * never holds up the others, and is never handed more than its connection can take.
 */
export class Hub {
  private watchers = new Map<number, Set<Watcher>>();
  private running = new Set<number>();
  private again = new Set<number>();
  private read: (lot: number, after: number) => Promise<PublicEvent[]>;

  constructor(read: (lot: number, after: number) => Promise<PublicEvent[]>) {
    this.read = read;
  }

  get size(): number {
    let n = 0;
    for (const set of this.watchers.values()) n += set.size;
    return n;
  }

  /** `after` is the number of the last event the watcher already has. Returns a function that stops watching. */
  watch(lot: number, after: number, ready: () => boolean, send: (events: PublicEvent[]) => void): () => void {
    const w: Watcher = { sent: after, ready, send };
    if (!this.watchers.has(lot)) this.watchers.set(lot, new Set());
    this.watchers.get(lot)!.add(w);
    void this.wake(lot);
    return () => {
      const set = this.watchers.get(lot);
      set?.delete(w);
      if (set?.size === 0) this.watchers.delete(lot);
    };
  }

  /**
   * Something may have happened on this lot, or a watcher is free again.
   * Many calls at once become one round of reads, then one more.
   */
  async wake(lot: number): Promise<void> {
    if (this.running.has(lot)) {
      this.again.add(lot);
      return;
    }
    this.running.add(lot);
    try {
      do {
        this.again.delete(lot);
        const set = this.watchers.get(lot);
        if (!set?.size) break;
        // Watchers that stand at the same event share one read. Normally that is everybody: they
        // are all up to date. The newest group goes first, so live news never waits for history.
        const groups = new Map<number, Watcher[]>();
        for (const w of set) if (w.ready()) groups.set(w.sent, [...(groups.get(w.sent) ?? []), w]);
        for (const [after, group] of [...groups].sort((a, b) => b[0] - a[0])) {
          const events = await this.read(lot, after);
          if (!events.length) continue;
          for (const w of group) {
            if (!set.has(w) || w.sent !== after) continue; // it left while we were reading
            w.sent = events.at(-1)!.seq;
            w.send(events);
          }
          if (events.length >= PAGE) this.again.add(lot); // a full page: there is more
        }
      } while (this.again.has(lot));
    } catch {
      // The database hiccuped. The regular check below tries again.
    } finally {
      this.running.delete(lot);
    }
  }

  /** The safety net, run every second or two: if a wake-up call got lost, watchers still catch up. */
  wakeAll(): void {
    for (const lot of this.watchers.keys()) void this.wake(lot);
  }
}
