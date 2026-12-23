# Haraji (હરાજી)

**A live auction room. Many people can bid in the same second, and the result is still right.**

Haraji is Gujarati for auction. The sample lots are used farm machines: a tractor, a thresher, a pump. Every visitor gets a numbered paddle, like in a real auction room. You say the highest price you would pay. The site bids for you, only as much as needed, and everyone watching sees each change at once.

The hard part is not the page. It is what happens when 300 bids arrive together, when a phone goes through a tunnel, and when a server dies in the middle of a sale. This project is built around those three questions, and each one has a test.

![The page on a phone: paddle 15 leads the groundnut thresher at ₹68,000](docs/page.png)

## Try it

**In your browser, nothing to install:** https://nikhilahir03.github.io/haraji/ is the whole auction in one file (`docs/index.html`). The same rule code runs in the page, and four bots bid against you.

**On your computer**, with Node 22.18 or newer:

```sh
npm install
npm start
```

Open http://localhost:3000 in two browsers and bid against yourself. A phone on the same Wi-Fi works too: use the computer's network address in place of `localhost`, for example `http://192.168.1.20:3000`.

With nothing configured, the server keeps everything in memory and runs a demonstration: three sample lots, and bots that are marked as bots everywhere. That is one server, and nothing survives a restart.

**The real thing** keeps the auction in Postgres. Then nothing is lost when a server dies, and any number of servers can share one sale. With Docker:

```sh
cp .env.example .env      # type any long text after POSTGRES_PASSWORD= and after SESSION_SECRET=
docker compose up --build
```

Or with your own Postgres (only version 16 was tried, 13 and newer should work):

```sh
createdb haraji           # an empty database. Or in psql: create database haraji;
cp .env.example .env      # put your Postgres address into DATABASE_URL
npm start
```

## The rules of the sale

1. You name your highest price. Nobody else ever sees it.
2. The leader pays one step more than the second highest limit, and never more than their own.
3. If two limits are equal, the earlier bidder keeps the lot.
4. A bid in the last 30 seconds moves the end to 30 seconds after that bid. Nobody can win by bidding in the final second.
5. When the time is up, the lot closes once. The database's clock decides, not the phone's and not the server's.

All of this is one file of about 100 lines, with no database and no network in it: `src/engine/auction.ts`. The server runs it inside a transaction. The sample page runs the same file in the browser.

## What can go wrong, and what the code does

| What can go wrong | What the code does |
| --- | --- |
| Two bids arrive in the same millisecond | Each bid locks its lot's row first (`select ... for update`). Bids on one lot are judged strictly one after the other. Bids on different lots do not wait for each other |
| The answer gets lost, so the phone sends the bid again. Or a double tap | The browser gives every bid a key. A key that was seen before gets the first answer again, letter for letter, and nothing else happens |
| Whose clock decides if a bid was in time? | The database's, read after the lock is taken. So a bid that waited in the queue is judged at the moment it is served |
| A phone loses its connection for a while | Events of a lot are numbered 1, 2, 3 with no gaps. On reconnect the browser says the last number it saw, and gets exactly the rest |
| Two servers, and the bid went to the other one | Postgres tells every server (`LISTEN/NOTIFY`). A check every 2 seconds catches a lost notice |
| One phone is slow, or dead | Every watcher is served at its own pace and never gets more than its connection can take. One that takes nothing for 15 seconds is cut off |
| A network that does not let a stream through | The page asks every 2 seconds instead |
| The server dies in the middle of a bid | A bid is one transaction: all of it happened, or none of it. The retry with the same key finds out which |
| Nobody is there to close the lot | Every server checks 4 times a second. A late bid also closes the lot itself. Either way it closes once |
| Is what the database holds really what the bids produced? | `npm run audit` rebuilds every lot from its bids alone, through the same rules, and compares |

## The bug the audit found

The first version locked the lot and read the leader's paddle number in one query with a join. It passed every test.

Then the audit was written and run after 300 parallel bids. In some runs it reported an event that named no leader.

The cause: Postgres gives each statement a picture of the data from the moment the statement starts. A bid that waits for the lock gets the new lot row when the lock is free, but the joined row still comes from the old picture. In the old picture there was no leader yet.

The fix is two statements: lock first, then read everything else (`lockLot` in `src/store.ts`). The test "a bid that waited behind another bid sees the leader that bid produced" forces the situation every time. The audit now runs at the end of the storm tests, the load test and the crash test.

## Proof

All of this ran on one machine with 2 CPU cores, which held Postgres, two server processes and the crowd at the same time. On real servers the numbers will be different. The checks will not.

