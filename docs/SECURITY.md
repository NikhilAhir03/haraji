# Security

## What is worth protecting

1. **The result of a sale.** Who won and for how much must be exactly what the bids produced.
2. **The leader's limit.** If other bidders could see it, they would push the price right up to it.
3. **A paddle.** Nobody may bid as somebody else.
4. **The site staying up** during a sale.
5. **Secrets:** `SESSION_SECRET` and the database password.

The site stores no names, phone numbers, e-mail addresses or passwords. A bidder is a random id in a signed cookie and a paddle number.

## What a stranger can try

`npm run attack` runs these against a running server. `test/attacks.test.ts` runs them, and more, on every change.

| Attack | What happens |
| --- | --- |
| Bid with a made-up or changed paddle cookie | 401. The cookie carries a signature (HMAC-SHA256) that cannot be made without the server's secret |
| Make a visitor bid from another website | 403. The cookie is `SameSite=Strict`, every POST must come from our own page (`Origin` and `Sec-Fetch-Site` are checked), and only JSON is accepted |
| Read the leader's limit from an answer, a list or the live stream | It is in none of them. Tests search every answer another bidder can get for the number |
| Send a bid with another bidder's key, to get a copy of their answer | Keys belong to one bidder. The attacker gets an answer of their own |
| Send the same bid twice | The second answer is the first one, letter for letter. One bid is stored |
| Bid a negative, fractional or giant amount, or text | 400. Nothing is stored |
| Ask for lots with SQL or file paths as the id | 404. Every query uses parameters, and the server has no file serving at all |
| Bid after the end | Refused. The database's clock decides, and the late bid closes the lot |
| Put script text into a lot title | It is shown as text. The page writes with `textContent`, and the browser is told to run one script only, named by its fingerprint (CSP) |
| Provoke errors to read file names or queries | The visitor sees `internal error` or `bad request`. The real text goes to the server log |
| Send half a request and wait | Closed after 10 seconds |
| Open a live stream and never read it | It gets one batch, then nothing more, and is cut off after 15 seconds. A test does this with 60 MB of history |
| Open a stream with HEAD | 404 |
| Send a 100 KB body | 413. The largest honest request is under 120 bytes |
| Bid as fast as possible with one paddle | 30 bids a minute for each paddle, then 429 |
| Take paddle after paddle | 60 in ten minutes for each address, then 429 |
| Pretend to be another address with `X-Forwarded-For` | Ignored, unless the request comes from the proxy named in `TRUST_PROXY` |
| Start the server with a short secret | It refuses to start |

`npm audit` found no known holes in the packages on 23 December 2026. CI runs it on every push.

## Found while building

None of these were found by an outsider. They were found by tests written to break the first version.

| Problem | Fix |
| --- | --- |
| After a wait for the lock, an event could name no leader. The audit found it | Lock in one statement, read in the next. See the README |
| A live stream could be opened with HEAD and then held by nobody | That route has no HEAD twin now |
| A slow watcher was first dropped as soon as one large batch was waiting, and a watcher reading old history delayed the news for everyone on that lot | Every watcher has its own pace now, and the newest group is served first |
| The first limit was 8 open streams for each address | See the next section |
| With two servers starting together, demonstration mode could create its four bots twice | The bots are created inside the same lock that guards the rest of demonstration mode |
| A page opened on a lot that was already sold kept asking the server for news forever. A browser test found it | The page hangs up as soon as it has seen the lot close |

## Why the limits have these numbers

An address is not a person. Indian mobile networks put thousands of phones behind one public address. A limit of 8 streams for each address would have let 8 farmers on one network watch a sale and locked out the rest.

So the strict limit is tied to the paddle: 30 bids a minute. The limits for each address are wide: 1,200 requests a minute, 60 new paddles in ten minutes, 100 open streams. They stop one machine from flooding the site, not more. If a stream is refused anyway, the page asks every 2 seconds instead and still works.

All of them can be changed with `LIMIT_REQUESTS`, `LIMIT_JOINS`, `LIMIT_BIDS`, `LIMIT_STREAMS_PER_ADDRESS` and `LIMIT_STREAMS`.

## Not covered

- **This is a self-review.** The same author wrote the code and the attacks. An outside tester would find more.
- **A paddle is not a person.** There are no accounts. One person can take many paddles, and a cheat cannot be banned. With real sellers this allows shill bidding: a seller bids on their own lot through a second browser. Real money needs real identity first.
- **A big flood from many addresses** needs a CDN or proxy in front, such as Cloudflare.
- **Whoever has `SESSION_SECRET`** can make a cookie for any paddle. Whoever has the database password can change a sale. The audit would show a changed lot, but only if the bids were left alone.
- **Without a database** everything is in one server's memory. A restart ends every sale and every paddle. That mode is for trying the site and for a demonstration, not for anything that matters.
- **HTTPS** is not done by this server. Put a proxy in front and set `PUBLIC_HTTPS=1`.
- **Demonstration mode** makes bots bid. They are marked, and the page says so. It must be off when real people sell.
- The server log holds visitors' addresses.

## Report a problem

Please use "Report a vulnerability" under the Security tab of the GitHub repository, not a public issue.
