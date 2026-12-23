import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { auditAll } from '../src/audit.ts';
import type { Db } from '../src/db.ts';
import { closeDue, createLot } from '../src/store.ts';
import { HOUR, openDb, serve, skip, sleep, until, url, visitor, watch, wipe } from './helpers.ts';

let db: Db;
let a: Awaited<ReturnType<typeof serve>>;
let b: Awaited<ReturnType<typeof serve>>; // a second server on the same database
before(async () => {
  if (!url) return;
  db = await openDb();
  a = await serve(db);
  b = await serve(db, { closeEveryMs: 0 });
});
beforeEach(async () => { if (url) await wipe(db); });
after(async () => {
  await a?.close();
  await b?.close();
  await db?.close();
});
const tractor = (lastsMs = HOUR) => createLot(db, { title: 'Mahindra 575 DI tractor', detail: '45 HP', startPrice: 1000, increment: 100, lastsMs });

test('a visitor gets a paddle, and keeps it', { skip }, async () => {
  const v = visitor(a.base);
  assert.deepEqual((await v.call('/api/me')).body, { me: null });
  const first = await v.call('/api/join', { method: 'POST', json: {} });
  assert.equal(first.status, 201);
  assert.match(first.headers.get('set-cookie')!, /^paddle=[0-9a-f-]{36}\.[\w-]{43}; Path=\/; Max-Age=2592000; HttpOnly; SameSite=Strict$/);
  const paddle = first.body.me.paddle;
  assert.deepEqual((await v.call('/api/me')).body, { me: { paddle } });
  const again = await v.call('/api/join', { method: 'POST', json: {} });
  assert.deepEqual([again.status, again.body], [200, { me: { paddle } }]);
  assert.equal((await db.query('select count(*)::int as n from bidders'))[0]!.n, 1);
  // The other server knows the same paddle: the cookie carries it, not the server's memory.
  const other = visitor(b.base);
  other.cookie = v.cookie;
  assert.deepEqual((await other.call('/api/me')).body, { me: { paddle } });
});

test('two people bid over HTTP and both see the truth', { skip }, async () => {
  const lot = await tractor();
  const [asha, bina] = [visitor(a.base), visitor(b.base)];
  const [pa, pb] = [await asha.join(), await bina.join()];

  assert.deepEqual(await asha.bid(lot.id, 5000, 'asha-key-0001'), { accepted: true, leading: true, yourLimit: 5000, price: 1000, endsAt: lot.endsAt });
  assert.deepEqual(await bina.bid(lot.id, 2000, 'bina-key-0001'), { accepted: true, leading: false, yourLimit: null, price: 2100, endsAt: lot.endsAt });
  assert.deepEqual(await bina.bid(lot.id, 2100, 'bina-key-0002'), { accepted: false, refusal: 'too_low', minimum: 2200, leading: false, yourLimit: null, price: 2100, endsAt: lot.endsAt });
  // The same request again, through the other server, much later: the same answer, byte for byte.
  const first = await asha.call(`/api/lots/${lot.id}/bids`, { method: 'POST', json: { max: 9000, key: 'asha-key-0002' } });
  await bina.bid(lot.id, 2500, 'bina-key-0003');
  const other = visitor(b.base);
  other.cookie = asha.cookie;
  const repeat = await other.call(`/api/lots/${lot.id}/bids`, { method: 'POST', json: { max: 9000, key: 'asha-key-0002' } });
  assert.equal(repeat.text, first.text);
  assert.equal((await db.query('select count(*)::int as n from bids'))[0]!.n, 5);

  const forAsha = (await asha.call(`/api/lots/${lot.id}`)).body;
  const forBina = (await bina.call(`/api/lots/${lot.id}`)).body;
  assert.partialDeepStrictEqual(forAsha, { yourLimit: 9000, lot: { id: lot.id, title: 'Mahindra 575 DI tractor', price: 2600, leader: { paddle: pa, bot: false }, seq: 3, minimum: 2700, status: 'open' } });
  assert.equal(forBina.yourLimit, null);
  assert.deepEqual(forBina.lot, forAsha.lot);
  assert.ok(Math.abs(forAsha.now - Date.now()) < 2000, 'the server tells the page what time it is');

  const list = (await bina.call('/api/lots')).body;
  assert.deepEqual(list.lots, [forAsha.lot]);
  assert.equal(list.demo, false);
  assert.ok(pb > pa);
});