**Tests.** `npm test`: 58 tests. 36 of them need a real Postgres, because the row lock is the thing under test. One of those plays 300 bids through memory and through Postgres and checks that both tell the same story. One test plays 10,000 random auctions and checks the rules of a fair sale after every bid. Six tests drive a real Chrome: two people bidding against each other, a phone in a tunnel, a network that refuses streams, the last seconds of a lot, keyboard only on a small screen, and the sample page with no server.

**Load.** `npm run load-test`: 200 people, 300 watchers, 4,000 bids, 64 at once, through two server processes. Every tenth bid is sent twice.

| Test | Bids a second | Half answered within | 99% within | Counted twice | Watchers with a gap |
| --- | --- | --- | --- | --- | --- |
| Everyone on one lot | 360 | 194 ms | 421 ms | 0 of 400 | 0 of 300 |
| Spread over 20 lots | 703 | 88 ms | 179 ms | 0 of 400 | 0 of 300 |

Two other runs gave 406 and 421 bids a second on one lot, and 792 and 826 on 20 lots. The list of lots was read 6,632 times a second. Afterwards the audit rebuilt 21 lots from 8,000 bids and found no difference.

**Crashes.** `npm run crash-test`: 60 people send 2,400 bids to two servers. During the storm each server is killed four times with `kill -9`, and the database is killed once in the middle.

```
storm over: 4149 requests for 2400 bids. 996 got no answer (server dead), 351 were told "busy, try again".
ok    8 server kills happened while people were bidding
ok    every one of the 2400 bids got an answer in the end
ok    a bid asked about several times always got the same answer (2400 bids)
ok    the database holds each bid exactly once (2400 rows)
ok    each lot closed exactly once
ok    all 9 watchers hold the complete story in order, through 147 reconnects
ok    audit: 3 lots rebuilt from 2400 bids match the 213 stored events
```

**Attacks.** `npm run attack` tries 14 things a stranger could try against a running server. All 14 are refused. What they are, why the limits have the numbers they have, and what is not covered: [docs/SECURITY.md](docs/SECURITY.md).

**Size.** The page is one file of 34 KB with its fonts, 17 KB on the wire.

## Put it on the internet

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/NikhilAhir03/haraji)

The button reads `render.yaml` and starts the demonstration on Render's free plan. It uses no database there: the server keeps everything in memory. On that plan a server sleeps after 15 minutes without visitors, and the next visitor waits about a minute for it to wake up.

## Run it for real

- Use Postgres, not memory: set `DATABASE_URL`. Everything in "Proof" below is about that mode.
- Put a lot up for sale: `npm run lot -- "Seed drill, 9 rows" 20000 --minutes 10`
- Check the books: `npm run audit`
- `SESSION_SECRET` signs the paddle cookies. Make it long and random (`openssl rand -hex 32`). Every server must have the same one.
- Behind a proxy, set `TRUST_PROXY` to the proxy's address and `PUBLIC_HTTPS=1`. The proxy must not buffer `/api/lots/*/events`. The server already sends the header that tells nginx so.
- Several servers need nothing else: start more of them on the same database.
- Keep `DEMO` off when real sellers use it. Bots that bid on a real seller's lot would be cheating.
- Tests: `npm test` runs what it can. Put `TEST_DATABASE_URL` in `.env` to run all of them. The browser tests also need Google Chrome, or `CHROME_PATH` set to another Chromium. Tests that miss something skip and say what. The load and crash tests empty the database, so they refuse a name that does not end in `_test` or `_load`.

## Not done yet

- **A paddle is only a cookie.** There are no accounts. Whoever clears the cookie gets a new paddle, and a person can hold several. Real money would need real identity first.
- **Nothing is paid and nothing is delivered.** The sale ends with a line that says who won.
- **Only the operator can add lots**, from the command line. There is no page for sellers, no reserve price and no way to take a bid back.
- **Not tried on a real network.** Everything ran on one machine. The Docker files were written but not run, because there was no Docker where this was built.
- **Only Chrome was tried.** The browser tests run in Chrome. Safari and Firefox were not opened once.
- **Old rows stay forever**, except in demonstration mode.
- **Nobody with a screen reader has used it.** The page was built for one, and checked with a keyboard only.
- One lot takes about 400 bids a second here. The lock is held for five trips to the database. One stored procedure would cut that to one trip, at the price of rules written in SQL.

## Credits

Lettering: Teko and Hind Vadodara by Indian Type Foundry, Ahmedabad, SIL Open Font License. Code: MIT.

Written with Claude, an AI assistant, in December 2026.
