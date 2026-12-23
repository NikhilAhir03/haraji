import { createHash, randomBytes } from 'node:crypto';
import http, { type ServerResponse } from 'node:http';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { connect, migrate } from './db.ts';
import { runHouse } from './house.ts';
import { Hub, PAGE } from './hub.ts';
import { addressKey, rateLimiter } from './limits.ts';
import { cookie, sign, verify } from './session.ts';
import { memoryStore } from './memory.ts';
import { postgresStore, type Bidder, type Store } from './store.ts';
import { loadAssets, renderPage, type Assets } from './web/page.ts';

export interface ServerOptions {
  /** Signs the cookies. Every server instance must use the same one. */
  secret: string;
  /** True when people can only reach the site over HTTPS. Cookies are then marked Secure. */
  https?: boolean;
  /** The address of the proxy in front of this server, such as "127.0.0.1". Only that machine is believed about who the visitor is. */
  trustProxy?: string;
  /** A request that takes longer than this to arrive is dropped. */
  timeoutMs?: number;
  logger?: boolean;
  /** Shows the "demonstration" notice on the page. */
  demo?: boolean;
  /** 0 switches a limit off. */
  limits?: {
    /** Requests per address per minute. */
    requests?: number;
    /** New paddles per address per ten minutes. */
    joins?: number;
    /** Bids per paddle per minute. */
    bids?: number;
    /** Open live streams per address, and in total. */
    streamsPerAddress?: number;
    streams?: number;
  };
  /** How often lots whose time is up are closed. 0: this instance leaves closing to others. */
  closeEveryMs?: number;
  /** How often idle streams get a sign of life. */
  heartbeatMs?: number;
  /** A stream that takes nothing for this long is cut off. */
  stuckMs?: number;
}

const COOKIE = 'paddle';
const MONTH = 30 * 24 * 3600;

const BidBody = z.object({
  max: z.number().int().min(1).max(1_000_000_000),
  key: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
}).strict();
const lotId = (req: FastifyRequest) => {
  const raw = (req.params as { id: string }).id;
  return /^[1-9]\d{0,14}$/.test(raw) ? Number(raw) : null;
};

/** Errors that mean "the database is busy or away", not "the program is wrong". */
const TEMPORARY = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', '57P01', '57P02', '57P03', '08000', '08001', '08003', '08006', '53300', '55P03', '57014']);
const temporary = (err: unknown) => {
  const e = err as { code?: string; message?: string };
  return TEMPORARY.has(e.code ?? '') || /timeout exceeded when trying to connect|Connection terminated|pool has ended/i.test(e.message ?? '');
};

function pack(body: string, type: string) {
  const raw = Buffer.from(body);
  return {
    type,
    etag: `W/"${createHash('sha256').update(raw).digest('base64url').slice(0, 22)}"`,
    raw,
    br: brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }),
    gzip: gzipSync(raw),
  };
}

