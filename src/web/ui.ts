// The page. It keeps a small state, listens to the backend and redraws what changed.
import type { LotView, PublicEvent, Who } from '../wire.ts';
import type { Backend, Me } from './backend.ts';
import { applyEvent, describe, needsConfirm, newKey, parseAmount, priceWidth, rupees, timeLeft } from './view.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export function start(api: Backend) {
  let me: Me | null = null;
  let ahead = 0; // the auction's clock minus this device's clock
  let demo = false;
  let extendMs = 30_000; // a bid with less than this left adds time
  let lots: LotView[] = [];
  let lot: LotView | null = null; // the lot on the block
  let missing = false;
  let yourLimit: number | null = null;
  let draft = 0;
  let typed = false; // true once the person changed the amount themselves
  let sending = false;
  let confirming: number | null = null;
  let note = '';
  let linkUp = true;
  let lostAt = 0;
  let opening = 0;
  let stopWatching = () => {};
  let lastLeader: Who | null = null;
  let wasLate = false;
  let feed: { seq: number; at: number; text: string; mine: boolean }[] = [];

  const clock = () => Date.now() + ahead;
  const iLead = () => lot !== null && me !== null && lot.status === 'open' && lot.leader?.paddle === me.paddle;

  // ---- drawing ----

  function drawMe() {
    $('mine').hidden = !me;
    if (me) $('mine-no').textContent = String(me.paddle);
  }

  function drawBanner() {
    const offline = !linkUp && lot?.status === 'open' && Date.now() - lostAt > 1500;
    const b = $('banner');
    b.hidden = !(offline || demo);
    b.className = offline ? 'banner bad' : 'banner';
    b.textContent = offline
      ? 'Connection lost. Trying again. The price below may be old.'
      : api.sample
        ? 'Sample room. The other bidders are bots, and nothing is really for sale.'
        : 'Demonstration. The bidders marked “bot” are programs, and nothing is really for sale.';
  }

  function drawBlock(changed: { leader?: boolean; price?: boolean } = {}) {
    $('empty').hidden = lot !== null;
    $('block').hidden = $('desk').hidden = $('feed-box').hidden = lot === null;
    if (!lot) {
      $('empty-title').textContent = missing ? 'This lot does not exist' : 'No lot is open right now';
      $('empty-text').textContent = missing ? 'It may have been removed. Pick another lot from the list.' : 'New lots appear here when a sale starts.';
      document.title = 'Haraji';
      return;
    }
    $('lotno').textContent = `Lot ${lot.id}`;
    $('title').textContent = lot.title;
    $('detail').textContent = lot.detail;
    const shown = lot.price ?? lot.startPrice;
    const price = $('price');
    price.textContent = rupees(shown);
    price.style.setProperty('--w', priceWidth(price.textContent).toFixed(3));
    $('price-label').textContent = lot.status === 'sold' ? 'Sold for' : lot.price === null ? 'Starts at' : 'Price now';
    if (changed.price) replay(price, 'tick');

    // The paddle shows who leads. Before the first bid it is an empty outline, lowered.
    const paddle = $('paddle');
    const mine = lot.leader !== null && lot.leader.paddle === me?.paddle;
    const no = lot.leader ? String(lot.leader.paddle) : '';
    $('paddle-no').textContent = no;
    paddle.style.setProperty('--digits', String(Math.max(2, no.length)));
    paddle.classList.toggle('none', lot.leader === null);
    paddle.classList.toggle('you', mine);
    $('paddle-tag').hidden = !(mine || lot.leader?.bot);
    $('paddle-tag').textContent = mine ? 'you' : 'bot';
    if (changed.leader && lot.leader) replay(paddle, 'up');
    const who = !lot.leader ? '' : lot.leader.paddle === me?.paddle ? 'You' : `Paddle ${lot.leader.paddle}${lot.leader.bot ? ' (bot)' : ''}`;
    $('leader').textContent =
      lot.status === 'sold' ? `${who} won this lot.`
      : lot.status === 'unsold' ? 'Closed. Nobody bid.'
      : lot.leader ? `${who} ${who === 'You' ? 'lead' : 'leads'}.`
      : 'No bids yet.';
    document.title = `${rupees(shown)}, ${lot.title} | Haraji`;
  }

  /** Starts a short animation again, even if it is already running. */
  function replay(el: HTMLElement, name: string) {
    el.classList.remove(name);
    void el.offsetWidth;
    el.classList.add(name);
  }

  function drawDesk() {
    if (!lot) return;
    const open = lot.status === 'open';
    const status = $('status');
    const lead = iLead();
    const won = lot.status === 'sold' && me !== null && lot.leader?.paddle === me.paddle;
    status.className = lead || won ? 'status good' : 'status';
    status.textContent = won ? `You won this lot for ${rupees(lot.price!)}.`
      : lot.status === 'sold' ? 'This lot is sold.'
      : lot.status === 'unsold' ? 'This lot closed without a bid.'
      : lead ? (yourLimit === null ? 'You lead.' : `You lead. Your limit is ${rupees(yourLimit)}.`)
      : '';
    status.hidden = status.textContent === '';
    $('note').textContent = note;
    $('note').hidden = note === '';

    $('join-box').hidden = !(open && !me);
    $('bid-form').hidden = !(open && me);
    $('next').hidden = open || !lots.some((l) => l.status === 'open' && l.id !== lot!.id);
    if (!open || !me) return;

    const floor = lead ? (yourLimit ?? lot.price ?? lot.startPrice) + 1 : lot.minimum;
    const input = $<HTMLInputElement>('limit');
    // Until the person changes the amount, it follows the auction. After that it is theirs.
    if (!typed) {
      draft = lead ? Math.max(floor, (yourLimit ?? lot.minimum) + lot.increment) : floor;
      if (input.value !== String(draft)) input.value = String(draft);
    }
    $('limit-label').textContent = lead ? 'Raise your limit to' : 'Your highest price';
    const step = rupees(lot.increment);
    $('less').setAttribute('aria-label', `Lower by ${step}`);
    $('more').setAttribute('aria-label', `Raise by ${step}`);
    $<HTMLButtonElement>('less').disabled = draft - lot.increment < floor;
    const send = $<HTMLButtonElement>('send');
    send.disabled = sending;
    send.textContent = sending ? 'Sending' : confirming === draft ? `Tap again to confirm ${rupees(draft)}` : lead ? `Raise my limit to ${rupees(draft)}` : `Bid up to ${rupees(draft)}`;
    const left = lot.endsAt - clock();
    $('help').textContent = lead
      ? 'Raising your limit does not change the price. Nobody else can see it.'
      : `${left > 0 && left <= extendMs ? `A bid now adds time, so that others can answer. ` : ''}The lowest bid is ${rupees(lot.minimum)}. We bid only as much as needed, up to your highest price. Nobody else sees it.`;
  }

  function drawFeed() {
    const list = $('feed');
    list.replaceChildren(...feed.slice(-40).reverse().map((f) => {
      const li = document.createElement('li');
      if (f.mine) li.className = 'mine';
      const t = document.createElement('time');
      t.textContent = new Date(f.at).toLocaleTimeString('en-IN', { hour12: false });
      const p = document.createElement('span');
      p.textContent = f.text;
      li.append(t, p);
      return li;
    }));
    $('feed-empty').hidden = feed.length > 0;
  }

  const rows = new Map<number, { li: HTMLLIElement; title: HTMLElement; sub: HTMLElement; price: HTMLElement; time: HTMLElement }>();
  function drawList() {
    const list = $('lots');
    const ids = new Set(lots.map((l) => l.id));
    for (const [id, r] of rows) if (!ids.has(id)) { r.li.remove(); rows.delete(id); }
    lots.forEach((l, i) => {
      let r = rows.get(l.id);
      if (!r) {
        const li = document.createElement('li');
        const a = document.createElement('a');
        a.href = `#lot-${l.id}`;
        const [title, sub, price, time] = ['b', 'span', 'strong', 'span'].map((tag) => document.createElement(tag)) as [HTMLElement, HTMLElement, HTMLElement, HTMLElement];
        sub.className = 'sub';
        time.className = 'left';
        a.append(title, ' ', sub, ' ', price, ' ', time); // the spaces are for screen readers, which read the link as one sentence
        li.append(a);
        rows.set(l.id, (r = { li, title, sub, price, time }));
      }
      if (list.children[i] !== r.li) list.insertBefore(r.li, list.children[i] ?? null);
      const cur = l.id === lot?.id ? lot : l; // the block knows more than the list
      r.title.textContent = cur.title;
      const mine = cur.leader !== null && cur.leader.paddle === me?.paddle;
      const who = cur.leader ? `addle ${cur.leader.paddle}${cur.leader.bot ? ' (bot)' : ''}` : '';
      r.sub.textContent = cur.status === 'sold' ? (mine ? 'Sold to you' : `Sold to p${who}`) : cur.status === 'unsold' ? 'Closed without a bid' : mine ? 'You lead' : cur.leader ? `P${who} leads` : 'No bids yet';
      r.price.textContent = rupees(cur.price ?? cur.startPrice);
      r.li.className = cur.status === 'open' ? '' : 'over';
      r.li.firstElementChild!.toggleAttribute('aria-current', l.id === lot?.id);
    });
    $('others').hidden = lots.length === 0;
    tick();
  }

  function tick() {
    const t = clock();
    for (const l of lots) {
      const r = rows.get(l.id);
      const cur = l.id === lot?.id ? lot : l;
      if (r) r.time.textContent = cur.status !== 'open' ? '' : cur.endsAt - t <= 0 ? 'closing' : timeLeft(cur.endsAt - t);
    }
    if (!lot) return;
    const left = lot.endsAt - t;
    const open = lot.status === 'open';
    const late = open && left <= extendMs;
    document.body.classList.toggle('late', late && left > 0);
    const time = $('time');
    const text = !open ? '' : left <= 0 ? '' : timeLeft(left);
    if (time.dataset.t !== text) {
      time.dataset.t = text;
      // Every digit sits in its own cell, so the clock does not wobble as the numbers change.
      time.replaceChildren(...[...text].map((ch) => {
        const s = document.createElement('span');
        s.textContent = ch;
        if (/\d/.test(ch)) s.className = 'd';
        return s;
      }));
    }
    $('time-word').textContent = !open ? 'Closed' : left <= 0 ? 'Closing' : 'left';
    if (late !== wasLate) {
      wasLate = late;
      drawDesk();
    }
    drawBanner();
  }

  // ---- what happens ----

  function onEvents(events: PublicEvent[], forLot: number) {
    if (!lot || lot.id !== forLot) return;
    let leaderChanged = false;
    let priceChanged = false;
    for (const e of events) {
      if (!feed.some((f) => f.seq === e.seq)) {
        feed.push({ seq: e.seq, at: e.at, ...describe(e, me?.paddle ?? null, lastLeader) });
        feed.sort((x, y) => x.seq - y.seq);
      }
      lastLeader = e.leader;
      if (e.seq <= lot.seq) continue;
      const lostLead = iLead() && e.leader?.paddle !== me!.paddle;
      leaderChanged ||= e.leader?.paddle !== lot.leader?.paddle;
      priceChanged ||= e.price !== lot.price;
      lot = applyEvent(lot, e);
      if (lostLead) {
        yourLimit = null;
        typed = false;
        note = `You are outbid. Bid at least ${rupees(lot.minimum)} to lead again.`;
      }
      if (lot.status !== 'open') {
        note = '';
        stopWatching();
        void refreshList();
      }
    }
    confirming = null;
    drawBlock({ leader: leaderChanged, price: priceChanged });
    drawDesk();
    drawFeed();
    drawList();
  }

  async function refreshList() {
    try {
      const room = await api.lots();
      ahead = room.ahead;
      demo = room.demo;
      extendMs = room.extendMs;
      lots = room.lots;
      drawList();
      if (!lot && !missing && !opening) route();
      else drawDesk();
    } catch {
      // The list can wait: the next round tries again.
    }
  }

  async function open(id: number) {
    const mine = ++opening;
    stopWatching();
    const got = await api.lot(id).catch(() => undefined);
    if (mine !== opening) return; // the person already went somewhere else
    opening = 0;
    if (got === undefined) return void setTimeout(route, 2000); // no network: try again
    lot = got?.lot ?? null;
    missing = got === null;
    yourLimit = got?.yourLimit ?? null;
    if (got) ahead = got.ahead;
    feed = [];
    lastLeader = null;
    typed = false;
    confirming = null;
    note = '';
    linkUp = true;
    drawBlock();
    drawDesk();
    drawFeed();
    drawList();
    if (!lot) return;
    const watched = lot.id;
    // Ask for the last few events too, so the list of what happened is not empty.
    stopWatching = api.watch(watched, Math.max(0, lot.seq - 30), (e) => onEvents(e, watched), (up) => {
      if (!up && linkUp) lostAt = Date.now();
      linkUp = up;
      drawBanner();
    });
  }

  function route() {
    const asked = /^#lot-(\d{1,15})$/.exec(location.hash);
    const id = asked ? Number(asked[1]) : lots.find((l) => l.status === 'open')?.id ?? lots[0]?.id;
    if (id === undefined) {
      lot = null;
      missing = false;
      drawBlock();
    } else if (id !== lot?.id) void open(id);
  }

  async function sendBid() {
    if (!lot || !me || sending || lot.status !== 'open') return;
    const max = parseAmount($<HTMLInputElement>('limit').value);
    if (max === null) {
      note = 'Enter the amount in whole rupees, like 25000.';
      return drawDesk();
    }
    draft = max;
    typed = true;
    // The server decides, but there is no point sending what we already know it will refuse.
    if (!iLead() && max < lot.minimum) {
      typed = false;
      note = `Too low now. The lowest bid is ${rupees(lot.minimum)}.`;
      return drawDesk();
    }
    if (iLead() && yourLimit !== null && max <= yourLimit) {
      typed = false;
      note = `Your limit is already ${rupees(yourLimit)}. Enter more to raise it.`;
      return drawDesk();
    }
    if (needsConfirm(max, lot) && confirming !== max) {
      confirming = max;
      note = `${rupees(max)} is far above the price. Tap again if you mean it.`;
      return drawDesk();
    }
    confirming = null;
    sending = true;
    note = '';
    drawDesk();
    const asked = lot.id;
    const result = await api.bid(asked, max, newKey());
    sending = false;
    if (lot?.id !== asked) return drawDesk();
    if (!result.ok) {
      note = result.why === 'paddle' ? 'Your paddle is no longer valid. Get a new one.'
        : result.why === 'gone' ? 'This lot no longer exists.'
        : result.why === 'wait' ? `Too many bids at once. Wait ${result.seconds ?? 5} seconds.`
        : result.why === 'offline' ? 'We could not reach the server, so we do not know if your bid arrived. Check the price, then try again.'
        : 'That bid could not be read. Try again.';
      if (result.why === 'paddle') me = null;
      drawMe();
      return drawDesk();
    }
    const a = result.answer;
    typed = false;
    if (a.accepted) {
      yourLimit = a.yourLimit;
      note = a.leading ? '' : `Somebody else has a higher limit. The price is now ${rupees(a.price!)}. Bid more to lead.`;
    } else if (a.refusal === 'too_low') note = `Too low: somebody bid just before you. The lowest bid is now ${rupees(a.minimum!)}.`;
    else if (a.refusal === 'not_higher') note = `Your limit is already ${rupees(a.minimum! - 1)}. Enter more to raise it.`;
    else note = 'Too late. This lot has closed.';
    drawDesk();
    // Without a live connection the news of this bid will not arrive by itself.
    if (!linkUp) void api.lot(asked).then((got) => {
      if (got && lot?.id === asked && got.lot.seq > lot.seq) {
        lot = got.lot;
        drawBlock();
        drawDesk();
      }
    }).catch(() => {});
  }

  function nudge(by: number) {
    if (!lot) return;
    const from = parseAmount($<HTMLInputElement>('limit').value) ?? draft;
    draft = Math.max(1, from + by * lot.increment);
    typed = true;
    confirming = null;
    $<HTMLInputElement>('limit').value = String(draft);
    drawDesk();
  }

  $('bid-form').addEventListener('submit', (e) => {
    e.preventDefault();
    void sendBid();
  });
  $('less').addEventListener('click', () => nudge(-1));
  $('more').addEventListener('click', () => nudge(1));
  $<HTMLInputElement>('limit').addEventListener('input', (e) => {
    const n = parseAmount((e.target as HTMLInputElement).value);
    typed = true;
    confirming = null;
    if (n !== null) draft = n;
    drawDesk();
  });
  $('join').addEventListener('click', async () => {
    const button = $<HTMLButtonElement>('join');
    button.disabled = true;
    try {
      me = await api.join();
      note = '';
    } catch {
      note = 'We could not give you a paddle just now. Try again in a minute.';
    }
    button.disabled = false;
    drawMe();
    drawBlock();
    drawDesk();
    if (me) $('limit').focus();
  });
  $('next').addEventListener('click', () => {
    const next = lots.find((l) => l.status === 'open' && l.id !== lot?.id);
    if (next) location.hash = `#lot-${next.id}`;
  });
  window.addEventListener('hashchange', () => {
    route();
    window.scrollTo({ top: 0 });
  });

  void (async () => {
    me = await api.me().catch(() => null);
    drawMe();
    await refreshList();
    setInterval(tick, 200);
    setInterval(() => { if (!document.hidden) void refreshList(); }, 3000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) void refreshList(); });
  })();
}
