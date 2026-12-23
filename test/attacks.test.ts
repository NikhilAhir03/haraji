// Every test here is something a stranger on the internet can try. Each one failed, or would have
// failed, at some point while this was being built.
import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import type { Db } from '../src/db.ts';
import { sign } from '../src/session.ts';
import { createBidder, createLot } from '../src/store.ts';
import { HOUR, openDb, raw, SECRET, serve, skip, sleep, until, url, visitor, watch, wipe } from './helpers.ts';

let db: Db;
let s: Awaited<ReturnType<typeof serve>>;
before(async () => {
  if (!url) return;
  db = await openDb();
  s = await serve(db);
});
beforeEach(async () => { if (url) await wipe(db); });
after(async () => {
  await s?.close();
  await db?.close();
});
const lotFor = (over: Partial<Parameters<typeof createLot>[1]> = {}) => createLot(db, { title: 'Seed drill, 9 rows', startPrice: 1000, increment: 100, lastsMs: HOUR, ...over });
const json = { 'content-type': 'application/json' };

test('nobody can bid with a paddle that is not theirs', { skip }, async () => {
  const lot = await lotFor();
  const victim = await createBidder(db);
  const real = sign(SECRET, victim.id);
  const tries = {
    'only the id, no signature': victim.id,
    'a made-up signature': `${victim.id}.${'A'.repeat(43)}`,
    'signed with a guessed secret': sign('guess-guess-guess-guess-guess-guess-12', victim.id),
    'the real signature on another id': `${victim.id.replace(/.$/, (c) => (c === '0' ? '1' : '0'))}.${real.split('.')[1]}`,
    'a signature cut short': real.slice(0, -4),
    'correctly signed, but nobody has this paddle': sign(SECRET, '00000000-0000-4000-8000-000000000000'),
  };
  for (const [what, token] of Object.entries(tries)) {
    const res = await fetch(`${s.base}/api/lots/${lot.id}/bids`, { method: 'POST', headers: { ...json, cookie: `paddle=${token}` }, body: JSON.stringify({ max: 5000, key: 'stolen-paddle-1' }) });
    assert.equal(res.status, 401, what);
    assert.deepEqual((await (await fetch(`${s.base}/api/me`, { headers: { cookie: `paddle=${token}` } })).json()), { me: null }, what);
  }
  assert.equal((await db.query('select count(*)::int as n from bids'))[0]!.n, 0);
  // The real cookie works, to prove the test would notice.
  const ok = await fetch(`${s.base}/api/lots/${lot.id}/bids`, { method: 'POST', headers: { ...json, cookie: `paddle=${real}` }, body: JSON.stringify({ max: 5000, key: 'the-real-owner' }) });
  assert.equal(ok.status, 200);
});

test('another website cannot make a visitor bid', { skip }, async () => {
  const lot = await lotFor();
  const v = visitor(s.base);
  await v.join();
  const bidFrom = (headers: Record<string, string>, body = JSON.stringify({ max: 5000, key: 'from-elsewhere' })) =>
    fetch(`${s.base}/api/lots/${lot.id}/bids`, { method: 'POST', headers: { cookie: v.cookie, ...headers }, body }).then((r) => r.status);
  assert.equal(await bidFrom({ ...json, origin: 'https://evil.example' }), 403, 'a script on another site');
  assert.equal(await bidFrom({ ...json, origin: 'null' }), 403, 'a sandboxed frame');
  assert.equal(await bidFrom({ ...json, 'sec-fetch-site': 'cross-site' }), 403, 'the browser says it comes from another site');
  assert.equal(await bidFrom({ ...json, 'sec-fetch-site': 'same-site' }), 403, 'a sister subdomain');
  assert.equal(await bidFrom({ 'content-type': 'application/x-www-form-urlencoded' }, 'max=5000&key=from-a-web-form'), 415, 'a plain web form');
  assert.equal(await bidFrom({ 'content-type': 'text/plain' }), 415, 'JSON dressed up as text');
  assert.equal((await fetch(`${s.base}/api/join`, { method: 'POST', headers: { ...json, origin: 'https://evil.example' }, body: '{}' })).status, 403);
  assert.equal((await db.query('select count(*)::int as n from bids'))[0]!.n, 0);
  // Our own page, as a browser sends it.
  assert.equal(await bidFrom({ ...json, origin: s.base, 'sec-fetch-site': 'same-origin' }), 200);
  // Reading is refused to other sites by the browser itself: we send no permission header.
  const read = await fetch(`${s.base}/api/lots`, { headers: { origin: 'https://evil.example' } });
  assert.equal(read.headers.get('access-control-allow-origin'), null);
});

