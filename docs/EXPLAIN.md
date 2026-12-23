# Learn this before you show the project

Someone will ask "why did you do it like this?" These are the questions to expect. Say the answers in your own words. Open the file and find the line while you read.

**Two people bid in the same millisecond. What happens?**
Each bid first locks the row of its lot: `select * from lots where id = $1 for update`. The second bid waits until the first one has finished and saved. So bids on one lot are judged one after the other, in the order the database served them. Bids on other lots do not wait. (`lockLot` and `bid` in `src/store.ts`)

**Why a lock? Why not "check the version and retry"?**
With a version check, 50 people bidding at once means 49 of them do the work, fail and start again. With a lock they wait in a queue and each does the work once. The lock is also fair: first come, first served.

**Why is the clock read after the lock?**
A bid can wait in the queue for a while. If we took the time before waiting, a bid could be judged with an old time, and the events of a lot could go backwards in time. Read after the lock, time only moves forward. And it is the database's clock, so two servers with different clocks cannot disagree.

**What is the key in every bid?**
The browser makes a random key for each bid. If the answer gets lost, the browser sends the same bid with the same key. The server finds the key in the `bids` table and returns the first answer again. Without the key, one tap could become two bids. The word for this is idempotent. (`newKey` in `src/web/view.ts`, the `prior` part of `lockLot`)

**Tell me about a bug you found.**
The audit found it. The first version locked the lot and joined the leader's paddle in the same query. Postgres gives each statement a picture of the data from when the statement starts. After waiting for the lock, the query got the new lot row but the old joined row, where nobody led yet. So an event said "no leader". The fix: lock in one statement, read the rest in a second one. (the comment on `lockLot`, and the test "a bid that waited behind another bid sees the leader that bid produced")

**What does the audit do?**
The `bids` table is the log: every bid, and the time it was judged. The audit starts with an empty lot, plays all its bids through the same rule code, and compares the result with the lot row and the events in the database. If they differ, something is wrong. (`src/audit.ts`)

**Why can the rules run in the browser too?**
`src/engine/auction.ts` only takes a lot, a bidder, an amount and a time, and returns the new lot. It touches no database and no clock. So the server can run it in a transaction, the audit can replay it, a test can run 10,000 random auctions through it, and the sample page can run it against bots.

**It also runs with no database. How, and is that still correct?**
The server talks to a "store" with a dozen functions: bid, list the lots, close what is due. One store is Postgres. The other keeps everything in the server's memory. In memory there is one process, and JavaScript does one thing at a time, so bids are judged one after the other without any lock. It is right, but it is one server only and a restart forgets everything. A test sends the same 300 bids through both stores and compares every answer and every event. (`Store` in `src/store.ts`, `src/memory.ts`, `test/memory.test.ts`)

**How does everyone see a bid at once?**
The page keeps one HTTP response open (server-sent events). When a bid is saved, Postgres sends a notice to every server (`pg_notify`). Each server then reads the new events and writes them to the open responses. (`src/hub.ts`, the `/events` route in `src/server.ts`)

**Why not WebSockets?**
News only goes one way, from server to page. Bids go as normal POST requests. Server-sent events are plain HTTP, pass through proxies, and the browser reconnects by itself and says which event it saw last. With WebSockets I would have to write all of that.

**A phone was in a tunnel for a minute. How does it catch up?**
Events of a lot are numbered 1, 2, 3 with no gaps. The browser remembers the last number. On reconnect it sends it (`Last-Event-ID`), and the server sends everything after that number. There is only one way to send events, "read after number N", so catching up and live news cannot disagree.

**Why are the numbers never out of order or missing?**
The number is given while the lot is locked, and saved in the same transaction as the bid. So number 6 cannot be visible before number 5.

**What about a slow phone?**
The server asks the connection "are you still busy sending?" before giving it more. A busy one is skipped and gets the rest when it is free. One that takes nothing for 15 seconds is cut off. Its browser can reconnect and continue. So a slow phone cannot fill the server's memory or hold up the others. (`ready` in `src/hub.ts`)

**Why does a late bid add time?**
Without it, the winner is whoever clicks in the last second, and the seller gets less. With it, everyone gets 30 seconds to answer. Real auction houses work the same way: the hammer falls only when nobody answers.

**How does a lot close exactly once with several servers?**
Every server looks for lots whose time is up, 4 times a second. To close one it takes the same lock as a bid and checks again. The second server finds it already closed and does nothing. (`closeDue` in `src/store.ts`)

**Why is there no name and no password?**
In an auction room you are a paddle number. So nobody types text that others see: nothing to moderate, nothing to inject, no personal data to lose. The weak side: a paddle is only a cookie. A person can take several. Say this before they ask.

**What stops another website from bidding with my cookie?**
Three things. The cookie is `SameSite=Strict`, so the browser does not send it from other sites. The server checks the `Origin` header of every POST. And it only accepts JSON, which a plain web form cannot send. (`fromOurPage` in `src/server.ts`)

**How do you know nobody can see my limit?**
The limit lives in one column, `leader_max`. Public answers are built by functions that never read it. Tests place a bid with a strange number like 987,654, collect every answer, list and stream another bidder can get, and search for that number. (`test/attacks.test.ts`)

**Why does a refused bid get status 200?**
The request was fine and the server did its job. "Too low" is an answer, not an error. 400 means the request could not be read. 503 means "busy, try again".

**The server dies in the middle of a bid. What then?**
The bid is one transaction, so either all of it was saved or none. The browser does not know which, so it asks again with the same key. The crash test kills the servers 8 times during 2,400 bids and then checks that every bid is there exactly once. (`scripts/crash-test.ts`)

**And if the database dies?**
Bids get 503 "busy, try again" until it is back. The server process stays alive and reconnects, also the connection that listens for notices. (`listen` in `src/db.ts`)

**How fast is it, and what limits it?**
About 400 bids a second on one lot and 700 to 800 across 20 lots, on a small 2-core machine that also ran the database and the test. One lot is limited by the lock: the server makes five trips to the database while holding it. One stored procedure would make it one trip.

**What would you change for one lakh people in one sale?**
Watching is the big number, not bidding. Add servers: each holds some thousands of open connections and they all hear the same notices. Use HTTP/2 so a browser can keep many streams. A connection pooler in front of Postgres, but keep the listening connection direct, because poolers break `LISTEN`. If Postgres notices become the limit, move the "something happened" signal to Redis and keep the events in Postgres.

**What is not done?**
Accounts, payment, a page for sellers, reserve prices. The Postgres mode was never run on a real network or with Docker. Only Chrome was tried.

**Did AI write this?**
Yes, the first version was written with Claude. Say so. Then show what you changed, what you broke on purpose to see a test fail, and what you would do next.
