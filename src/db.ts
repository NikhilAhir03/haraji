import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

// bigint comes back as text by default. Our ids and millisecond times fit a JavaScript number.
pg.types.setTypeParser(20, Number);

export type Row = Record<string, any>;

export interface Q {
  query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Q {
  /** Runs fn inside one transaction. All of it happens, or none of it. */
  tx<T>(fn: (q: Q) => Promise<T>): Promise<T>;
  /** Calls onMessage for every NOTIFY on the channel, from any server. Returns a function that stops listening. */
  listen(channel: string, onMessage: (payload: string) => void): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

export function connect(url: string, poolSize = 20): Db {
  const pool = new pg.Pool({
    connectionString: url,
    max: poolSize,
    // Nothing may wait forever. A bid that cannot get its lot within 4 seconds is told to try
    // again, and it can: the same key makes the second try safe.
    lock_timeout: 4000,
    statement_timeout: 8000,
    idle_in_transaction_session_timeout: 10_000,
    connectionTimeoutMillis: 5000,
  });
  pool.on('error', () => {}); // an idle connection died: the pool opens a new one when needed

  return {
    query: async (sql, params) => (await pool.query(sql, params)).rows,

    async tx(fn) {
      const client = await pool.connect();
      let broken = false;
      try {
        await client.query('begin');
        const out = await fn({ query: async (sql, params) => (await client.query(sql, params)).rows });
        await client.query('commit');
        return out;
      } catch (err) {
        // A connection that cannot even roll back is dead: it must not go back to the pool.
        broken = await client.query('rollback').then(() => false, () => true);
        throw err;
      } finally {
        client.release(broken);
      }
    },

    async listen(channel, onMessage) {
      if (!/^[a-z_]+$/.test(channel)) throw new Error(`bad channel name: ${channel}`);
      let stopped = false;
      let client: pg.Client | undefined;
      // NOTIFY needs its own connection that stays open. If it drops, open another: the hub's
      // regular check covers the moments in between.
      const open = async (): Promise<void> => {
        if (stopped) return;
        const c = new pg.Client({ connectionString: url });
        c.on('notification', (m) => onMessage(m.payload ?? ''));
        c.on('error', () => {});
        c.on('end', () => {
          if (!stopped && client === c) setTimeout(() => void open().catch(() => {}), 500);
        });
        try {
          await c.connect();
          await c.query(`listen ${channel}`);
          client = c;
        } catch (err) {
          await c.end().catch(() => {});
          if (!client) throw err; // the very first try: tell the caller
          setTimeout(() => void open().catch(() => {}), 1000);
        }
      };
      await open();
      return async () => {
        stopped = true;
        await client?.end().catch(() => {});
      };
    },

    close: () => pool.end(),
  };
}

/** Applies every file in migrations/ once, in name order. */
export async function migrate(db: Db): Promise<string[]> {
  await db.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
  const done = new Set((await db.query('select name from schema_migrations')).map((r) => r.name));
  const dir = new URL('../migrations/', import.meta.url);
  const applied: string[] = [];
  for (const name of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(name)) continue;
    const sql = await readFile(new URL(name, dir), 'utf8');
    await db.tx(async (q) => {
      await q.query(sql);
      await q.query('insert into schema_migrations (name) values ($1)', [name]);
    });
    applied.push(name);
  }
  return applied;
}