test("the leader's limit and everybody's secret id never leave the server", { skip }, async () => {
  const lot = await lotFor();
  const [asha, bina] = [visitor(s.base), visitor(s.base)];
  await asha.join();
  await bina.join();
  const w = await watch(s.base, lot.id);
  await asha.bid(lot.id, 987_654, 'the-same-key-123');
  // Bina sends the very key Asha used. She must get her own answer, not a copy of Asha's.
  const copy = await bina.call(`/api/lots/${lot.id}/bids`, { method: 'POST', json: { max: 2000, key: 'the-same-key-123' } });
  assert.partialDeepStrictEqual(copy.body, { accepted: true, leading: false, yourLimit: null, price: 2100 });
  const refused = await bina.call(`/api/lots/${lot.id}/bids`, { method: 'POST', json: { max: 2100, key: 'bina-second-try' } });
  await until(() => w.events.length === 2);
  const seenByBina = [copy.text, refused.text, w.raw, ...(await Promise.all(['/api/lots', `/api/lots/${lot.id}`, '/api/me', '/', '/health'].map((p) => bina.call(p).then((r) => r.text))))].join('\n');
  assert.ok(!seenByBina.includes('987654') && !seenByBina.includes('987,654'), 'the limit leaked');
  assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.test(seenByBina), 'a secret id leaked');
  assert.equal((await asha.call(`/api/lots/${lot.id}`)).body.yourLimit, 987_654, 'the leader herself may see it');
  w.close();
});

test('limits: paddles, bids, requests and open streams all run out', { skip }, async () => {
  const lot = await lotFor();
  const t = await serve(db, { limits: { joins: 3, bids: 5, streamsPerAddress: 2, requests: 0 } });
  try {
    // Paddles: three per address, then wait.
    const statuses = [];
    for (let i = 0; i < 5; i++) statuses.push((await fetch(`${t.base}/api/join`, { method: 'POST', headers: json, body: '{}' })).status);
    assert.deepEqual(statuses, [201, 201, 201, 429, 429]);
    assert.equal((await db.query('select count(*)::int as n from bidders'))[0]!.n, 3);
    // Bids: five per paddle per minute. The sixth is not even looked at.
    const me = await createBidder(db);
    const post = (i: number) => fetch(`${t.base}/api/lots/${lot.id}/bids`, { method: 'POST', headers: { ...json, cookie: `paddle=${sign(SECRET, me.id)}` }, body: JSON.stringify({ max: 2000 + i, key: `fast-finger-${i}` }) });
    const answers = await Promise.all(Array.from({ length: 9 }, (_, i) => post(i)));
    assert.equal(answers.filter((r) => r.status === 200).length, 5);
    const late = answers.find((r) => r.status === 429)!;
    assert.ok(Number(late.headers.get('retry-after')) >= 1);
    assert.equal((await db.query('select count(*)::int as n from bids'))[0]!.n, 5);
    // Streams: two per address. A third is refused, until one of the first two closes.
    const [one, two] = [await watch(t.base, lot.id), await watch(t.base, lot.id)];
    assert.equal((await watch(t.base, lot.id)).status, 503);
    one.close();
    await until(() => t.app.watchers() === 1);
    const third = await watch(t.base, lot.id);
    assert.equal(third.status, 200);
    two.close();
    third.close();
  } finally {
    await t.close();
  }
  // Requests of any kind: here five per minute.
  const r = await serve(db, { limits: { requests: 5 } });
  try {
    const got = [];
    for (let i = 0; i < 7; i++) got.push((await fetch(`${r.base}/api/lots`)).status);
    assert.deepEqual(got, [200, 200, 200, 200, 200, 429, 429]);
    // A made-up "I am somebody else" header does not help, because we trust no proxy here.
    assert.equal((await fetch(`${r.base}/api/lots`, { headers: { 'x-forwarded-for': '203.0.113.77' } })).status, 429);
  } finally {
    await r.close();
  }
});

