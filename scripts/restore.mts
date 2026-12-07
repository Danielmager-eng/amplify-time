// Restores an Amplify Time backup into a database, replacing everything in it (API keys already there are kept).
//   DATABASE_URL=postgres://... node scripts/restore.mts amplify-time-backup-2026-12-08.json.gz --yes
// Without --yes it only reads the file and says what it holds. Restore into a fresh database first if you can,
// check it, then point the site at it.
import { readFileSync } from "node:fs";
import pg from "pg";
import { Db } from "../src/core.mts";
import { restore, unpack } from "../src/backup.mts";

const [file, yes] = [process.argv[2], process.argv.includes("--yes")];
if (!file) { console.error("Usage: DATABASE_URL=... node scripts/restore.mts <backup.json.gz> [--yes]"); process.exit(1); }
const data = unpack(readFileSync(file));
console.log(`Backup made ${data.made}: ${data.count} records.`);
for (const [t, part] of Object.entries<any>(data.tables)) console.log(`  ${t}: ${part.rows.length}`);
if (!yes) { console.log("Nothing changed. Add --yes to replace everything in DATABASE_URL with this backup."); process.exit(0); }
if (!process.env.DATABASE_URL) { console.error("Set DATABASE_URL to the database to restore into."); process.exit(1); }
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  await client.query("begin");
  const out = await restore(new Db(client as any), data);
  await client.query("commit");
  console.log("Restored.", out.skipped.length ? `Skipped (not in this database): ${out.skipped.join(", ")}` : "");
} catch (e) {
  await client.query("rollback");
  console.error("Restore failed; nothing was changed.", e);
  process.exitCode = 1;
} finally {
  await client.end();
}
