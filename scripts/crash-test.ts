// Kill the servers again and again in the middle of a bidding storm. Optionally kill the database too.
//   TEST_DATABASE_URL=postgres://.../haraji_test npm run crash-test
// To also kill the database, say how to stop it hard and how to start it again, for example with Docker:
//   CRASH_DB_STOP="docker compose kill -s KILL db" CRASH_DB_START="docker compose start db"
// Afterwards nothing may be lost, doubled or out of order.
import { execSync } from 'node:child_process';
import { auditAll } from '../src/audit.ts';
import { RULES } from '../src/engine/auction.ts';
import { createLot } from '../src/store.ts';
import { gaps, person, scratchDb, sendBid, sleep, startServer, watcher, type Instance } from './lib.ts';

const PEOPLE = 60;
const BIDS_EACH = 40;
const KILLS = 8;
const LOTS = 3;
const LASTS_MS = Number(process.env.LASTS_MS ?? 22_000);

const { db, url } = await scratchDb();
const ports = [3421, 3422];
const servers: Instance[] = await Promise.all(ports.map((p) => startServer(url, p)));
const bases = ports.map((p) => `http://127.0.0.1:${p}`);
const log = (text: string) => console.log(`${new Date().toISOString().slice(14, 23)}  ${text}`);
let failed = false;
const check = (ok: boolean, text: string) => {
  log(`${ok ? 'ok  ' : 'FAIL'}  ${text}`);
  if (!ok) failed = true;
};

const diedAlone: number[] = [];
const hardStop = process.env.CRASH_DB_STOP;
const hardStart = process.env.CRASH_DB_START;