test('behind a proxy we believe that proxy, and only it', { skip }, async () => {
  const lot = await lotFor();
  const p = await serve(db, { trustProxy: '127.0.0.1', https: true, limits: { requests: 3 } });
  try {
    const from = (ip: string, path = '/api/lots') => fetch(p.base + path, { headers: { 'x-forwarded-for': ip } }).then((r) => r.status);
    assert.deepEqual([await from('198.51.100.1'), await from('198.51.100.1'), await from('198.51.100.1'), await from('198.51.100.1')], [200, 200, 200, 429]);
    assert.equal(await from('198.51.100.2'), 200, 'another visitor behind the same proxy is not punished');
    // The site is public under another name. The page's own requests carry that name and pass.
    const joined = await fetch(`${p.base}/api/join`, { method: 'POST', headers: { ...json, 'x-forwarded-for': '198.51.100.3', 'x-forwarded-host': 'haraji.example', origin: 'https://haraji.example' }, body: '{}' });
    assert.equal(joined.status, 201);
    assert.match(joined.headers.get('set-cookie')!, /; HttpOnly; SameSite=Strict; Secure$/);
    assert.equal(joined.headers.get('strict-transport-security'), 'max-age=15552000; includeSubDomains');
    const cookie = joined.headers.get('set-cookie')!.split(';')[0]!;
    const evil = await fetch(`${p.base}/api/lots/${lot.id}/bids`, { method: 'POST', headers: { ...json, cookie, 'x-forwarded-for': '198.51.100.4', 'x-forwarded-host': 'haraji.example', origin: 'https://haraji.example.evil.example' }, body: JSON.stringify({ max: 5000, key: 'lookalike-name' }) });
    assert.equal(evil.status, 403);
  } finally {
    await p.close();
  }
});

test('a watcher that stops reading is cut off, and holds almost no memory until then', { skip }, async () => {
  const lot = await lotFor();
  // Sixty megabytes of history: 60,000 events of a kilobyte each.
  await db.query(`insert into events (lot_id, seq, data) select $1, g, jsonb_build_object('seq', g, 'kind', 'lead', 'pad', repeat('x', 1000)) from generate_series(1, 60000) g`, [lot.id]);
  await db.query('update lots set seq = 60000 where id = $1', [lot.id]);
  const t = await serve(db, { stuckMs: 700, closeEveryMs: 0 });
  try {
    const before = process.memoryUsage().rss;
    const stuck = net.connect(t.port, '127.0.0.1');
    stuck.on('error', () => {});
    stuck.pause(); // connects, asks for everything, and never reads a byte
    stuck.write(`GET /api/lots/${lot.id}/events?after=0 HTTP/1.1\r\nHost: x\r\n\r\n`);
    await until(() => t.app.watchers() === 1, 3000, 'the stuck watcher to be registered');
    await sleep(400);
    assert.equal(t.app.cutOff(), 0, 'not yet: it may just be slow');
    await until(() => t.app.cutOff() === 1 && t.app.watchers() === 0, 6000, 'the stuck watcher to be cut off');
    const grew = (process.memoryUsage().rss - before) / 1e6;
    assert.ok(grew < 30, `memory grew by ${grew.toFixed(0)} MB while holding a stuck watcher`);
    stuck.destroy();
    // A watcher that does read gets the whole history, page by page, at its own pace.
    const reader = await watch(t.base, lot.id, { after: 0 });
    await until(() => reader.events.length === 60_000, 30_000, 'the reader to receive everything');
    assert.ok(reader.events.every((e, i) => e.seq === i + 1), 'in order, nothing missing');
    assert.equal(t.app.cutOff(), 1, 'the healthy reader was never cut off');
    reader.close();
  } finally {
    await t.close();
  }
});

