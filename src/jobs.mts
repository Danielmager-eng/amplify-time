// The background jobs (Clockify, notifications, HubSpot, the nightly backup) all run through runJob. It records how
// each run went, and tells the admins on Slack and by email when a job starts failing, again each day it keeps
// failing, and once when it works again. A failure is a thrown error or a result that reports one.
import pg from "pg";
import { Db } from "./core.mts";
import { alertAdmins } from "./notify.mts";

export const JOBS: Record<string, string> = {
  clockify: "Clockify sync", notify: "Notifications", hubspot: "HubSpot sync", backup: "Nightly backup",
};
const DAY = 86400;
type Outcome = { ok: boolean; note: string };

/** What a job's result says went wrong ("" when nothing did). */
function problemIn(r: any): string {
  if (!r || typeof r !== "object") return "";
  if (r.error) return String(r.error);
  if (r.approvals?.error) return `Approvals: ${r.approvals.error}`;
  if (Array.isArray(r.problems) && r.problems.length) return r.problems.join(" ");
  return "";
}

/** Saves how a run went and sends an alert when the job starts failing, keeps failing for a day, or recovers. */
export async function record(db: Db, job: string, outcome: Outcome, at = Math.floor(Date.now() / 1000)) {
  const key = `job_${job}`;
  const was = JSON.parse((await db.one("select value from settings where key=?", key))?.value ?? "null");
  const name = JOBS[job] ?? job;
  const now: any = { ok: outcome.ok, at, note: outcome.note.slice(0, 500), since: null, alerted: null };
  let alert: [string, string] | null = null;
  if (!outcome.ok) {
    now.since = was && !was.ok ? was.since : at;
    now.alerted = was && !was.ok ? was.alerted : null;
    if (!now.alerted || at - now.alerted >= DAY) {
      const first = !now.alerted;
      alert = [`Amplify Time: ${name} ${first ? "is failing" : "is still failing"}`,
        `${name} did not finish${first ? "" : ` (failing since ${new Date(now.since * 1000).toUTCString()})`}.\n\nWhat went wrong: ${now.note}\n\n`
        + "You will get a note when it works again. Details are on the Notifications screen."];
      now.alerted = at;
    }
  } else if (was && !was.ok) {
    alert = [`Amplify Time: ${name} works again`, `${name} finished normally again. It had been failing since ${new Date(was.since * 1000).toUTCString()}.`];
  }
  await db.run("insert into settings(key,value) values(?,?) on conflict(key) do update set value=excluded.value", key, JSON.stringify(now));
  if (alert) {
    const problems = await alertAdmins(db, ...alert);
    if (problems.length) console.error(`Could not send the ${name} alert:`, problems.join(" "));
  }
  return now;
}

/** Each job's last run, for the Notifications screen. */
export async function jobsStatus(db: Db) {
  const saved = new Map((await db.rows("select key, value from settings where key like 'job\\_%'")).map((r) => [r.key.slice(4), JSON.parse(r.value)]));
  return Object.entries(JOBS).map(([job, name]) => ({ job, name, ...(saved.get(job) ?? { ok: null, at: null, note: "Not run yet." }) }));
}

/** Runs one job on its own connection. `work` returns its result, or null when there was nothing to do (not
 *  connected), which is not recorded. With `transaction`, the work commits as a whole or not at all; how it went is
 *  saved afterwards either way. */
export async function runOn(client: pg.PoolClient, job: string, work: (db: Db) => Promise<any>, transaction = true) {
  const db = new Db(client);
  let result: any, outcome: Outcome;
  try {
    if (transaction) await client.query("begin");
    result = await work(db);
    if (transaction) await client.query(result === null ? "rollback" : "commit");
    const problem = problemIn(result);
    outcome = { ok: !problem, note: problem || "Finished normally." };
  } catch (e: any) {
    if (transaction) await client.query("rollback").catch(() => {});
    console.error(`${JOBS[job] ?? job} failed`, e);
    outcome = { ok: false, note: String(e?.message ?? e) };
  }
  if (result === null && outcome.ok) { console.log(`${JOBS[job] ?? job}: nothing to do`); return null; }
  console.log(JOBS[job] ?? job, outcome.ok ? "ok" : "FAILED", result ?? outcome.note);
  try {
    await record(db, job, outcome);
  } catch (e) {
    console.error(`Could not record how ${JOBS[job] ?? job} went`, e);
  }
  return outcome;
}

export async function runJob(connectionString: string, job: string, work: (db: Db) => Promise<any>, transaction = true) {
  const pool = new pg.Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  try {
    return await runOn(client, job, work, transaction);
  } finally {
    client.release();
    await pool.end();
  }
}
