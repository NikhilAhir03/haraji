// How much bidding can it take, and is the result still right?
//   TEST_DATABASE_URL=postgres://.../haraji_test npm run load-test
// Starts two real server processes on one database, sends a crowd at them, then checks everything.
import { auditAll } from '../src/audit.ts';
import { createLot } from '../src/store.ts';
import { gaps, percentile, person, scratchDb, sendBid, sleep, startServer, watcher } from './lib.ts';

const PEOPLE = Number(process.env.PEOPLE ?? 200);
const WATCHERS = Number(process.env.WATCHERS ?? 300);
const BIDS = Number(process.env.BIDS ?? 4000);
const AT_ONCE = Number(process.env.AT_ONCE ?? 64);

const { db, url } = await scratchDb();
const servers = [await startServer(url, 3411), await startServer(url, 3412)];
const bases = servers.map((s) => s.base);
const rows: Record<string, string | number>[] = [];

try {
  const crowd = await Promise.all(Array.from({ length: PEOPLE }, (_, i) => person(bases[i % 2]!)));

  async function storm(name: string, lots: number) {
    const ids = await Promise.all(Array.from({ length: lots }, (_, i) => createLot(db, { title: `Load test lot ${i + 1}`, startPrice: 1000, increment: 10, lastsMs: 3_600_000 }).then((l) => l.id)));
    const watchers = Array.from({ length: WATCHERS }, (_, i) => watcher([bases[i % 2]!], ids[i % lots]!));
    await sleep(600);
    const price = new Map(ids.map((id) => [id, 1000]));
    const times: number[] = [];
    const seen = { accepted: 0, refused: 0, failed: 0, repeats: 0, repeatsDiffer: 0 };
    let next = 0;
    const started = performance.now();
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let i = next++; i < BIDS; i = next++) {
        const who = crowd[Math.floor(Math.random() * PEOPLE)]!;
        const lot = ids[i % lots]!;
        // People bid a little above the price they last saw. Some are too slow and get refused.
        const max = price.get(lot)! + 10 * Math.floor(Math.random() * 12);
        const key = `load-${name}-${i}`.replaceAll(' ', '-');
        const base = bases[i % 2]!;
        const t = performance.now();
        // Every tenth bid is sent twice at the same moment, as a double tap or a retry would.
        const twice = i % 10 === 0;
        const [r, again] = await Promise.all([sendBid(base, who.cookie, lot, max, key), twice ? sendBid(bases[(i + 1) % 2]!, who.cookie, lot, max, key) : undefined]);
        times.push(performance.now() - t);
        if (!r.answer) seen.failed++;
        else {
          seen[r.answer.accepted ? 'accepted' : 'refused']++;
          if (r.answer.price !== null && r.answer.price > price.get(lot)!) price.set(lot, r.answer.price);
        }
        if (again) {
          seen.repeats++;
          if (again.text !== r.text) seen.repeatsDiffer++;
        }
      }
    }));
    const seconds = (performance.now() - started) / 1000;

    // Wait until every watcher has everything, and measure how long the last one needed.
    const seqs = new Map((await db.query<{ id: number; seq: number }>('select id, seq from lots where id = any($1)', [ids])).map((r) => [r.id, r.seq]));
    const settle = performance.now();
    const complete = () => watchers.every((w, i) => w.events.length >= seqs.get(ids[i % lots]!)!);
    while (!complete() && performance.now() - settle < 15_000) await sleep(20);
    const lag = performance.now() - settle;
    const broken = watchers.map((w, i) => gaps(w.events, seqs.get(ids[i % lots]!)!)).filter(Boolean);
    for (const w of watchers) w.stop();
    const stored = (await db.query<{ n: number }>('select count(*)::int as n from bids where lot_id = any($1)', [ids]))[0]!.n;
    times.sort((a, b) => a - b);
    rows.push({
      test: name,
      bids: BIDS,
      'per second': Math.round(BIDS / seconds),
      'half under (ms)': Math.round(percentile(times, 50)),
      '99% under (ms)': Math.round(percentile(times, 99)),
      accepted: seen.accepted,
      refused: seen.refused,
      failed: seen.failed,
      'price changes': [...seqs.values()].reduce((a, b) => a + b, 0),
      'sent twice': seen.repeats,
      'counted twice': stored - BIDS,
      'second answer differs': seen.repeatsDiffer,
      watchers: WATCHERS,
      'watchers with a gap': broken.length,
      'last watcher caught up after (ms)': Math.round(lag),
    });
    if (broken.length) console.error('first broken watcher:', broken[0]);
  }

  await storm('everyone on one lot', 1);
  await storm('spread over 20 lots', 20);

  // Reading the list: the cheap, common request.
  const end = performance.now() + 5000;
  let reads = 0;
  await Promise.all(Array.from({ length: 50 }, async () => {
    while (performance.now() < end) {
      const res = await fetch(`${bases[reads % 2]}/api/lots`);
      await res.arrayBuffer();
      if (res.ok) reads++;
    }
  }));

  const audit = await auditAll(db);
  console.table(rows);
  console.log(`List of lots: ${Math.round(reads / 5)} reads per second.`);
  console.log(`Audit: ${audit.lots} lots rebuilt from ${audit.bids} bids and compared with ${audit.events} stored events. Problems: ${audit.problems.length}.`);
  for (const p of audit.problems.slice(0, 5)) console.error(p);
  const bad = rows.some((r) => r.failed !== 0 || r['counted twice'] !== 0 || r['second answer differs'] !== 0 || r['watchers with a gap'] !== 0) || audit.problems.length > 0;
  console.log(bad ? 'FAILED' : 'All correct.');
  process.exitCode = bad ? 1 : 0;
} finally {
  for (const s of servers) s.kill();
  await db.close();
}
