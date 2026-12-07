// Backups: every table, as one gzipped JSON file. Emailed every night to the admins with rate access (it holds rates),
// downloadable on the Notifications screen, and restorable with scripts/restore.mts.
// API keys and webhook addresses (Clockify, Resend, Slack, HubSpot) are never put in a backup: a restore keeps the
// ones the database already has, and they can be pasted in again on their screens.
import { gunzipSync, gzipSync, strFromU8, strToU8 } from "fflate";
import { bulk, Fail, type Db } from "./core.mts";
import { emailHtml } from "./notify.mts";

const SECRET = new Set(["clockify_key", "notify_resend", "notify_slack", "hubspot_token"]);
const secret = (key: string) => SECRET.has(key) || /(^|_)(key|token|secret|password)$/i.test(key);
const MAX_EMAIL = 25 * 1024 * 1024; // Resend takes up to 40 MB per email, after base64

/** The app's tables, each after the tables it points to, so they can be filled in this order. */
async function tablesInOrder(db: Db): Promise<string[]> {
  const tables = (await db.rows("select table_name t from information_schema.tables where table_schema='public' and table_type='BASE TABLE' order by 1")).map((r) => r.t as string);
  const needs = new Map(tables.map((t) => [t, new Set<string>()]));
  for (const r of await db.rows(`select c.conrelid::regclass::text child, c.confrelid::regclass::text parent from pg_constraint c
      join pg_namespace n on n.oid=c.connamespace where c.contype='f' and n.nspname='public'`)) {
    const child = String(r.child).replace(/"/g, ""), parent = String(r.parent).replace(/"/g, "");
    if (child !== parent) needs.get(child)?.add(parent);
  }
  const out: string[] = [], done = new Set<string>();
  const visit = (t: string, path: Set<string>) => {
    if (done.has(t) || path.has(t)) return;
    path.add(t);
    for (const p of needs.get(t) ?? []) visit(p, path);
    done.add(t); out.push(t);
  };
  for (const t of tables) visit(t, new Set());
  return out;
}
const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Every table: { columns, rows } with rows as arrays. */
export async function dump(db: Db) {
  const tables: Record<string, { columns: string[]; rows: any[][] }> = {};
  let count = 0;
  for (const t of await tablesInOrder(db)) {
    const columns = (await db.rows("select column_name c from information_schema.columns where table_schema='public' and table_name=? order by ordinal_position", t)).map((r) => r.c as string);
    let rows = (await db.rows(`select * from ${quote(t)}`)).map((r) => columns.map((c) => r[c]));
    if (t === "settings") rows = rows.filter((r) => !secret(String(r[columns.indexOf("key")])));
    tables[t] = { columns, rows };
    count += rows.length;
  }
  return { app: "amplify-time", made: new Date().toISOString(), count, tables };
}
export const pack = (data: any) => gzipSync(strToU8(JSON.stringify(data)), { level: 9 });
export function unpack(bytes: Uint8Array) {
  let data: any;
  try { data = JSON.parse(strFromU8(gunzipSync(bytes))); } catch { throw new Fail(400, "That is not an Amplify Time backup file."); }
  if (data?.app !== "amplify-time" || typeof data.tables !== "object") throw new Fail(400, "That is not an Amplify Time backup file.");
  return data;
}

/** Replaces everything in the database with the backup. API keys and webhooks already in the database are kept.
 *  Columns the backup lacks get their defaults; tables or columns this database lacks are skipped and reported. */
export async function restore(db: Db, data: any) {
  if (data?.app !== "amplify-time") throw new Fail(400, "That is not an Amplify Time backup file.");
  const order = await tablesInOrder(db);
  const kept = (await db.rows("select key, value from settings")).filter((r) => secret(r.key));
  const skipped = Object.keys(data.tables).filter((t) => !order.includes(t));
  await db.run(`truncate ${order.map(quote).join(", ")} restart identity cascade`);
  const counts: Record<string, number> = {};
  for (const t of order) {
    const part = data.tables[t];
    if (!part?.rows?.length) { counts[t] = 0; continue; }
    const here = new Set((await db.rows("select column_name c from information_schema.columns where table_schema='public' and table_name=?", t)).map((r) => r.c));
    const columns: string[] = part.columns;
    const use = columns.map((c, i) => ({ c, i })).filter((x) => here.has(x.c));
    for (const c of columns) if (!here.has(c)) skipped.push(`${t}.${c}`);
    await bulk(db, `insert into ${quote(t)}(${use.map((x) => quote(x.c)).join(",")})`, part.rows.map((r: any[]) => use.map((x) => r[x.i])));
    counts[t] = part.rows.length;
    // serial ids carry on after the highest restored one
    const sequence = here.has("id") ? (await db.one("select pg_get_serial_sequence(?, 'id') s", t))?.s : null;
    if (sequence) await db.run(`select setval(?, (select coalesce(max(id), 1) from ${quote(t)}), (select count(*) > 0 from ${quote(t)}))`, sequence);
  }
  await bulk(db, "insert into settings(key,value)", kept.map((r) => [r.key, r.value]), "on conflict(key) do update set value=excluded.value");
  return { counts, skipped };
}

/** The nightly job: emails a backup to every active admin with rate access. */
export async function emailBackup(db: Db) {
  const data = await dump(db);
  const file = pack(data);
  const day = data.made.slice(0, 10);
  if (file.length > MAX_EMAIL) return { error: `The backup is ${(file.length / 1048576).toFixed(1)} MB, too big to email. Download it from the Notifications screen instead.` };
  const to = (await db.rows("select email from users where active=1 and role<>'member' and can_rates=1")).map((u) => u.email);
  if (!to.length) return { error: "No active admin has rate access, so there is nobody to send the backup to." };
  const text = `Attached is last night's backup of Amplify Time: ${data.count} records across ${Object.keys(data.tables).length} tables.\n\n`
    + "Keep it somewhere safe. It holds everything except API keys. To restore it, see \"Backups\" in the README.";
  const problems = await emailHtml(db, to, { subject: `Amplify Time backup ${day}`, text, html: `<p>${text.replace(/\n\n/g, "</p><p>")}</p>`,
    attachments: [{ filename: `amplify-time-backup-${day}.json.gz`, content: Buffer.from(file).toString("base64") }] });
  const result = { at: Math.floor(Date.now() / 1000), records: data.count, bytes: file.length, to: to.length, error: problems.join(" ") };
  await db.run("insert into settings(key,value) values('backup_last',?) on conflict(key) do update set value=excluded.value", JSON.stringify(result));
  return result;
}
