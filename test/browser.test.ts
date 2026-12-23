// The page in a real browser, against a real server. Needs Google Chrome (or CHROME_PATH) and Postgres.
import assert from 'node:assert/strict';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test, type TestContext } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright-core';
import type { Db } from '../src/db.ts';
import { createLot, getLot } from '../src/store.ts';
import { loadAssets, renderPage } from '../src/web/page.ts';
import { HOUR, openDb, serve, sleep, url, visitor, wipe } from './helpers.ts';

let db: Db;
let browser: Browser | undefined;
let s: Awaited<ReturnType<typeof serve>>;
const problems: string[] = []; // anything the browser complains about: script errors, blocked code, failed loads

before(async () => {
  if (!url) return;
  const root = process.getuid?.() === 0; // Chrome's sandbox does not run as root (as in a container)
  const launch = process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' as const };
  browser = await chromium.launch({ ...launch, args: root ? ['--no-sandbox'] : [] }).catch(() => undefined);
  db = await openDb();
  s = await serve(db);
});
beforeEach(async () => {
  problems.length = 0;
  if (url) await wipe(db);
});
after(async () => {
  await browser?.close();
  await s?.close();
  await db?.close();
});

/** Skips with a reason when there is no database or no browser. */
function ready(t: TestContext): boolean {
  if (!url) t.skip('set TEST_DATABASE_URL to a Postgres database to run this');
  else if (!browser) t.skip('install Google Chrome, or set CHROME_PATH to a Chromium browser, to run this');
  return Boolean(url && browser);
}
const lotFor = (lastsMs = HOUR) => createLot(db, { title: 'Rotavator, 6 feet', detail: '42 blades', startPrice: 1000, increment: 100, lastsMs });

