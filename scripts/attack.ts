// Attacks a running Haraji from outside, the way a stranger could. Only use it on your own server:
// it takes paddles and places bids.
//   BASE_URL=http://localhost:3000 npm run attack      (the server needs an open lot: run it with DEMO=1)
import net from 'node:net';

const BASE = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const where = new URL(BASE);
const json = { 'content-type': 'application/json' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let held = 0;
let broke = 0;
function verdict(ok: boolean, attack: string, saw: string) {
  console.log(`${ok ? 'held  ' : 'BROKE '} ${attack}\n        ${saw}`);
  ok ? held++ : broke++;
}

async function join() {
  const res = await fetch(`${BASE}/api/join`, { method: 'POST', headers: json, body: '{}' });
  if (res.status === 429) throw new Error(`The paddle limit from an earlier run is still active. Wait ${res.headers.get('retry-after')} seconds.`);
  return { cookie: res.headers.get('set-cookie')!.split(';')[0]!, paddle: (await res.json()).me.paddle as number };
}
const bid = (cookie: string, lot: number, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${BASE}/api/lots/${lot}/bids`, { method: 'POST', headers: { ...json, cookie, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
function raw(request: string, ms = 20_000): Promise<{ got: string; seconds: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    let got = '';
    const s = net.connect(Number(where.port || 80), where.hostname, () => s.write(request));
    const done = () => resolve({ got, seconds: (Date.now() - started) / 1000 });
    s.on('data', (d) => (got += d)).on('close', done).on('error', done);
    s.setTimeout(ms, () => s.destroy());
  });
}

const room = await (await fetch(`${BASE}/api/lots`)).json();
const lot = (room.lots as { id: number; status: string; minimum: number; increment: number; endsAt: number }[]).filter((l) => l.status === 'open').sort((a, b) => b.endsAt - a.endsAt)[0];
if (!lot) throw new Error('No open lot. Start the server with DEMO=1, or create one with: npm run lot');
const [asha, bina] = [await join(), await join()];

// 1. Somebody else's paddle.
{
  const forged = ['paddle=00000000-0000-4000-8000-000000000000.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', `${asha.cookie.slice(0, -3)}abc`, asha.cookie.split('.')[0]!];
  const statuses = await Promise.all(forged.map((c) => bid(c, lot.id, { max: lot.minimum, key: 'forged-paddle-1' }).then((r) => r.status)));
  verdict(statuses.every((s) => s === 401), 'Bid with a made-up or altered paddle cookie', `answers: ${statuses.join(', ')}`);
}
// 2. Another website uses a visitor's cookie.
{
  const statuses = [
    (await bid(asha.cookie, lot.id, { max: lot.minimum, key: 'cross-site-bid-1' }, { origin: 'https://evil.example' })).status,
    (await bid(asha.cookie, lot.id, { max: lot.minimum, key: 'cross-site-bid-2' }, { 'sec-fetch-site': 'cross-site' })).status,
    (await bid(asha.cookie, lot.id, `max=${lot.minimum}&key=cross-site-bid-3`, { 'content-type': 'application/x-www-form-urlencoded' })).status,
  ];
  verdict(statuses.join() === '403,403,415', 'Make a visitor bid from another website (script, marked request, plain form)', `answers: ${statuses.join(', ')}`);
}
// 3. Bids that are not amounts.
{
  const bad = [{ max: -1, key: 'negative-amount' }, { max: 1.5, key: 'half-a-rupee-1' }, { max: 1e12, key: 'absurdly-large' }, { max: '9999', key: 'text-as-amount' }, { max: null, key: 'nothing-at-all' }, { max: lot.minimum, key: "x' or '1'='1" }, { max: lot.minimum }];
  const statuses = await Promise.all(bad.map((b) => bid(bina.cookie, lot.id, b).then((r) => r.status)));
  verdict(statuses.every((s) => s === 400), 'Bid a negative, fractional, enormous or non-number amount, or a key with SQL in it', `answers: ${statuses.join(', ')}`);
}
// 4. Lots that do not exist, and ids that are code.
{
  const ids = ['999999999', '0', '-1', '1%20or%201=1', '1;drop%20table%20lots', '../../etc/passwd', '%00'];
  const statuses = await Promise.all(ids.map((id) => fetch(`${BASE}/api/lots/${id}`).then((r) => r.status)));
  verdict(statuses.every((s) => s === 404 || s === 400), 'Ask for lots with strange ids (SQL, paths, zero bytes)', `answers: ${statuses.join(', ')}`);
}
// 5. Find out the leader's secret limit.  6. Use somebody else's key.  7. Send the same bid twice.
{
  const secret = lot.minimum + lot.increment * 37 + 3; // an odd number that appears nowhere by chance
  const first = await bid(asha.cookie, lot.id, { max: secret, key: 'shared-key-00001' });
  const firstText = await first.text();
  const copy = await (await bid(bina.cookie, lot.id, { max: lot.minimum + lot.increment, key: 'shared-key-00001' })).text();
  const again = await (await bid(asha.cookie, lot.id, { max: secret, key: 'shared-key-00001' })).text();
  await sleep(300);
  const stop = new AbortController();
  const stream = await fetch(`${BASE}/api/lots/${lot.id}/events?after=0`, { signal: stop.signal });
  let live = '';
  const reading = (async () => { try { for await (const c of stream.body!) live += new TextDecoder().decode(c); } catch { /* stopped */ } })();
  await sleep(500);
  stop.abort();
  await reading;
  const seen = [copy, live, ...(await Promise.all(['/api/lots', `/api/lots/${lot.id}`, `/api/lots/${lot.id}/history`, '/api/me', '/'].map((p) => fetch(BASE + p, { headers: { cookie: bina.cookie } }).then((r) => r.text()))))].join('\n');
  const asLeader = JSON.parse(firstText).leading === true;
  verdict(!seen.includes(String(secret)), "Read the leader's secret limit from any answer, list or live stream", asLeader ? `limit ${secret} appears nowhere in ${(seen.length / 1024).toFixed(0)} KB that another bidder can read` : 'a bot had a higher limit, so this check proved little: run it again');
  verdict(!copy.includes(String(secret)) && JSON.parse(copy).yourLimit === null, "Send a bid with another bidder's key to get a copy of their answer", `got own answer: ${copy.slice(0, 90)}`);
  const story = (await (await fetch(`${BASE}/api/lots/${lot.id}/history`)).json()).events as { by: { paddle: number } | null }[];
  const mine = story.filter((e) => e.by?.paddle === asha.paddle).length;
  verdict(again === firstText && mine <= 1, 'Send the same bid twice (a retry, a double tap)', `the second answer is the first one, letter for letter, and the bid shows ${mine === 1 ? 'once' : `${mine} times`} in the story of the lot`);
}
// 8. Protective headers.
{
  const missing: string[] = [];
  for (const path of ['/', '/api/lots', '/api/nothing', `/api/lots/${lot.id}/history`]) {
    const h = (await fetch(BASE + path)).headers;
    for (const [name, want] of [['content-security-policy', "default-src 'none'"], ['x-content-type-options', 'nosniff'], ['x-frame-options', 'DENY'], ['referrer-policy', 'no-referrer']] as const) {
      if (!h.get(name)?.includes(want)) missing.push(`${path}: ${name}`);
    }
    if (h.get('x-powered-by')) missing.push(`${path}: says what it runs on`);
  }
  const page = await (await fetch(BASE + '/')).text();
  const inline = / on[a-z]+=|javascript:/i.test(page.replace(/<script>[\s\S]*?<\/script>/g, ''));
  verdict(missing.length === 0 && !inline, 'Look for missing browser protections (script policy, framing, sniffing)', missing.length ? `missing: ${missing.join('; ')}` : 'all present on the page, the API and error answers. No inline handlers.');
}
// 9. Errors that say too much.
{
  const texts = await Promise.all([
    fetch(`${BASE}/api/lots/abc`).then((r) => r.text()),
    bid(bina.cookie, lot.id, '{"max": ').then((r) => r.text()),
    fetch(`${BASE}/api/lots/${lot.id}/bids`, { method: 'PUT' }).then((r) => r.text()),
  ]);
  const leak = texts.find((t) => /node_modules|\.ts:|at [A-Za-z.]+ \(|postgres|select |FST_/i.test(t));
  verdict(!leak, 'Provoke errors and read them for file names, queries or library names', leak ? `leak: ${leak.slice(0, 120)}` : `answers: ${texts.map((t) => t.slice(0, 40)).join(' | ')}`);
}
// 10. Half a request, then silence.  11. A huge body.  12. A stream nobody reads.
{
  const slow = await raw(`POST /api/join HTTP/1.1\r\nHost: ${where.host}\r\nContent-Type: application/json\r\nContent-Length: 40\r\n\r\n{"a`);
  verdict(slow.seconds < 15, 'Hold a connection open with half a request', `closed by the server after ${slow.seconds.toFixed(1)} s`);
  const big = await bid(bina.cookie, lot.id, { max: lot.minimum, key: 'big-body-key-001', pad: 'x'.repeat(100_000) });
  verdict(big.status === 413, 'Send a bid with 100 KB of padding', `answer: ${big.status}`);
  const head = await fetch(`${BASE}/api/lots/${lot.id}/events`, { method: 'HEAD' });
  verdict(head.status === 404, 'Open a live stream with HEAD, so that nothing needs to be read', `answer: ${head.status}`);
}
// 13. Bid as fast as possible with one paddle.
{
  const statuses = await Promise.all(Array.from({ length: 60 }, (_, i) => bid(bina.cookie, lot.id, { max: 1, key: `flood-of-bids-${i}` }).then((r) => r.status)));
  const refused = statuses.filter((s) => s === 429).length;
  verdict(refused > 0, 'Send 60 bids at once from one paddle', `${statuses.filter((s) => s === 200).length} looked at, ${refused} turned away with "too many requests"`);
}
// 14. Take paddles without end.
{
  let got = 0;
  let status = 0;
  for (; got < 80 && status !== 429; got++) status = (await fetch(`${BASE}/api/join`, { method: 'POST', headers: json, body: '{}' })).status;
  verdict(status === 429, 'Take paddle after paddle from one address', status === 429 ? `refused at attempt ${got}` : `got ${got} with no end`);
}

console.log(`\n${held} of ${held + broke} attacks held.${broke ? ' Fix the ones marked BROKE.' : ''}`);
process.exitCode = broke ? 1 : 0;
