-- Everyone who bids. No name, no email, no password: like in a real auction room, a bidder is a paddle number.
-- Nobody types text that other people see, so there is nothing to moderate and nothing to inject.
create table bidders (
  id          uuid        primary key default gen_random_uuid(), -- secret, lives in the signed cookie
  paddle      integer     generated always as identity (start with 11) unique, -- the number other people see
  bot         boolean     not null default false,
  created_at  timestamptz not null default now()
);

-- One thing for sale. All money is whole rupees. All times are milliseconds on the database's clock.
create table lots (
  id           bigint      generated always as identity primary key,
  title        text        not null check (length(title) between 3 and 80),
  detail       text        not null default '' check (length(detail) <= 300),
  start_price  integer     not null check (start_price > 0),
  increment    integer     not null check (increment > 0),
  planned_end  bigint      not null,  -- the end as first announced
  ends_at      bigint      not null check (ends_at >= planned_end), -- the end now: late bids move it, never back
  status       text        not null default 'open' check (status in ('open', 'sold', 'unsold')),
  price        integer,              -- what the leader pays if nobody else bids
  leader       uuid        references bidders (id),
  leader_max   integer,              -- the most the leader is willing to pay. Never shown to anyone else.
  seq          integer     not null default 0, -- number of the lot's last event
  created_at   timestamptz not null default now(),
  -- The database refuses a state the rules cannot produce, even if the program has a bug.
  constraint leader_all_or_nothing check ((leader is null) = (price is null) and (leader is null) = (leader_max is null)),
  constraint price_in_range check (price is null or (price >= start_price and price <= leader_max)),
  constraint sold_needs_leader check (status <> 'sold' or leader is not null),
  constraint unsold_has_no_leader check (status <> 'unsold' or leader is null)
);
create index lots_open on lots (ends_at) where status = 'open';

-- The log: every bid request, the moment it was judged, and the answer it got. Rows are only ever added.
-- A request that arrives twice gets the same answer again. The lot row and the events can be rebuilt from this table.
create table bids (
  ord         bigint      generated always as identity, -- order in which bids on a lot were judged
  bidder      uuid        not null references bidders (id),
  key         text        not null check (length(key) between 8 and 64), -- chosen by the bidder's browser
  lot_id      bigint      not null references lots (id),
  max         integer     not null,
  at          bigint      not null, -- the database clock when the bid was judged
  accepted    boolean     not null,
  answer      json        not null, -- json, not jsonb: kept letter for letter, so a repeated request gets the very same bytes
  primary key (bidder, key)
);
create index bids_lot on bids (lot_id, ord);

-- What everybody watching a lot is told, in order. (lot_id, seq) has no gaps: 1, 2, 3 ...
create table events (
  lot_id  bigint      not null references lots (id),
  seq     integer     not null check (seq > 0),
  data    jsonb       not null,
  at      timestamptz not null default now(),
  primary key (lot_id, seq)
);