/** A person with their own browser profile, on a phone-sized screen. */
async function open(address: string, size = { width: 390, height: 844 }) {
  const context = await browser!.newContext({ viewport: size });
  const page = await context.newPage();
  page.on('pageerror', (e) => problems.push(`error: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|net::ERR/.test(m.text())) problems.push(`console: ${m.text()}`); });
  const streams: number[] = [];
  page.on('response', (r) => { if (r.url().includes('/events')) streams.push(r.status()); });
  await page.goto(address);
  await page.locator('#title:not(:empty)').waitFor();
  return { page, context, streams };
}
const see = (page: Page, selector: string, text: string | RegExp, ms = 6000) => page.locator(selector, { hasText: text }).first().waitFor({ timeout: ms });
async function join(page: Page): Promise<number> {
  await page.click('#join');
  await page.locator('#mine-no:not(:empty)').waitFor();
  return Number(await page.textContent('#mine-no'));
}
async function bidUpTo(page: Page, amount: number) {
  await page.fill('#limit', String(amount));
  await page.click('#send');
}

test('two people bid against each other, and both screens tell the truth', async (t) => {
  if (!ready(t)) return;
  const lot = await lotFor();
  const [a, b] = [await open(`${s.base}/#lot-${lot.id}`), await open(`${s.base}/#lot-${lot.id}`)];
  assert.equal(await a.page.textContent('#leader'), 'No bids yet.');
  const [pa, pb] = [await join(a.page), await join(b.page)];
  const [cookie] = await a.context.cookies();
  assert.partialDeepStrictEqual(cookie, { name: 'paddle', httpOnly: true, sameSite: 'Strict' });

  await bidUpTo(a.page, 2345);
  await see(a.page, '#status', 'You lead. Your limit is ₹2,345.');
  await see(b.page, '#leader', `Paddle ${pa} leads.`, 3000); // pushed by the server, nobody reloaded
  assert.equal(await b.page.textContent('#price'), '₹1,000');
  assert.equal(await b.page.textContent('#send'), 'Bid up to ₹1,100', 'the amount follows the auction');

  await b.page.click('#send'); // the lowest bid: not enough against a limit of 2,345
  await see(b.page, '#note', 'Somebody else has a higher limit. The price is now ₹1,200.');
  await see(a.page, '#feed', `Paddle ${pb} bid against you. You still lead. The price is now ₹1,200.`);
  const everythingBSees = await b.page.content();
  assert.ok(!everythingBSees.includes('2345') && !everythingBSees.includes('2,345'), "A's limit is nowhere in B's page");

  await bidUpTo(b.page, 9000); // far above the price: the page asks once more
  await see(b.page, '#send', 'Tap again to confirm ₹9,000');
  assert.equal((await getLot(db, lot.id))!.price, 1200, 'nothing was sent yet');
  await b.page.click('#send');
  await see(b.page, '#status', 'You lead. Your limit is ₹9,000.');
  await see(a.page, '#note', 'You are outbid. Bid at least ₹2,545 to lead again.');
  await see(a.page, '#leader', `Paddle ${pb} leads.`);
  assert.equal(await a.page.textContent('#price'), '₹2,445');
  assert.equal(await a.page.inputValue('#limit'), '2545', 'one tap away from bidding again');
  assert.match(await a.page.title(), /^₹2,445, Rotavator, 6 feet/);
  assert.equal(await a.page.locator('#feed li').count(), 3);
  assert.deepEqual(problems, [], 'the browser blocked nothing and reported no error');
});

test('a phone goes through a tunnel and comes out knowing everything', async (t) => {
  if (!ready(t)) return;
  const lot = await lotFor();
  // A reaches the server through a pipe that the test can cut.
  const sockets = new Set<net.Socket>();
  let down = false;
  const pipe = net.createServer((client) => {
    if (down) return void client.destroy();
    const upstream = net.connect(s.port, '127.0.0.1');
    for (const x of [client, upstream]) {
      sockets.add(x);
      x.on('error', () => {}).on('close', () => { sockets.delete(x); client.destroy(); upstream.destroy(); });
    }
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((r) => pipe.listen(0, '127.0.0.1', r));
  const via = `http://127.0.0.1:${(pipe.address() as AddressInfo).port}`;
  try {
    const a = await open(`${via}/#lot-${lot.id}`);
    const b = visitor(s.base);
    await join(a.page);
    const pb = await b.join();
    await bidUpTo(a.page, 2000);
    await see(a.page, '#status', 'You lead.');

    down = true; // into the tunnel
    for (const x of sockets) x.destroy();
    await b.bid(lot.id, 1500, 'while-a-is-away-1');
    await b.bid(lot.id, 1800, 'while-a-is-away-2');
    await b.bid(lot.id, 5000, 'while-a-is-away-3');
    await see(a.page, '#banner', 'Connection lost. Trying again. The price below may be old.', 8000);
    assert.equal(await a.page.textContent('#leader'), 'You lead.', 'it shows what it last knew, and says it may be old');
    await a.page.click('#more');
    await a.page.click('#send'); // a bid in the tunnel: tried four times, then told honestly
    await see(a.page, '#note', 'We could not reach the server, so we do not know if your bid arrived.', 12_000);

    down = false; // out again
    await see(a.page, '#leader', `Paddle ${pb} leads.`, 12_000);
    await see(a.page, '#note', 'You are outbid.');
    await a.page.locator('#banner').waitFor({ state: 'hidden' });
    assert.equal(await a.page.textContent('#price'), '₹2,100');
    assert.equal(await a.page.locator('#feed li').count(), 4, 'its own bid and the three it missed, none twice');
    assert.equal((await getLot(db, lot.id))!.seq, 4, 'the bid from inside the tunnel never arrived, and was not invented');
    assert.deepEqual(problems, []);
  } finally {
    for (const x of sockets) x.destroy();
    pipe.close();
  }
});

test('where a stream is refused, the page asks every two seconds instead', async (t) => {
  if (!ready(t)) return;
  const one = await serve(db, { limits: { streamsPerAddress: 1 } });
  try {
    const lot = await lotFor();
    const first = await open(`${one.base}/#lot-${lot.id}`);
    await sleep(300);
    const second = await open(`${one.base}/#lot-${lot.id}`); // same address: its stream is refused
    const bidder = visitor(one.base);
    const paddle = await bidder.join();
    await bidder.bid(lot.id, 3000, 'seen-without-stream');
    await see(first.page, '#leader', `Paddle ${paddle} leads.`, 2000);
    await see(second.page, '#leader', `Paddle ${paddle} leads.`, 6000);
    assert.deepEqual([first.streams[0], second.streams[0]], [200, 503]);
    assert.ok(!(await second.page.locator('#banner').isVisible()), 'no alarm: the page works, only a little slower');
    assert.deepEqual(problems, []);
  } finally {
    await one.close();
  }
});

test('the last seconds: a late bid adds time, then the lot is sold once and everybody is told', async (t) => {
  if (!ready(t)) return;
  const quick = await serve(db, { rules: { extendMs: 4000 } }); // "late" means the last four seconds here
  try {
    const lot = await lotFor(9000);
    const [a, w] = [await open(`${quick.base}/#lot-${lot.id}`), await open(`${quick.base}/#lot-${lot.id}`)];
    const pa = await join(a.page);
    await a.page.locator('body.late').waitFor({ timeout: 9000 }); // the countdown turned yellow
    await a.page.click('#send');
    await see(a.page, '#feed', 'You lead at ₹1,000. Time was added.');
    assert.ok((await getLot(db, lot.id))!.endsAt > lot.endsAt, 'the end moved');
    await see(a.page, '#status', 'You won this lot for ₹1,000.', 10_000);
    await see(w.page, '#leader', `Paddle ${pa} won this lot.`);
    assert.equal(await w.page.textContent('#price-label'), 'Sold for');
    assert.equal(await a.page.textContent('#time-word'), 'Closed');
    assert.ok(!(await a.page.locator('#bid-form').isVisible()), 'nothing left to bid on');
    // Somebody who opens the page after the sale still gets the story.
    const late = await open(`${quick.base}/#lot-${lot.id}`);
    await see(late.page, '#feed', `Sold to paddle ${pa} for ₹1,000.`);
    assert.equal(await late.page.locator('#feed li').count(), 2);
    await sleep(2500); // long enough for a reconnect loop to show itself
    assert.deepEqual([a.streams, w.streams, late.streams], [[200], [200], [200]], 'one stream each, and no reconnecting to a finished lot');
    assert.ok(!(await a.page.locator('#banner').isVisible()));
    assert.deepEqual(problems, []);
  } finally {
    await quick.close();
  }
});

test('the whole thing works with a keyboard on a small screen', async (t) => {
  if (!ready(t)) return;
  const lot = await lotFor();
  const small = await open(`${s.base}/#lot-${lot.id}`, { width: 320, height: 640 });
  await small.page.keyboard.press('Tab');
  assert.equal(await small.page.evaluate(() => document.activeElement?.id), 'join', 'the first stop is the way in');
  await small.page.keyboard.press('Enter');
  await small.page.locator('#mine-no:not(:empty)').waitFor();
  assert.equal(await small.page.evaluate(() => document.activeElement?.id), 'limit', 'focus moves to the amount');
  await small.page.keyboard.press('End');
  await small.page.keyboard.type('0'); // 1000 becomes 10000: a slip of the finger
  await small.page.keyboard.press('Enter');
  await see(small.page, '#note', '₹10,000 is far above the price. Tap again if you mean it.');
  await small.page.keyboard.press('Backspace');
  await small.page.keyboard.press('Enter');
  await see(small.page, '#status', 'You lead. Your limit is ₹1,000.');
  for (const text of ['abc', '12.5', '']) {
    await small.page.fill('#limit', text);
    await small.page.keyboard.press('Enter');
    await see(small.page, '#note', 'Enter the amount in whole rupees, like 25000.');
  }
  assert.equal((await getLot(db, lot.id))!.seq, 1, 'only the one real bid reached the server');
  assert.ok(await small.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing sticks out sideways');
  assert.deepEqual(problems, []);
});

test('the sample page plays the auction with no server at all', async (t) => {
  if (!ready(t)) return;
  const context = await browser!.newContext({ viewport: { width: 390, height: 844 }, offline: true });
  const page = await context.newPage();
  page.on('pageerror', (e) => problems.push(`error: ${e.message}`));
  await page.setContent(renderPage(await loadAssets(), 'sample'));
  await page.locator('#title:not(:empty)').waitFor();
  await see(page, '#banner', 'Sample room. The other bidders are bots, and nothing is really for sale.');
  assert.equal(await page.locator('#lots li').count(), 3);
  assert.equal(await join(page), 15);
  await bidUpTo(page, 2_000_000);
  await page.click('#send'); // confirm: far above the price
  await see(page, '#status', 'You lead. Your limit is ₹20,00,000.');
  await see(page, '#feed', 'You lead at');
  assert.deepEqual(problems, []);
});
