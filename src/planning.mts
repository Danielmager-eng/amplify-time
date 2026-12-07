// Time off, planned hours, and the month-end invoice export.
// Time off lowers a person's available hours everywhere they are counted: utilization, reminders and planning.
import { addDays, Fail, utilization, weekOf, type Db } from "./core.mts";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
function day(v: any, what: string): string {
  const d = typeof v === "string" && DAY.test(v) ? new Date(`${v}T00:00:00Z`) : null;
  if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) throw new Fail(400, `Choose the ${what}.`);
  return v;
}
/** Monday to Friday between two days, both included. */
export function workdays(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const w = new Date(`${d}T12:00:00Z`).getUTCDay();
    if (w > 0 && w < 6) out.push(d);
  }
  return out;
}

// ---------- time off ----------
const KINDS = ["holiday", "pto", "sick", "other"];

/** Hours off per person between two days. A full day counts as that person's weekly hours / 5;
 *  a company holiday counts for everyone. */
export async function offHours(db: Db, from: string, to: string): Promise<Map<number, number>> {
  const u = await utilization(db);
  const people = await db.rows("select id from users where active=1");
  const perDay = (id: number) => (u.weekly[id] ?? u.hours) / 5;
  const out = new Map<number, number>();
  for (const r of await db.rows("select user_id, hours from time_off where day between ? and ?", from, to)) {
    for (const p of r.user_id ? [{ id: r.user_id }] : people) {
      out.set(p.id, (out.get(p.id) || 0) + Math.min(r.hours ?? perDay(p.id), perDay(p.id)));
    }
  }
  return out;
}

/** Time off this person may see: everyone's for admins, otherwise their own, their team's and company holidays. */
export function timeOffVisible(db: Db, user: any, team: Set<number>, admin: boolean) {
  return db.rows(`select * from time_off where day >= ? and (?::boolean or user_id is null or user_id = any(?::int[])) order by day, id`,
    addDays(new Date().toISOString().slice(0, 10), -400), admin, [user.id, ...team]);
}

/** Adds a range of days off (workdays only). Returns how many days were added. */
export async function addTimeOff(db: Db, body: any) {
  const from = day(body.from, "first day off"), to = day(body.to ?? body.from, "last day off");
  if (to < from) throw new Fail(400, "The last day off is before the first.");
  const days = workdays(from, to);
  if (!days.length) throw new Fail(400, "Those days are all weekends.");
  if (days.length > 70) throw new Fail(400, "Add up to 14 weeks at a time.");
  const kind = KINDS.includes(body.kind) ? body.kind : "pto";
  const userId = body.user_id === null || body.user_id === "" || body.user_id === undefined ? null : Number(body.user_id);
  if (userId !== null && !(await db.one("select 1 from users where id=?", userId))) throw new Fail(400, "Choose a person.");
  if (userId === null && kind !== "holiday") throw new Fail(400, "Time off for everyone is a company holiday.");
  const hours = body.hours === null || body.hours === undefined || body.hours === "" ? null : Number(body.hours);
  if (hours !== null && !(hours > 0 && hours <= 24)) throw new Fail(400, "Hours off a day must be between 0 and 24.");
  const note = String(body.note ?? "").trim().slice(0, 200);
  const ids = (await db.rows(`insert into time_off(user_id, day, hours, kind, note) select ?, d, ?, ?, ? from unnest(?::text[]) d returning id`,
    userId, hours, kind, note, days)).map((r) => r.id);
  await db.run("update time_off set batch=? where id = any(?::int[])", ids[0], ids);
  return { batch: ids[0], days: days.length, user_id: userId, from, to, kind };
}

export async function removeTimeOff(db: Db, batch: number) {
  const gone = await db.rows("delete from time_off where batch=? returning user_id, day", batch);
  if (!gone.length) throw new Fail(404, "That time off is already gone.");
  return gone;
}

// ---------- planned hours ----------
/** One week's plan and tracked time, for the people this person may see. */
export async function weekPlan(db: Db, user: any, team: Set<number>, admin: boolean, weekDay: any) {
  const week = weekOf(day(weekDay, "week"));
  const end = addDays(week, 6);
  const who = admin ? null : [user.id, ...team];
  const plans = await db.rows(`select user_id, project_id, hours from plans where week=? and (?::int[] is null or user_id = any(?::int[]))`, week, who, who);
  const actual = await db.rows(
    `select user_id, project_id, sum(greatest(0, coalesce("end", ?) - start))::float8 seconds from entries
     where day between ? and ? and project_id is not null and (?::int[] is null or user_id = any(?::int[])) group by user_id, project_id`,
    Math.floor(Date.now() / 1000), week, end, who, who);
  const off = await offHours(db, week, end);
  return { week, plans, actual, off: Object.fromEntries([...off].filter(([id]) => !who || who.includes(id))) };
}

