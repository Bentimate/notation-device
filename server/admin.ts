// The administrator's account, from the terminal: makes it, or gives a new password if it was forgotten. Prints a link that works once, for 7 days.
//   scripts/account.sh <name>
import path from 'node:path';
import { claim, openAccounts } from './server.ts';

const name = process.argv.slice(2).join(' '), dir = process.env.MSCZ_DATA_DIR ?? path.resolve(import.meta.dirname, '../data');
if (!name) { console.error('Usage: scripts/account.sh <name>'); process.exit(1); }
const { accounts, close } = openAccounts(dir), r = accounts.setup(name);
if ('error' in r) { console.error(r.error); process.exit(1); }
const n = claim(dir, accounts, r.name);
close();
if (n) console.log(`${n} scores are now ${r.name}'s.`);
console.log(`Choose a password here (works once, for 7 days):\n${process.env.MSCZ_URL ?? 'http://localhost:5173'}/#password=${r.token}`);