try {
  if (hardStop && hardStart) {
    // First, quietly: one server lives through a database outage. It must not die, must say
    // "busy" meanwhile, and afterwards must hear the database's notifications again.
    const lot = (await createLot(db, { title: 'Outage lot', startPrice: 1000, increment: 10, lastsMs: 3_600_000 })).id;
    const [a, b] = [await person(bases[0]!), await person(bases[1]!)];
    const w = watcher([bases[1]!], lot);
    await sendBid(bases[0]!, a.cookie, lot, 1500, 'before-the-outage');
    execSync(hardStop, { stdio: 'ignore' });
    await sleep(300);
    const during = await sendBid(bases[0]!, a.cookie, lot, 2000, 'during-the-outage').catch(() => null);
    const health = await fetch(`${bases[0]}/health`).then((r) => r.status, () => 0);
    await sleep(900);
    execSync(hardStart, { stdio: 'ignore' });
    check(during?.status === 503 && health === 503, `with the database dead, a bid is told "busy, try again" (${during?.status}) and health says no (${health})`);
    let back: Awaited<ReturnType<typeof sendBid>> | null = null;
    for (let i = 0; i < 100 && back?.status !== 200; i++) {
      await sleep(100);
      back = await sendBid(bases[0]!, a.cookie, lot, 2000, 'during-the-outage').catch(() => null);
    }
    check(back?.status === 200 && back.answer!.accepted, 'the same bid, sent again after the database is back, is accepted');
    await sleep(2500); // give the listener time to notice and reconnect
    const speeds: number[] = [];
    for (let i = 0; i < 5; i++) {
      const before = w.events.length;
      const t = Date.now();
      await sendBid(bases[i % 2]!, (i % 2 ? a : b).cookie, lot, 3000 + i * 500, `after-the-outage-${i}`);
      while (w.events.length === before && Date.now() - t < 3000) await sleep(5);
      speeds.push(Date.now() - t);
      await sleep(300);
    }
    w.stop();
    check(Math.max(...speeds) < 1000, `news crosses from one server to the other quickly again (slowest of 5: ${Math.max(...speeds)} ms), so the listener reconnected`);
    check(!servers.some((s) => s.diedAlone()), 'no server process died because the database did');
    await db.query('truncate events, bids, lots restart identity cascade');
  }

  const crowd = await Promise.all(Array.from({ length: PEOPLE }, (_, i) => person(bases[i % 2]!)));
  const lots = await Promise.all(Array.from({ length: LOTS }, (_, i) => createLot(db, { title: `Crash test lot ${i + 1}`, startPrice: 1000, increment: 10, lastsMs: LASTS_MS }).then((l) => l.id)));
  const watchers = lots.flatMap((lot) => [watcher(bases, lot), watcher(bases, lot), watcher([...bases].reverse(), lot)]);

  // Each key is sent until some server answers it. Every answer ever received is kept.
  const answers = new Map<string, Set<string>>();
  const tries = { sent: 0, noAnswer: 0, busy: 0, other: new Map<number, number>() };
  let storm = true;
  const bidding = Promise.all(crowd.map(async (who, p) => {
    for (let i = 0; i < BIDS_EACH; i++) {
      const lot = lots[(p + i) % LOTS]!;
      const key = `crash-${p}-${i}-key`;
      const max = 1000 + 10 * (i * 15 + Math.floor(Math.random() * 40)); // people go higher as the sale goes on
      for (let attempt = 0; ; attempt++) {
        tries.sent++;
        const r = await sendBid(bases[(p + attempt) % 2]!, who.cookie, lot, max, key).catch(() => null);
        if (r?.status === 200) {
          answers.set(key, (answers.get(key) ?? new Set()).add(r.text));
          // Sometimes pretend the answer got lost on the way back, and ask again.
          if (Math.random() < 0.15 && attempt < 3) continue;
          break;
        }
        if (!r) tries.noAnswer++;
        else if (r.status === 503) tries.busy++;
        else tries.other.set(r.status, (tries.other.get(r.status) ?? 0) + 1);
        await sleep(40 + Math.random() * 120);
      }
      await sleep(Math.random() * 500);
    }
  })).then(() => (storm = false));

  // The chaos: kill -9, which gives a process no chance to finish anything.
  let kills = 0;
  for (let round = 0; round < KILLS && storm; round++) {
    await sleep(450 + Math.random() * 500);
    const i = round % 2;
    if (servers[i]!.diedAlone()) diedAlone.push(i + 1);
    servers[i]!.kill();
    await servers[i]!.exited;
    kills++;
    log(`killed server ${i + 1} (kill -9) with ${answers.size} bids answered so far`);
    if (round === 3 && hardStop && hardStart) {
      execSync(hardStop, { stdio: 'ignore' });
      log('killed the database, hard');
      await sleep(1200);
      execSync(hardStart, { stdio: 'ignore' });
      log('started the database again');
    }
    await sleep(250);
    servers[i] = await startServer(url, ports[i]!);
  }
  await bidding;
  log(`storm over: ${tries.sent} requests for ${answers.size} bids. ${tries.noAnswer} got no answer (server dead), ${tries.busy} were told "busy, try again".`);

  // Let the lots run out. Whichever server is alive must close them, and tell the watchers.
  const end = Date.now() + LASTS_MS + RULES.extendMs + 20_000;
  while (Date.now() < end && !watchers.every((w) => w.done)) await sleep(250);
  for (const w of watchers) w.stop();

  check(kills >= 4, `${kills} server kills happened while people were bidding`);
  check(diedAlone.length === 0 && !servers.some((s) => s.diedAlone()), 'no server died by itself: every death was ours');
  check(answers.size === PEOPLE * BIDS_EACH, `every one of the ${PEOPLE * BIDS_EACH} bids got an answer in the end`);
  check([...tries.other.keys()].length === 0, `no answer other than 200, "busy" or silence (saw: ${JSON.stringify([...tries.other])})`);
  const changed = [...answers.values()].filter((set) => set.size > 1).length;
  check(changed === 0, `a bid asked about several times always got the same answer (${[...answers.values()].filter((s) => s.size === 1).length} bids)`);
  const stored = await db.query<{ key: string; n: number }>('select key, count(*)::int as n from bids group by key');
  check(stored.length === answers.size && stored.every((r) => r.n === 1), `the database holds each bid exactly once (${stored.length} rows)`);
  const state = await db.query<{ id: number; seq: number; status: string }>('select id, seq, status from lots order by id');
  check(state.every((l) => l.status !== 'open'), `all ${LOTS} lots closed although servers kept dying (${state.map((l) => l.status).join(', ')})`);
  const closings = await db.query<{ n: number }>(`select count(*)::int as n from events where data ->> 'kind' in ('sold', 'unsold')`);
  check(closings[0]!.n === LOTS, 'each lot closed exactly once');
  const broken = watchers.map((w, i) => gaps(w.events, state[Math.floor(i / 3)]!.seq)).filter(Boolean);
  check(broken.length === 0, `all ${watchers.length} watchers hold the complete story in order, through ${watchers.reduce((n, w) => n + w.reconnects, 0)} reconnects${broken.length ? `: ${broken[0]}` : ''}`);
  const audit = await auditAll(db);
  check(audit.problems.length === 0, `audit: ${audit.lots} lots rebuilt from ${audit.bids} bids match the ${audit.events} stored events${audit.problems.length ? `: ${audit.problems[0]}` : ''}`);
  console.log(failed ? 'FAILED' : 'Nothing lost, nothing doubled, nothing out of order.');
  process.exitCode = failed ? 1 : 0;
} finally {
  for (const s of servers) s.kill();
  await db.close().catch(() => {});
}
