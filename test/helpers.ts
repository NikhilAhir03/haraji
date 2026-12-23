import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { connect, migrate, type Db } from '../src/db.ts';
import type { Rules } from '../src/engine/auction.ts';
import { createServer, type ServerOptions } from '../src/server.ts';
import { postgresStore, type Store } from '../src/store.ts';
import { loadAssets, type Assets } from '../src/web/page.ts';
import type { BidAnswer, PublicEvent } from '../src/wire.ts';

export const url = process.env.TEST_DATABASE_URL;
/** Tests that need a real Postgres say so instead of failing when there is none. */
export const skip = url ? false : 'set TEST_DATABASE_URL to a Postgres database to run this';
export const SECRET = 'test-secret-test-secret-test-secret-0123';
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const HOUR = 3_600_000;

export async function until(what: () => boolean | Promise<boolean>, ms = 4000, label = 'condition') {
  const end = Date.now() + ms;
  while (!(await what())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await sleep(15);
  }
}

let assets: Assets | undefined;
export async function openDb(pool = 30): Promise<Db> {
  const db = connect(url!, pool);
  await migrate(db);
  return db;
}
export const wipe = (db: Db) => db.query('truncate events, bids, lots, bidders restart identity cascade');

/** A real server on a free port, on Postgres. Limits are off unless a test turns one on. */
export const serve = (db: Db, opts: Partial<ServerOptions> & { rules?: Rules } = {}) => {
  const { rules, ...rest } = opts;
  return serveStore(postgresStore(db, rules), rest);
};
export async function serveStore(store: Store, opts: Partial<ServerOptions> = {}) {
  assets ??= await loadAssets();
  const app = createServer(store, assets, { secret: SECRET, ...opts, limits: { requests: 0, joins: 0, bids: 0, streamsPerAddress: 0, ...opts.limits } });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;
  return { app, port, base: `http://127.0.0.1:${port}`, close: () => app.close() };
}

/** A visitor with a cookie jar. */
export function visitor(base: string) {
  let jar = '';
  const call = async (path: string, init: RequestInit & { json?: unknown } = {}) => {
    const headers: Record<string, string> = { ...(init.headers as Record<string, string>), ...(jar ? { cookie: jar } : {}) };
    if (init.json !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(base + path, { ...init, headers, body: init.json === undefined ? init.body : JSON.stringify(init.json) });
    const set = res.headers.get('set-cookie');
    if (set) jar = set.split(';')[0]!;
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, body: text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : undefined };
  };
  return {
    call,
    get cookie() { return jar; },
    set cookie(v: string) { jar = v; },
    join: async () => (await call('/api/join', { method: 'POST', json: {} })).body.me.paddle as number,
    bid: async (lot: number, max: number, key: string) => (await call(`/api/lots/${lot}/bids`, { method: 'POST', json: { max, key } })).body as BidAnswer,
  };
}

/** Reads a live stream the way a browser's EventSource does. */
export async function watch(base: string, lot: number, o: { after?: number; lastEventId?: number } = {}) {
  const stop = new AbortController();
  const res = await fetch(`${base}/api/lots/${lot}/events${o.after === undefined ? '' : `?after=${o.after}`}`, {
    headers: o.lastEventId === undefined ? {} : { 'last-event-id': String(o.lastEventId) },
    signal: stop.signal,
  });
  const events: PublicEvent[] = [];
  const state = { status: res.status, headers: res.headers, raw: '', ended: false, events, close: () => stop.abort() };
  if (res.status !== 200 || !res.body) {
    state.ended = true;
    return state;
  }
  void (async () => {
    const text = new TextDecoder();
    let buffer = '';
    try {
      for await (const chunk of res.body!) {
        const part = text.decode(chunk, { stream: true });
        state.raw += part;
        buffer += part;
        for (let cut = buffer.indexOf('\n\n'); cut >= 0; cut = buffer.indexOf('\n\n')) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          const data = block.split('\n').find((l) => l.startsWith('data: '));
          if (data) events.push(JSON.parse(data.slice(6)));
        }
      }
    } catch {
      // closed by us
    }
    state.ended = true;
  })();
  return state;
}

/** One raw request over a socket, for things fetch will not do. */
export function raw(port: number, request: string, ms = 3000): Promise<string> {
  return new Promise((resolve) => {
    let got = '';
    const s = net.connect(port, '127.0.0.1', () => s.write(request));
    s.on('data', (d) => (got += d));
    s.on('close', () => resolve(got));
    s.on('error', () => resolve(got));
    s.setTimeout(ms, () => s.destroy());
  });
}