test('requests that make no sense are refused politely', { skip }, async () => {
  const lot = await tractor();
  const v = visitor(a.base);
  assert.equal((await v.call(`/api/lots/${lot.id}/bids`, { method: 'POST', json: { max: 5000, key: 'no-paddle-yet' } })).status, 401);
  await v.join();
  const post = (json: unknown, path = `/api/lots/${lot.id}/bids`) => v.call(path, { method: 'POST', json }).then((r) => r.status);
  for (const bad of [
    { max: 1500.5, key: 'half-a-rupee' }, { max: -5, key: 'negative-bid' }, { max: 0, key: 'zero-rupees' }, { max: 2e9, key: 'far-too-much' },
    { max: '5000', key: 'text-not-number' }, { max: 5000 }, { key: 'no-amount-1' }, { max: 5000, key: 'short' }, { max: 5000, key: 'bad key!' },
    { max: 5000, key: 'x'.repeat(65) }, { max: 5000, key: 'extra-field-1', price: 1 }, [], 'hello', null,
  ]) assert.equal(await post(bad), 400, JSON.stringify(bad));
  assert.equal(await post({ max: 5000, key: 'unknown-lot-1' }, '/api/lots/999999/bids'), 404);
  for (const id of ['0', '-1', 'abc', '1.5', '1e3', '99999999999999999999', '1%3Bdrop%20table%20lots']) {
    assert.equal(await post({ max: 5000, key: 'strange-lot-id' }, `/api/lots/${id}/bids`), 404, id);
    assert.equal((await v.call(`/api/lots/${id}`)).status, 404, id);
    assert.equal((await v.call(`/api/lots/${id}/events`)).status, 404, id);
  }
  assert.equal(await post({ max: 5000, key: 'one-key-two-lots' }), 200);
  assert.equal(await post({ max: 5000, key: 'one-key-two-lots' }, `/api/lots/${(await tractor()).id}/bids`), 409);
  assert.equal((await v.call('/api/nothing-here')).status, 404);
  assert.equal((await db.query('select count(*)::int as n from bids'))[0]!.n, 1, 'only the one good bid was recorded');
});