test('slow, huge and broken requests are dropped', { skip }, async () => {
  const lot = await lotFor();
  const t = await serve(db, { timeoutMs: 400 });
  try {
    const v = visitor(t.base);
    await v.join();
    // Half a request, then silence: the classic way to hold a seat forever.
    const started = Date.now();
    const half = await raw(t.port, 'POST /api/join HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{"na', 5000);
    assert.ok(Date.now() - started < 3000, 'the connection was closed by the server');
    assert.equal(half, 'HTTP/1.1 408 Request Timeout\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
    assert.equal(await raw(t.port, 'GET /api/lots HTTP/1.1\r\nHost: x\r\nX-Slow: ', 5000), 'HTTP/1.1 408 Request Timeout\r\nconnection: close\r\ncontent-length: 0\r\n\r\n', 'headers that never end');
    const big = await v.call(`/api/lots/${lot.id}/bids`, { method: 'POST', json: { max: 5000, key: 'k'.repeat(40), pad: 'x'.repeat(2000) } });
    assert.equal(big.status, 413);
    assert.match(await raw(t.port, `GET /api/lots HTTP/1.1\r\nHost: x\r\nX-Big: ${'a'.repeat(20_000)}\r\n\r\n`), /^HTTP\/1\.1 431/);
    assert.match(await raw(t.port, 'GARBAGE\r\n\r\n'), /^HTTP\/1\.1 400/);
    assert.equal((await v.call(`/api/lots/${'9'.repeat(500)}`)).status, 414);
    assert.equal((await v.call(`/api/lots/${lot.id}/bids`, { method: 'POST', headers: json, body: '{"max": 5000, "key": ' })).status, 400);
    for (const [method, path] of [['GET', '/api/join'], ['PUT', `/api/lots/${lot.id}`], ['DELETE', `/api/lots/${lot.id}`], ['GET', '/.env'], ['GET', '/package.json'], ['GET', '/src/server.ts']] as const) {
      assert.equal((await v.call(path, { method })).status, 404, `${method} ${path}`);
    }
    // Paths that try to climb out. Sent raw, because a normal client tidies them up first.
    for (const path of ['/../../etc/passwd', '/api/lots/1/events/../../../me', '/%2e%2e/%2e%2e/etc/passwd', '//evil.example/x']) {
      assert.match(await raw(t.port, `GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`), /^HTTP\/1\.1 (400|404)/, path);
    }
    for (const q of ['after=1&after=2', 'after=abc', 'after=1e99', 'after=%00', 'after=-1']) assert.ok([200, 204].includes((await watchOnce(t.base, lot.id, q)).status), q);
    assert.equal((await db.query('select count(*)::int as n from bids'))[0]!.n, 0);
  } finally {
    await t.close();
  }
});
async function watchOnce(base: string, lot: number, query: string) {
  const stop = new AbortController();
  const res = await fetch(`${base}/api/lots/${lot}/events?${query}`, { signal: stop.signal });
  stop.abort();
  return res;
}

test('every answer carries the protective headers, and errors say nothing useful to an attacker', { skip }, async () => {
  const lot = await lotFor();
  let broken: Error | undefined;
  const flaky: Db = { ...db, query: (sql, params) => (broken ? Promise.reject(broken) : db.query(sql, params)), tx: (fn) => (broken ? Promise.reject(broken) : db.tx(fn)) };
  const t = await serve(flaky, { closeEveryMs: 0 });
  try {
    const v = visitor(t.base);
    await v.join();
    const w = await watch(t.base, lot.id);
    const all = [await v.call('/'), await v.call('/api/lots'), await v.call('/api/me'), await v.call('/api/nope'), await v.call(`/api/lots/${lot.id}/bids`, { method: 'POST', json: {} }), { headers: w.headers }];
    for (const r of all) {
      assert.match(r.headers.get('content-security-policy')!, /^default-src 'none'; script-src 'sha256-[\w+/=]+'; style-src 'sha256-[\w+/=]+'; img-src data:; font-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'$/);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(r.headers.get('x-frame-options'), 'DENY');
      assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(r.headers.get('x-powered-by'), null);
      assert.equal(r.headers.get('strict-transport-security'), null, 'only promised when the site really is on HTTPS');
    }
    w.close();

    broken = Object.assign(new Error('relation "secret_table" does not exist at /srv/haraji/src/store.ts:42 (postgres://admin:hunter2@10.0.0.5/prod)'), { code: '42P01' });
    for (const r of [await v.call('/api/lots/1'), await v.call(`/api/lots/${lot.id}/bids`, { method: 'POST', json: { max: 5000, key: 'while-it-is-broken' } })]) {
      assert.deepEqual([r.status, r.body], [500, { error: 'internal error' }]);
    }
    assert.deepEqual((await v.call('/health')).body, { ok: false });
    // The database is restarting: that is not our bug, so say "try again" and when.
    broken = Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' });
    const busy = await v.call(`/api/lots/${lot.id}/bids`, { method: 'POST', json: { max: 5000, key: 'while-it-restarts' } });
    assert.deepEqual([busy.status, busy.headers.get('retry-after'), busy.body], [503, '1', { error: 'busy, try again' }]);
    broken = undefined;
    assert.equal((await v.bid(lot.id, 5000, 'while-it-restarts')).accepted, true, 'and trying again with the same key works');
  } finally {
    await t.close();
  }
});

test('text from the database cannot become code in the page', { skip }, async () => {
  // Only the operator can create lots. Even so: if a bad title got in, it must stay text.
  const lot = await lotFor({ title: '</script><script>alert(1)</script>', detail: '<img src=x onerror=alert(2)> "quotes" \u2028 &amp;' });
  const list = await fetch(`${s.base}/api/lots`);
  assert.match(list.headers.get('content-type')!, /^application\/json/);
  assert.equal((await list.json()).lots[0].title, '</script><script>alert(1)</script>');
  const page = await (await fetch(s.base + '/')).text();
  assert.ok(!page.includes('alert(1)'), 'the page itself contains no lot text at all: it is fetched and written with textContent');
  assert.equal(page.match(/<script/g)!.length, 1);
  assert.ok(!/ on\w+=|javascript:/i.test(page.replace(/<script>[\s\S]*<\/script>/, '')), 'no inline handlers');
  assert.ok(lot.id > 0);
});

test('the server refuses to start with a weak secret', { skip }, async () => {
  await assert.rejects(serve(db, { secret: 'short' }), /at least 32 characters/);
  await sleep(0);
});
