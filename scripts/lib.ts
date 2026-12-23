// Shared by the load test and the crash test: start real servers, talk to them like browsers do.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { connect, migrate, type Db } from '../src/db.ts';
import type { BidAnswer, PublicEvent } from '../src/wire.ts';

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const SECRET = randomBytes(32).toString('hex');

/** These scripts empty the database. They only run on one whose name says it is for that. */
export async function scratchDb(pool = 10): Promise<{ db: Db; url: string }> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('Set TEST_DATABASE_URL to a database you can lose, for example postgres://postgres:postgres@localhost:5432/haraji_test');
  if (!/_(test|load)$/.test(new URL(url).pathname)) throw new Error('This script empties the database. Its name must end in _test or _load.');
  const db = connect(url, pool);
  await migrate(db);
  await db.query('truncate events, bids, lots, bidders restart identity cascade');
  return { db, url };
}

export interface Instance { port: number; base: string; child: ChildProcess; kill(): void; exited: Promise<void>; /** True when the process ended without us killing it. */ diedAlone(): boolean }

/** A real server process, as in production, with the visitor limits off so that one machine can play a crowd. */
export async function startServer(url: string, port: number, extra: Record<string, string> = {}): Promise<Instance> {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', new URL('../src/server.ts', import.meta.url).pathname], {
    env: { ...process.env, DATABASE_URL: url, PORT: String(port), HOST: '127.0.0.1', SESSION_SECRET: SECRET, LIMITS: 'off', NODE_ENV: 'development', ...extra },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  let killed = false;
  let alone = false;
  const exited = new Promise<void>((r) => child.once('exit', () => {
    alone = !killed;
    r();
  }));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) break;
    if (i > 100) throw new Error(`server on port ${port} did not start`);
    await sleep(100);
  }
  return { port, base, child, exited, diedAlone: () => alone, kill: () => { killed = true; child.kill('SIGKILL'); } };
}

/** One person: a cookie and the bids they send. */
export async function person(base: string): Promise<{ cookie: string; paddle: number }> {
  const res = await fetch(`${base}/api/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  if (res.status !== 201) throw new Error(`join: ${res.status}`);
  return { cookie: res.headers.get('set-cookie')!.split(';')[0]!, paddle: (await res.json()).me.paddle };
}

export async function sendBid(base: string, cookie: string, lot: number, max: number, key: string): Promise<{ status: number; answer?: BidAnswer; text: string }> {
  const res = await fetch(`${base}/api/lots/${lot}/bids`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ max, key }), signal: AbortSignal.timeout(10_000) });
  const text = await res.text();
  return { status: res.status, text, ...(res.status === 200 ? { answer: JSON.parse(text) } : {}) };
}

/**
 * Watches a lot the way a browser's EventSource does: when the stream breaks it connects again,
 * to any of the given servers, and says which event it saw last.
 */
export function watcher(bases: string[], lot: number) {
  const events: PublicEvent[] = [];
  const state = { events, reconnects: 0, done: false, stop: () => { stopped = true; current?.abort(); } };
  let stopped = false;
  let current: AbortController | undefined;
  void (async () => {
    for (let turn = Math.floor(Math.random() * bases.length); !stopped; turn++) {
      current = new AbortController();
      try {
        const last = events.at(-1)?.seq;
        const res = await fetch(`${bases[turn % bases.length]}/api/lots/${lot}/events`, { headers: last === undefined ? {} : { 'last-event-id': String(last) }, signal: current.signal });
        if (res.status === 204) {
          state.done = true; // closed and fully told
          return;
        }
        if (res.status === 200 && res.body) {
          const text = new TextDecoder();
          let buffer = '';
          for await (const chunk of res.body) {
            buffer += text.decode(chunk, { stream: true });
            for (let cut = buffer.indexOf('\n\n'); cut >= 0; cut = buffer.indexOf('\n\n')) {
              const data = buffer.slice(0, cut).split('\n').find((l) => l.startsWith('data: '));
              buffer = buffer.slice(cut + 2);
              if (data) events.push(JSON.parse(data.slice(6)));
            }
          }
        }
      } catch {
        // the server died or we were stopped
      }
      if (stopped) return;
      state.reconnects++;
      await sleep(150);
    }
  })();
  return state;
}

/** Every watcher must hold 1, 2, 3 ... with nothing missing and nothing twice. Returns what is wrong. */
export function gaps(events: PublicEvent[], upTo: number): string | null {
  if (events.length !== upTo) return `has ${events.length} events, the lot has ${upTo}`;
  const bad = events.findIndex((e, i) => e.seq !== i + 1);
  return bad < 0 ? null : `position ${bad + 1} holds event ${events[bad]!.seq}`;
}

export const percentile = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100))] ?? 0;