test('a watcher is told everything, in order, whichever server took the bid', { skip }, async () => {
  const lot = await tractor();
  const [asha, bina] = [visitor(a.base), visitor(b.base)];
  const [pa, pb] = [await asha.join(), await bina.join()];
  const onA = await watch(a.base, lot.id);
  const onB = await watch(b.base, lot.id);
  assert.equal(onA.status, 200);
  assert.match(onA.headers.get('content-type')!, /^text\/event-stream/);
  await until(() => a.app.watchers() === 1 && b.app.watchers() === 1);

  const sent = Date.now();
  await asha.bid(lot.id, 3000, 'asha-key-0001'); // through server A
  await until(() => onB.events.length === 1, 1500, 'the event on the other server');
  assert.ok(Date.now() - sent < 1000, 'it arrived by notification, not by the slow regular check');
  await bina.bid(lot.id, 2000, 'bina-key-0001'); // through server B
  await bina.bid(lot.id, 4000, 'bina-key-0002');
  await until(() => onA.events.length === 3 && onB.events.length === 3);
  assert.deepEqual(onA.events, onB.events);
  assert.deepEqual(onA.events.map((e) => [e.seq, e.kind, e.by!.paddle, e.leader!.paddle, e.price]), [[1, 'lead', pa, pa, 1000], [2, 'outbid', pb, pa, 2100], [3, 'lead', pb, pb, 3100]]);
  assert.match(onA.raw, /^retry: 2000\n\nid: 1\ndata: \{/);
  onA.close();
  onB.close();
  await until(() => a.app.watchers() === 0 && b.app.watchers() === 0, 2000, 'the server to forget closed streams');
});

test('after a lost connection a watcher gets exactly what it missed', { skip }, async () => {
  const lot = await tractor();
  const [asha, bina] = [visitor(a.base), visitor(a.base)];
  await asha.join();
  await bina.join();
  const first = await watch(a.base, lot.id);
  await asha.bid(lot.id, 1500, 'asha-key-0001');
  await bina.bid(lot.id, 2500, 'bina-key-0001');
  await until(() => first.events.length === 2);
  first.close(); // the train enters a tunnel
  await asha.bid(lot.id, 3500, 'asha-key-0002');
  await bina.bid(lot.id, 4500, 'bina-key-0002');
  await asha.bid(lot.id, 4000, 'asha-key-0003');
  const back = await watch(a.base, lot.id, { lastEventId: 2 }); // what a browser sends by itself
  await until(() => back.events.length === 3);
  await sleep(100);
  assert.deepEqual(back.events.map((e) => e.seq), [3, 4, 5]);
  // A page that just opened asks for the last few events to fill its list.
  const late = await watch(a.base, lot.id, { after: 3 });
  await until(() => late.events.length === 2);
  assert.deepEqual(late.events.map((e) => e.seq), [4, 5]);
  // The same events without a stream, for networks that do not let one through.
  const pull = async (after: number | string) => (await fetch(`${a.base}/api/lots/${lot.id}/history?after=${after}`)).json();
  assert.deepEqual((await pull(3)).events, late.events);
  assert.deepEqual(((await pull(0)).events as { seq: number }[]).map((e) => e.seq), [1, 2, 3, 4, 5]);
  assert.deepEqual([(await pull(5)).events, ((await pull('junk')).events as unknown[]).length], [[], 5]);
  assert.equal((await fetch(`${a.base}/api/lots/999999/history`)).status, 404);
  assert.equal((await fetch(`${a.base}/api/lots/${lot.id}/events`, { method: 'HEAD' })).status, 404, 'no stream is opened for a HEAD request');
  // Nonsense positions start from the beginning or the end, they never break the stream.
  const garbage = await watch(a.base, lot.id, { after: -7 });
  const future = await watch(a.base, lot.id, { lastEventId: 999 });
  await until(() => garbage.events.length === 5);
  await asha.bid(lot.id, 9000, 'asha-key-0004');
  await until(() => future.events.length === 1 && garbage.events.length === 6);
  assert.deepEqual(future.events.map((e) => e.seq), [6]);
  for (const w of [back, late, garbage, future]) w.close();
});

test('when the lot closes the stream says so, ends, and tells the browser to stop', { skip }, async () => {
  // Two more servers, with no extra time for late bids. Only the first one closes lots.
  const c = await serve(db, { rules: { extendMs: 0 } });
  const d = await serve(db, { rules: { extendMs: 0 }, closeEveryMs: 0 });
  try {
    const lot = await tractor(500);
    const asha = visitor(c.base);
    const pa = await asha.join();
    const w = await watch(d.base, lot.id);
    await asha.bid(lot.id, 1500, 'asha-key-0001');
    await until(() => w.ended, 4000, 'the stream to end'); // one server closed the lot, the other told the watcher
    assert.deepEqual(w.events.map((e) => e.kind), ['lead', 'sold']);
    assert.partialDeepStrictEqual(w.events[1], { seq: 2, kind: 'sold', price: 1000, leader: { paddle: pa, bot: false }, at: lot.endsAt });
    assert.equal((await watch(d.base, lot.id, { lastEventId: 2 })).status, 204);
    // Somebody who opens the page later still gets the story.
    const late = await watch(c.base, lot.id);
    await until(() => late.ended);
    assert.deepEqual(late.events.map((e) => e.kind), ['lead', 'sold']);
    assert.equal(await closeDue(db), 0);
    assert.partialDeepStrictEqual((await asha.call(`/api/lots/${lot.id}`)).body, { yourLimit: null, lot: { status: 'sold', price: 1000 } });
  } finally {
    await c.close();
    await d.close();
  }
});

test('200 bids from 40 people over two servers: every watcher sees the same complete story', { skip }, async () => {
  const lot = await tractor();
  const crowd = await Promise.all(Array.from({ length: 40 }, async (_, i) => {
    const v = visitor(i % 2 ? a.base : b.base);
    await v.join();
    return v;
  }));
  const watchers = await Promise.all(Array.from({ length: 6 }, (_, i) => watch(i % 2 ? a.base : b.base, lot.id)));
  let seed = 11;
  const random = (n: number) => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32) * n | 0;
  const answers = await Promise.all(Array.from({ length: 200 }, (_, i) => crowd[i % 40]!.bid(lot.id, 1000 + random(300) * 100, `storm-bid-${i}`)));
  assert.ok(answers.every((x) => typeof x.accepted === 'boolean'));
  const [{ seq }] = await db.query('select seq from lots where id = $1', [lot.id]) as [{ seq: number }];
  await until(() => watchers.every((w) => w.events.length === seq), 5000, 'all watchers to catch up');
  for (const w of watchers) {
    assert.deepEqual(w.events.map((e) => e.seq), Array.from({ length: seq }, (_, i) => i + 1));
    assert.deepEqual(w.events, watchers[0]!.events);
    w.close();
  }
  assert.ok(seq > 5);
  assert.deepEqual(await auditAll(db), { lots: 1, bids: 200, events: seq, problems: [] });
});

test('a quiet stream stays open past the request time limit and shows signs of life', { skip }, async () => {
  const s = await serve(db, { timeoutMs: 300, heartbeatMs: 120, closeEveryMs: 0 });
  try {
    const lot = await tractor();
    const asha = visitor(s.base);
    await asha.join();
    const w = await watch(s.base, lot.id);
    await sleep(1200); // four times the limit
    assert.equal(w.ended, false);
    assert.ok(w.raw.split(': still here').length > 4);
    await asha.bid(lot.id, 1500, 'asha-key-0001');
    await until(() => w.events.length === 1);
    // Closing the server ends open streams instead of waiting for them.
    const started = Date.now();
    await s.close();
    await until(() => w.ended, 1000, 'the stream to end with the server');
    assert.ok(Date.now() - started < 1000);
  } finally {
    await s.close().catch(() => {});
  }
});

test('the page is one small file, and health says only yes or no', { skip }, async () => {
  const page = await fetch(a.base + '/', { headers: { 'accept-encoding': 'br' } });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-encoding'), 'br');
  assert.match(await page.text(), /<title>Haraji/);
  assert.equal((await fetch(a.base + '/', { headers: { 'if-none-match': page.headers.get('etag')! } })).status, 304);
  const health = await fetch(a.base + '/health');
  assert.deepEqual([health.status, await health.json()], [200, { ok: true }]);
});