export async function savePlan(db: Db, body: any) {
  const week = weekOf(day(body.week, "week"));
  const userId = Number(body.user_id), projectId = Number(body.project_id);
  if (!(await db.one("select 1 from users where id=? and active=1", userId))) throw new Fail(400, "Choose a person.");
  if (!(await db.one("select 1 from projects where id=?", projectId))) throw new Fail(400, "Choose a project.");
  const hours = body.hours === "" || body.hours === null || body.hours === undefined ? 0 : Number(body.hours);
  if (!(hours >= 0 && hours <= 168)) throw new Fail(400, "Planned hours must be between 0 and 168.");
  if (!hours) await db.run("delete from plans where user_id=? and project_id=? and week=?", userId, projectId, week);
  else await db.run(`insert into plans(user_id, project_id, week, hours) values(?,?,?,?)
    on conflict(user_id, project_id, week) do update set hours=excluded.hours`, userId, projectId, week, hours);
  return { week, user_id: userId, project_id: projectId, hours };
}

/** Copies last week's plan into this week, leaving anything already planned this week as it is. */
export async function copyPlans(db: Db, weekDay: any, users: number[] | null) {
  const week = weekOf(day(weekDay, "week"));
  const out = await db.rows(`insert into plans(user_id, project_id, week, hours)
    select p.user_id, p.project_id, ?, p.hours from plans p join users u on u.id=p.user_id join projects j on j.id=p.project_id
    where p.week=? and u.active=1 and j.active=1 and (?::int[] is null or p.user_id = any(?::int[]))
    on conflict do nothing returning user_id`, week, addDays(week, -7), users, users);
  return { week, copied: out.length };
}

// ---------- month-end invoice export ----------
/** One line per project with billable time (or a monthly retainer) in the month: hours, amount at each person's rate
 *  on the day, and for retainers the hours and amount over the monthly allocation. */
export async function invoiceLines(db: Db, month: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month))) throw new Fail(400, "Choose a month.");
  const from = `${month}-01`, to = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0)).toISOString().slice(0, 10);
  const rows = await db.rows(
    `with days as (
       select e.project_id, e.user_id, e.day, sum(e."end" - e.start)::float8 s, sum(case when e.billable=1 then e."end" - e.start else 0 end)::float8 b
       from entries e where e."end" is not null and e.project_id is not null and e.day between ? and ? group by 1, 2, 3)
     select p.id project_id, p.name project, c.id client_id, c.name client, p.estimate_hours, p.estimate_monthly,
       coalesce(sum(d.s), 0)::float8 seconds, coalesce(sum(d.b), 0)::float8 billable,
       coalesce(sum(d.b / 3600 * coalesce((select h.billable from rate_history h where h.user_id=d.user_id and h.from_day<=d.day
         order by h.from_day desc limit 1), 0)), 0)::float8 amount
     from projects p join clients c on c.id=p.client_id left join days d on d.project_id=p.id
     where d.project_id is not null or (p.active=1 and p.estimate_monthly=1 and p.estimate_hours>0)
     group by p.id, c.id order by c.name, p.name`, from, to);
  return rows.map((r) => {
    const hours = r.seconds / 3600, billable = r.billable / 3600;
    const allocation = r.estimate_monthly && r.estimate_hours ? r.estimate_hours : null;
    const over = allocation ? Math.max(0, billable - allocation) : 0;
    return {
      client: r.client, client_id: r.client_id, project: r.project, project_id: r.project_id,
      type: r.estimate_monthly && r.estimate_hours ? "Monthly retainer" : r.estimate_hours ? "Fixed budget" : "Hourly",
      hours: round(hours), billable_hours: round(billable), amount: round(r.amount),
      allocation, over_hours: round(over),
      // the overage is charged at the same average rate as the month's billable time on the project
      over_amount: billable ? round((r.amount * over) / billable) : 0,
    };
  });
}
const round = (n: number) => Math.round(n * 100) / 100;
