// Puts one thing up for sale.
//   npm run lot -- "Seed drill, 9 rows" 20000 --minutes 10 --step 500 --detail "For groundnut and wheat."
import { parseArgs } from 'node:util';
import { connect, migrate } from '../src/db.ts';
import { createLot } from '../src/store.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { minutes: { type: 'string', default: '10' }, step: { type: 'string' }, detail: { type: 'string', default: '' } } });
const [title, price] = positionals;
const startPrice = Number(price);
const minutes = Number(values.minutes);
// Without --step: about a fiftieth of the start price, rounded to a round number.
const round = (n: number) => { const unit = 10 ** Math.floor(Math.log10(n)); return Math.max(1, Math.round(n / unit) * unit); };
const increment = values.step ? Number(values.step) : round(startPrice / 50);
if (!title || !Number.isInteger(startPrice) || startPrice < 1 || !Number.isInteger(increment) || increment < 1 || !(minutes > 0)) {
  console.error('Usage: npm run lot -- "Title" <start price in whole rupees> [--minutes 10] [--step 500] [--detail "..."]');
  process.exit(1);
}
if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL');
const db = connect(process.env.DATABASE_URL, 2);
await migrate(db);
const lot = await createLot(db, { title, detail: values.detail, startPrice, increment, lastsMs: Math.round(minutes * 60_000) });
console.log(`Lot ${lot.id}: "${lot.title}" starts at ₹${lot.startPrice}, steps of ₹${lot.increment}, ends ${new Date(lot.endsAt).toLocaleTimeString()}.`);
await db.close();