export function createServer(store: Store, assets: Assets, opts: ServerOptions) {
  if (opts.secret.length < 32) throw new Error('the session secret must be at least 32 characters');
  const timeout = opts.timeoutMs ?? 10_000;
  // Why these numbers: docs/SECURITY.md. In short, an address is not a person: Indian mobile
  // networks put thousands of phones behind one address, so only the per-paddle limit is strict.
  const lim = { requests: 1200, joins: 60, bids: 30, streamsPerAddress: 100, streams: 5000, ...opts.limits };

  const app = Fastify({
    logger: opts.logger ?? false,
    trustProxy: opts.trustProxy || false,
    bodyLimit: 512, // the largest honest request is a bid: under 120 bytes
    routerOptions: { maxParamLength: 32 },
    forceCloseConnections: true,
    // Requests so broken that they never become a request: answer in our own few words.
    clientErrorHandler(err, socket) {
      const code = (err as { code?: string }).code;
      const status = code === 'ERR_HTTP_REQUEST_TIMEOUT' ? '408 Request Timeout' : code === 'HPE_HEADER_OVERFLOW' ? '431 Request Header Fields Too Large' : '400 Bad Request';
      if (socket.writable) socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
      else socket.destroy();
    },
    // Slow or silent connections are closed, so a few hundred of them cannot hold every seat.
    serverFactory: (handler) =>
      http.createServer({ headersTimeout: timeout, requestTimeout: timeout, keepAliveTimeout: 5000, connectionsCheckingInterval: Math.min(timeout, 2000), maxHeaderSize: 8192 }, handler),
  });
  // Only JSON bodies. A form on another site cannot send JSON without the browser asking us first.
  app.removeContentTypeParser('text/plain');

  const headers: Record<string, string> = {
    'content-security-policy': assets.csp,
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'permissions-policy': 'camera=(), geolocation=(), microphone=(), payment=()',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    ...(opts.https ? { 'strict-transport-security': 'max-age=15552000; includeSubDomains' } : {}),
  };

  const allowRequest = rateLimiter(lim.requests, 60_000);
  const allowJoin = rateLimiter(lim.joins, 600_000);
  const allowBid = rateLimiter(lim.bids, 60_000);
  const tooMany = (reply: FastifyReply, wait: number) => reply.code(429).header('retry-after', wait).send({ error: 'too many requests', retryAfterSeconds: wait });

  app.addHook('onRequest', async (req, reply) => {
    const wait = allowRequest(addressKey(req.ip));
    if (wait > 0) return tooMany(reply, wait);
  });
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.headers(headers);
    return payload;
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'not found' }));
  app.setErrorHandler((err: { statusCode?: number }, req, reply) => {
    if (temporary(err)) return reply.code(503).header('retry-after', 1).send({ error: 'busy, try again' });
    const status = typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) req.log.error(err);
    // Never the real message: it can name tables, files or the database address.
    return reply.code(status).send({ error: status === 500 ? 'internal error' : 'bad request' });
  });

  /**
   * A browser sends Origin with every POST made by a page. If it names another site, that site is
   * trying to act with our visitor's cookie. Programs without a browser send no Origin, and they
   * have no cookie of a victim to ride on.
   */
  const fromOurPage = (req: FastifyRequest) => {
    const site = req.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin') return false;
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    try {
      return new URL(origin).host === req.host;
    } catch {
      return false;
    }
  };

  // Who is asking. A paddle never changes, so remembering it saves a database read on every bid.
  const known = new Map<string, Bidder>();
  async function whoIs(req: FastifyRequest): Promise<Bidder | null> {
    const id = verify(opts.secret, cookie(req.headers.cookie, COOKIE));
    if (!id) return null;
    const hit = known.get(id);
    if (hit) return hit;
    const found = await store.findBidder(id);
    if (found) {
      if (known.size >= 50_000) known.delete(known.keys().next().value!);
      known.set(id, found);
    }
    return found;
  }

  // The page counts down on the database's clock, the only clock that decides anything.
  let clockAhead = 0;
  const syncClock = async () => {
    const before = Date.now();
    const there = await store.now();
    clockAhead = there - (before + Date.now()) / 2;
  };
  const now = () => Math.round(Date.now() + clockAhead);

  const page = pack(renderPage(assets, 'live'), 'text/html; charset=utf-8');
  app.get('/', async (req, reply) => {
    reply.type(page.type).header('etag', page.etag).header('cache-control', 'no-cache').header('vary', 'accept-encoding');
    if (req.headers['if-none-match'] === page.etag) return reply.code(304).send();
    const accepts = String(req.headers['accept-encoding'] ?? '');
    if (/\bbr\b/.test(accepts)) return reply.header('content-encoding', 'br').send(page.br);
    if (/\bgzip\b/.test(accepts)) return reply.header('content-encoding', 'gzip').send(page.gzip);
    return reply.send(page.raw);
  });

  // The list is the same for everybody, so a crowd asking at once shares one read.
  let list: { at: number; json: string } | undefined;
  let reading: Promise<string> | undefined;
  const lotsJson = async () => {
    if (list && Date.now() - list.at < 300) return list.json;
    reading ??= store
      .listLots()
      .then((lots) => (list = { at: Date.now(), json: JSON.stringify(lots) }).json)
      .finally(() => (reading = undefined));
    return reading;
  };
  app.get('/api/lots', async (_req, reply) =>
    reply.type('application/json; charset=utf-8').header('cache-control', 'no-store').send(`{"now":${now()},"demo":${opts.demo === true},"extendMs":${store.rules.extendMs},"lots":${await lotsJson()}}`));

  app.get('/api/lots/:id', async (req, reply) => {
    const id = lotId(req);
    const lot = id === null ? null : await store.getLot(id);
    if (!lot) return reply.code(404).send({ error: 'not found' });
    const me = lot.status === 'open' ? await whoIs(req) : null;
    reply.header('cache-control', 'no-store');
    return { now: now(), lot, yourLimit: me ? await store.myLimit(lot.id, me.id) : null };
  });

  app.get('/api/me', async (req, reply) => {
    const me = await whoIs(req);
    reply.header('cache-control', 'no-store');
    return { me: me ? { paddle: me.paddle } : null };
  });

  app.post('/api/join', async (req, reply) => {
    if (!fromOurPage(req)) return reply.code(403).send({ error: 'request from another site refused' });
    const have = await whoIs(req);
    if (have) return { me: { paddle: have.paddle } };
    const wait = allowJoin(addressKey(req.ip));
    if (wait > 0) return tooMany(reply, wait);
    const me = await store.createBidder();
    known.set(me.id, me);
    // HttpOnly: scripts cannot read it. SameSite=Strict: other sites cannot make the browser send it.
    reply.header('set-cookie', `${COOKIE}=${sign(opts.secret, me.id)}; Path=/; Max-Age=${MONTH}; HttpOnly; SameSite=Strict${opts.https ? '; Secure' : ''}`);
    return reply.code(201).send({ me: { paddle: me.paddle } });
  });

  app.post('/api/lots/:id/bids', async (req, reply) => {
    if (!fromOurPage(req)) return reply.code(403).send({ error: 'request from another site refused' });
    const me = await whoIs(req);
    if (!me) return reply.code(401).send({ error: 'get a paddle first' });
    const wait = allowBid(me.id);
    if (wait > 0) return tooMany(reply, wait);
    const id = lotId(req);
    const body = BidBody.safeParse(req.body);
    if (id === null) return reply.code(404).send({ error: 'not found' });
    if (!body.success) return reply.code(400).send({ error: 'a bid needs "max" (whole rupees) and "key" (8 to 64 letters or digits)' });
    const answer = await store.bid(me, id, body.data.max, body.data.key);
    if (answer === 'no_lot') return reply.code(404).send({ error: 'not found' });
    if (answer === 'key_reused') return reply.code(409).send({ error: 'this key was already used for another lot' });
    // A refused bid is an answer, not a failure: 200, with accepted false and the reason.
    return answer;
  });

  // Live updates, as server-sent events: a plain HTTP response that stays open.
  const hub = new Hub((lot, after) => store.eventsAfter(lot, after, PAGE));
  interface Stream { res: ServerResponse; busySince: number }
  const streams = new Set<Stream>();
  const perAddress = new Map<string, number>();
  let cutOff = 0;

  // The same events for a page whose network does not let a stream through: it asks every two seconds instead.
  app.get('/api/lots/:id/history', async (req, reply) => {
    const id = lotId(req);
    const asked = Number((req.query as { after?: string }).after ?? 0);
    const events = id === null ? null : await store.eventsAfter(id, Number.isInteger(asked) && asked >= 0 ? asked : 0, PAGE);
    if (!events || (events.length === 0 && !(await store.getLot(id!)))) return reply.code(404).send({ error: 'not found' });
    reply.header('cache-control', 'no-store');
    return { events };
  });

  // No HEAD twin for this one: a HEAD request would open a stream nobody reads.
  app.get('/api/lots/:id/events', { exposeHeadRoute: false }, async (req, reply) => {
    const id = lotId(req);
    const lot = id === null ? null : await store.getLot(id);
    if (!lot) return reply.code(404).send({ error: 'not found' });
    // After a lost connection the browser says which event it saw last, and we carry on from there.
    const asked = Number(req.headers['last-event-id'] ?? (req.query as { after?: string }).after ?? 0);
    const after = Number.isInteger(asked) && asked >= 0 ? Math.min(asked, lot.seq) : 0;
    // Closed, and the browser has seen it all. 204 is how a server says: stop reconnecting.
    if (lot.status !== 'open' && after >= lot.seq) return reply.code(204).send();
    const address = addressKey(req.ip);
    if ((lim.streams > 0 && streams.size >= lim.streams) || (lim.streamsPerAddress > 0 && (perAddress.get(address) ?? 0) >= lim.streamsPerAddress)) {
      return reply.code(503).header('retry-after', 5).send({ error: 'too many open streams' });
    }

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { ...headers, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    res.write('retry: 2000\n\n');
    const stream: Stream = { res, busySince: 0 };
    streams.add(stream);
    perAddress.set(address, (perAddress.get(address) ?? 0) + 1);

    const stop = hub.watch(
      lot.id,
      after,
      // A connection that has not finished sending the last batch gets no new one yet.
      () => !res.writableNeedDrain && !res.writableEnded && !res.destroyed,
      (events) => {
        res.write(events.map((e) => `id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
        if (res.writableNeedDrain) stream.busySince ||= Date.now();
        // The lot is over: nothing more will come. End the response when the last event is out.
        if (events.at(-1)!.kind === 'sold' || events.at(-1)!.kind === 'unsold') res.end();
      },
    );
    res.on('error', () => {}); // a write that raced with the visitor leaving: 'close' cleans up
    res.on('drain', () => {
      stream.busySince = 0;
      void hub.wake(lot.id); // free again: give it what it missed meanwhile
    });
    res.on('close', () => {
      stop();
      streams.delete(stream);
      const left = (perAddress.get(address) ?? 1) - 1;
      if (left > 0) perAddress.set(address, left);
      else perAddress.delete(address);
    });
  });

  app.get('/health', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    try {
      await store.ping();
      return { ok: true };
    } catch {
      return reply.code(503).send({ ok: false });
    }
  });

  let stopListening: (() => Promise<void>) | undefined;
  const timers: NodeJS.Timeout[] = [];
  const every = (ms: number, job: () => Promise<unknown> | void) => {
    let busy = false;
    timers.push(setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        await job();
      } catch {
        // The database is away for a moment. The next round tries again.
      } finally {
        busy = false;
      }
    }, ms));
  };
  app.addHook('onReady', async () => {
    await syncClock();
    // Every server hears about every bid, whichever server took it.
    stopListening = await store.listen((lot) => void hub.wake(lot));
    every(2000, () => hub.wakeAll()); // in case a wake-up call was lost
    every(30_000, syncClock);
    if ((opts.closeEveryMs ?? 250) > 0) every(opts.closeEveryMs ?? 250, () => store.closeDue());
    every(opts.heartbeatMs ?? 15_000, () => {
      // A comment line. It keeps proxies from closing a quiet stream and shows us dead ones.
      for (const s of streams) {
        if (s.busySince || s.res.writableEnded || s.res.destroyed) continue;
        s.res.write(': still here\n\n');
        if (s.res.writableNeedDrain) s.busySince = Date.now();
      }
    });
    const stuckMs = opts.stuckMs ?? 15_000;
    every(Math.min(stuckMs, 5000), () => {
      // Its phone is gone, or it never reads. Let it go: a living browser reconnects and resumes.
      for (const s of streams) {
        if (s.busySince && Date.now() - s.busySince > stuckMs) {
          cutOff++;
          s.res.destroy();
        }
      }
    });
  });
  app.addHook('preClose', async () => {
    for (const t of timers) clearInterval(t);
    for (const s of streams) s.res.end(); // their browsers reconnect, to another server or to us after a restart
  });
  app.addHook('onClose', async () => {
    await stopListening?.();
  });

  return Object.assign(app, { watchers: () => hub.size, cutOff: () => cutOff });
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL;
  const db = url ? connect(url) : undefined;
  if (db) await migrate(db);
  const store = db ? postgresStore(db) : memoryStore();
  if (!db) console.log('No DATABASE_URL: keeping everything in memory. Fine for trying it out on one server. Nothing survives a restart.');
  const production = process.env.NODE_ENV === 'production';
  let secret = process.env.SESSION_SECRET ?? '';
  if (!secret) {
    if (production) throw new Error('Set SESSION_SECRET to a long random text (for example: openssl rand -hex 32)');
    secret = randomBytes(32).toString('hex');
    console.log('No SESSION_SECRET set: using a new random one. Paddles are forgotten when the server restarts.');
  }
  const number = (name: string, fallback: number) => (Number.isFinite(Number(process.env[name] ?? NaN)) ? Number(process.env[name]) : fallback);
  // Without a database there are no lots unless the demonstration makes them, so it is on by default there.
  const demo = process.env.DEMO ? process.env.DEMO === '1' : !db;
  const app = createServer(store, await loadAssets(), {
    secret,
    demo,
    logger: production,
    trustProxy: process.env.TRUST_PROXY?.trim() || undefined,
    https: process.env.PUBLIC_HTTPS === '1',
    limits: process.env.LIMITS === 'off'
      ? { requests: 0, joins: 0, bids: 0, streamsPerAddress: 0 }
      : Object.fromEntries(
          (['requests', 'joins', 'bids', 'streamsPerAddress', 'streams'] as const)
            .map((name) => [name, number(`LIMIT_${name.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`, NaN)] as const)
            .filter(([, value]) => Number.isFinite(value)),
        ),
  });
  const stopHouse = new AbortController();
  if (demo) void runHouse(store, stopHouse.signal);
  const port = number('PORT', 3000);
  await app.listen({ port, host: process.env.HOST ?? '0.0.0.0' });
  console.log(`Open http://localhost:${port}${demo ? ' (demonstration: bots are bidding)' : ''}`);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, async () => {
      stopHouse.abort();
      await app.close();
      await db?.close();
      process.exit(0);
    });
  }
}
