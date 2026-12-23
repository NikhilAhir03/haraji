// Rebuilds every lot from its bids alone and compares the result with what the database holds.
//   npm run audit
import { auditAll } from '../src/audit.ts';
import { connect } from '../src/db.ts';

if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL');
const db = connect(process.env.DATABASE_URL, 2);
const a = await auditAll(db);
console.log(`${a.lots} lots, ${a.bids} bids, ${a.events} events. Problems: ${a.problems.length}.`);
for (const p of a.problems) console.log(`  ${p}`);
await db.close();
process.exitCode = a.problems.length ? 1 : 0;
