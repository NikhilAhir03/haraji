import type { PublicEvent } from '../wire.ts';
import type { Backend, BidResult } from './backend.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function read(path: string) {
  const asked = Date.now();
  const res = await fetch(path, { headers: { accept: 'application/json' } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  const body = await res.json();
  // The answer was made somewhere between asking and receiving. The middle is the best guess.
  return { body, ahead: typeof body.now === 'number' ? body.now - (asked + Date.now()) / 2 : 0 };
}
const post = (path: string, body: unknown) => fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

export function httpBackend(): Backend {
  return {
    sample: false,
    me: async () => (await read('/api/me'))!.body.me,
    async join() {
      const res = await post('/api/join', {});
      if (!res.ok) throw new Error(`join: ${res.status}`);
      return (await res.json()).me;
    },
    async lots() {
      const r = (await read('/api/lots'))!;
      return { ahead: r.ahead, demo: r.body.demo === true, extendMs: r.body.extendMs, lots: r.body.lots };
    },
    async lot(id) {
      const r = await read(`/api/lots/${id}`);
      return r && { ahead: r.ahead, lot: r.body.lot, yourLimit: r.body.yourLimit };
    },

    async bid(lot, max, key): Promise<BidResult> {
      // If the answer gets lost on the way back, we ask again with the same key. The server then
      // repeats its first answer instead of bidding twice.
      for (let attempt = 0; ; attempt++) {
        try {
          const res = await post(`/api/lots/${lot}/bids`, { max, key });
          if (res.ok) return { ok: true, answer: await res.json() };
          if (res.status === 401) return { ok: false, why: 'paddle' };
          if (res.status === 404) return { ok: false, why: 'gone' };
          if (res.status === 429) return { ok: false, why: 'wait', seconds: Number(res.headers.get('retry-after')) || 5 };
          if (res.status < 500) return { ok: false, why: 'error' };
        } catch {
          // no network: try again below
        }
        if (attempt >= 3) return { ok: false, why: 'offline' };
        await sleep(300 * 3 ** attempt);
      }
    },

    watch(lot, after, onEvents, onLink) {
      let stopped = false;
      let seen = after;
      let source: EventSource | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const got = (events: PublicEvent[]) => {
        const fresh = events.filter((e) => e.seq > seen);
        if (!fresh.length) return;
        const last = fresh[fresh.length - 1]!; // not .at(-1): phones a few years old do not have it
        seen = last.seq;
        if (last.kind === 'sold' || last.kind === 'unsold') {
          // The lot is over and we have its whole story. Hang up, or the browser would call again.
          stopped = true;
          clearTimeout(timer);
          source?.close();
        }
        onEvents(fresh);
      };
      // Plan A: a stream. The server pushes each event the moment it happens.
      const stream = () => {
        source = new EventSource(`/api/lots/${lot}/events?after=${seen}`);
        source.onopen = () => onLink(true);
        source.onmessage = (m) => got([JSON.parse(m.data)]);
        source.onerror = () => {
          if (stopped) return;
          // After a dropped connection the browser reconnects by itself and says what it saw last.
          if (source!.readyState !== EventSource.CLOSED) return onLink(false);
          // A refusal (the server is full, or something on the way does not let streams through)
          // makes the browser give up. Plan B: ask every two seconds, and try a stream again later.
          let rounds = 0;
          const ask = async () => {
            if (stopped) return;
            try {
              const res = await fetch(`/api/lots/${lot}/history?after=${seen}`);
              if (res.ok) got((await res.json()).events);
              onLink(res.ok);
            } catch {
              onLink(false);
            }
            if (stopped) return;
            timer = ++rounds < 8 ? setTimeout(ask, 2000) : setTimeout(stream, 2000);
          };
          void ask();
        };
      };
      stream();
      return () => {
        stopped = true;
        clearTimeout(timer);
        source?.close();
      };
    },
  };
}
