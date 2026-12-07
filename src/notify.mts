// Notifications by Slack and by email (through Resend). An admin chooses on the Notifications screen which ones are
// on, where each goes, and when. Nothing here may ever stop the action that caused it: failures are only reported.
// The Slack address and the Resend key are kept in the database and never sent back to the browser.
import { addDays, Fail, reminders, utilization, weekOf, type Db } from "./core.mts";
import { buildReport, previousMonth } from "./reports.mts";
import { offHours } from "./planning.mts";

export const KINDS = ["log", "submit", "decided", "retainer", "timer"] as const;
const DEFAULTS: any = {
  zone: "America/New_York",
  from: "",
  kinds: {
    log: { slack: false, email: false, day: 5, hour: 15, hours: 30 }, // Friday 3pm: under 30 hours this week
    submit: { slack: false, email: false, day: 1, hour: 9 }, // Monday 9am: last week not submitted
    decided: { slack: false, email: false }, // a week was approved or rejected
    retainer: { slack: false, email: false, levels: "75,100" }, // a monthly retainer passed a percentage
    timer: { slack: false, email: false, hours: 10 }, // a timer has run this long
  },
};
// Tests swap this for a pretend Slack and Resend. `gap`: milliseconds between emails, under Resend's 2-a-second limit.
export const outbox = { fetch: (url: string, init: RequestInit) => fetch(url, init), gap: 550 };
let lastEmail = 0;

const get = async (db: Db, key: string) => (await db.one("select value from settings where key=?", key))?.value as string | undefined;
const put = (db: Db, key: string, value: string) =>
  db.run("insert into settings(key,value) values(?,?) on conflict(key) do update set value=excluded.value", key, value);
const whole = (v: any, low: number, high: number, fallback: number) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= low && n <= high ? n : fallback;
};

async function config(db: Db) {
  let saved: any = {};
  try { saved = JSON.parse((await get(db, "notify")) || "{}"); } catch { /* start from the defaults */ }
  const c = structuredClone(DEFAULTS);
  if (typeof saved.zone === "string") c.zone = saved.zone;
  if (typeof saved.from === "string") c.from = saved.from;
  for (const k of KINDS) Object.assign(c.kinds[k], saved.kinds?.[k] ?? {});
  return c;
}

/** What the Notifications screen shows. Secrets come back only as "set" and their last four characters. */
export async function status(db: Db) {
  const slack = (await get(db, "notify_slack")) ?? "", resend = (await get(db, "notify_resend")) ?? "";
  const last = await get(db, "notify_last");
  return { config: await config(db), slack: !!slack, slack_hint: slack.slice(-4), resend: !!resend, resend_hint: resend.slice(-4),
    last: last ? JSON.parse(last) : null };
}

/** Saves whatever the admin changed: the Slack address, the Resend key, and/or the settings. */
export async function save(db: Db, body: any) {
  if (body.slack !== undefined) {
    const url = String(body.slack ?? "").trim();
    if (url && !/^https:\/\/hooks\.slack\.com\/services\/[\w/]+$/.test(url)) {
      throw new Fail(400, "A Slack webhook address starts with https://hooks.slack.com/services/");
    }
    await put(db, "notify_slack", url);
  }
  if (body.resend !== undefined) {
    const key = String(body.resend ?? "").trim();
    if (key.length > 200 || /\s/.test(key)) throw new Fail(400, "That does not look like a Resend API key.");
    await put(db, "notify_resend", key);
  }
  if (body.config !== undefined) {
    const given = body.config ?? {}, c = structuredClone(DEFAULTS);
    c.zone = String(given.zone || DEFAULTS.zone).slice(0, 60);
    try { new Intl.DateTimeFormat("en-US", { timeZone: c.zone }); } catch { throw new Fail(400, "Unknown timezone."); }
    c.from = String(given.from ?? "").trim().slice(0, 200);
    if (c.from && !/^[^<>\r\n]*<?[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>?$/.test(c.from)) throw new Fail(400, "The From address is not a valid email address.");
    for (const k of KINDS) {
      const g = given.kinds?.[k] ?? {}, d = c.kinds[k];
      d.slack = !!g.slack;
      d.email = !!g.email;
      if ("day" in d) d.day = whole(g.day, 0, 6, d.day);
      if ("hour" in d) d.hour = whole(g.hour, 0, 23, d.hour);
      if ("hours" in d) d.hours = whole(g.hours, 1, 168, d.hours);
      if ("levels" in d) {
        const levels = [...new Set(String(g.levels ?? d.levels).split(",").map((x) => whole(x, 1, 500, 0)).filter(Boolean))].sort((a, b) => a - b);
        d.levels = (levels.length ? levels : [75, 100]).slice(0, 6).join(",");
      }
    }
    await put(db, "notify", JSON.stringify(c));
  }
  return {};
}

type Person = { name: string; email: string };
/** Sends one notice. `people` get the email; Slack gets the same text in the channel. Returns problems, never throws. */
// The Slack address, Resend key and settings, read once per request or hourly run rather than once per message
const channels = new WeakMap<Db, Promise<{ slack?: string; resend?: string; c: any }>>();
const channelsOf = (db: Db) => {
  if (!channels.has(db)) channels.set(db, (async () => ({ slack: await get(db, "notify_slack"), resend: await get(db, "notify_resend"), c: await config(db) }))());
  return channels.get(db)!;
};
async function send(db: Db, where: { slack: boolean; email: boolean }, people: Person[], subject: string, text: string): Promise<string[]> {
  const problems: string[] = [];
  const { slack, resend, c } = await channelsOf(db);
  const post = async (name: string, url: string, headers: any, body: any) => {
    try {
      const res = await outbox.fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
      if (!res.ok) problems.push(`${name} refused (${res.status}): ${(await res.text()).slice(0, 200)}`);
    } catch {
      problems.push(`Could not reach ${name}.`);
    }
  };
  if (where.slack && slack) await post("Slack", slack, {}, { text: `*${subject}*\n${text}` });
  if (where.email && resend) {
    if (!c.from) problems.push("Email is switched on but no From address is set.");
    else {
      for (const p of people.filter((x) => x.email)) {
        const wait = lastEmail + outbox.gap - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        lastEmail = Date.now();
        await post("Resend", "https://api.resend.com/emails", { Authorization: `Bearer ${resend}` },
          { from: c.from, to: [p.email], subject, text: `Hi ${p.name.split(" ")[0]},\n\n${text}\n\nAmplify Time` });
      }
    }
  }
  return problems;
}

/** A notice to every active admin, on Slack and by email (whichever is set up). Returns problems, never throws. */
export async function alertAdmins(db: Db, subject: string, text: string) {
  const admins = await db.rows("select name, email from users where active=1 and role<>'member'");
  return send(db, { slack: true, email: true }, admins, subject, text);
}

/** One HTML email (a client report) to each address, through Resend. Returns problems, never throws. */
export async function emailHtml(db: Db, to: string[], mail: { subject: string; html: string; text: string; attachments: any[] }): Promise<string[]> {
  const { resend, c } = await channelsOf(db);
  if (!resend) return ["Email is not set up: add a Resend key on the Notifications screen."];
  if (!c.from) return ["Email is switched on but no From address is set."];
  const problems: string[] = [];
  for (const address of to) {
    const wait = lastEmail + outbox.gap - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastEmail = Date.now();
    try {
      const res = await outbox.fetch("https://api.resend.com/emails", { method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${resend}` },
        body: JSON.stringify({ from: c.from, to: [address], subject: mail.subject, html: mail.html, text: mail.text,
          ...(mail.attachments.length ? { attachments: mail.attachments } : {}) }),
        signal: AbortSignal.timeout(15_000) });
      if (!res.ok) problems.push(`Resend refused (${res.status}): ${(await res.text()).slice(0, 200)}`);
    } catch {
      problems.push("Could not reach Resend.");
    }
  }
  return problems;
}

/** Sends one client's report for a month: to its recipients, or to the admins to check and forward.
 *  `only` sends it to that one address instead (a test). */
export async function sendClientReport(db: Db, clientId: number, month: string, only?: string) {
  const s = await db.one("select * from client_report_schedules where client_id=?", clientId);
  const o = { entries: !!(s?.entries ?? 1), names: !!(s?.names ?? 1), amounts: !!s?.amounts };
  const report = await buildReport(db, clientId, month, o);
  const recipients = s?.recipients ? s.recipients.split(",") : [];
  let to: string[], mail = report;
  if (only) to = [only];
  else if (s?.review || !recipients.length) {
    // with amounts on, only admins who may see rates get the copy to check
    to = (await db.rows("select email from users where active=1 and role<>'member' and (?::boolean or can_rates=1)", !o.amounts)).map((u) => u.email);
    const note = recipients.length ? `For review: forward this to ${recipients.join(", ")} when it looks right.` : "For review: no client email address is set yet.";
    mail = { ...report, subject: `[For review] ${report.subject}`, text: `${note}\n\n${report.text}`,
      html: report.html.replace(/(<body[^>]*>)/, `$1<div style="max-width:680px;margin:0 auto 12px;padding:10px 14px;background:#FFF8E1;border-left:4px solid #FFC107;font-size:13px">${note.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</div>`) };
  } else to = recipients;
  return { to, problems: await emailHtml(db, to, mail) };
}

/** A test message to the admin who asked, on every channel that has been set up, whatever is switched on. */
export async function test(db: Db, user: any) {
  const s = await status(db);
  if (!s.slack && !s.resend) throw new Fail(400, "Add a Slack webhook address or a Resend key first.");
  const problems = await send(db, { slack: s.slack, email: s.resend }, [user], "Amplify Time test",
    `This is a test from Amplify Time, asked for by ${user.name}. If you can read it, notifications work.`);
  return { slack: s.slack, email: s.resend, problems };
}

/** Called when a week is approved or rejected. Never throws. */
export async function weekDecided(db: Db, target: number, week: string, state: string, by: any) {
  try {
    const kind = (await config(db)).kinds.decided;
    if (!kind.slack && !kind.email) return;
    const person = await db.one("select name,email from users where id=?", target);
    if (!person) return;
    await send(db, kind, [person], `Week of ${week} ${state}`, `${person.name}'s week of ${week} was ${state} by ${by.name}.`
      + (state === "rejected" ? " It is open again for changes and needs to be resubmitted." : ""));
  } catch (e) {
    console.error("notify weekDecided", e);
  }
}

/** Every manager and the people they manage (picked one by one, or through a group they manage), in one query. */
const managerPairs = (db: Db): Promise<{ manager_id: number; user_id: number }[]> => db.rows(
  `select manager_id, user_id from team_managers
   union select g.user_id, m.user_id from group_managers g join group_members m on m.group_id=g.group_id where m.user_id<>g.user_id`);

const hoursText = (seconds: number) => `${(seconds / 3600).toFixed(1)}h`;

/** "Remind to submit": emails each person whose weeks are not sent in. "Remind to approve": emails whoever approves
 *  them (their team managers, or the admins when they have none). Uses whatever is set up: email, Slack, or both. */
export async function remind(db: Db, by: any, kind: "submit" | "approve", userIds: number[], weeks: string[]) {
  const s = await status(db);
  if (!s.slack && !s.resend) throw new Fail(400, "Set up email or Slack on the Notifications screen first.");
  const people = await db.rows("select id,name,email,role from users where active=1 order by name");
  const who = people.filter((u) => userIds.includes(u.id));
  const span = [...new Set(weeks)].sort().map((w) => `week of ${w}`).join(", ");
  const problems: string[] = [];
  let sent = 0;
  if (kind === "submit") {
    for (const u of s.resend ? who : []) {
      problems.push(...await send(db, { slack: false, email: true }, [u], "Please submit your time",
        `${by.name} asked you to submit your time for approval (${span}). Open Amplify Time, go to Timesheet, and press Submit for approval.`));
      sent++;
    }
    if (s.slack) problems.push(...await send(db, { slack: true, email: false }, [], "Time waiting to be submitted", `${who.map((u) => u.name).join(", ")}: please submit your time (${span}).`));
  } else {
    const approvers = new Map<number, { person: any; names: string[] }>();
    const pairs = await managerPairs(db);
    for (const u of who) {
      // their active managers; the admins when they have none (or every manager has left)
      const managers = people.filter((p) => pairs.some((x) => x.user_id === u.id && x.manager_id === p.id));
      const list = managers.length ? managers : people.filter((p) => p.role !== "member");
      for (const p of list) {
        const x = approvers.get(p.id) || { person: p, names: [] };
        x.names.push(u.name);
        approvers.set(p.id, x);
      }
    }
    for (const { person, names } of s.resend ? approvers.values() : []) {
      problems.push(...await send(db, { slack: false, email: true }, [person], "Timesheets waiting for your approval",
        `${names.join(", ")} submitted time that is waiting for your approval. Open Amplify Time and go to Approvals.`));
      sent++;
    }
    if (s.slack) problems.push(...await send(db, { slack: true, email: false }, [], "Timesheets waiting for approval", `Waiting for approval: ${who.map((u) => u.name).join(", ")}.`));
  }
  return { emails: sent, slack: s.slack, problems: [...new Set(problems)] };
}

/** The hourly check: sends whatever is due and has not been sent yet. `at` is the moment to treat as now. */
export async function run(db: Db, at = Date.now()) {
  const c = await config(db);
  const p: any = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: c.zone, hourCycle: "h23", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", weekday: "short" }).formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  const today = `${p.year}-${p.month}-${p.day}`, hour = +p.hour;
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday);
  const week = weekOf(today), month = today.slice(0, 7);
  let sent: any = {};
  try { sent = JSON.parse((await get(db, "notify_sent")) || "{}"); } catch { /* nothing sent yet */ }
  sent.retainer ??= {};
  sent.timer ??= [];
  const result: any = { at: Math.floor(at / 1000), sent: {} as Record<string, number>, problems: [] as string[] };
  const note = (kind: string, n: number, problems: string[]) => {
    result.sent[kind] = (result.sent[kind] || 0) + n;
    result.problems.push(...problems);
  };
  const on = (k: any) => k.slack || k.email;
  // Each notice is marked as sent, and the mark saved, before it goes out: if the run stops halfway, the next hour
  // carries on with what is left instead of sending everything again. (The hourly job runs without a transaction.)
  const mark = () => put(db, "notify_sent", JSON.stringify(sent));
  const people = await db.rows("select id,name,email,role from users where active=1 order by name");
  const list = (names: string[]) => names.join(", ");

  const log = c.kinds.log;
  if (on(log) && weekday === log.day && hour >= log.hour && sent.log !== week) {
    const done = new Map((await db.rows(`select user_id, sum(coalesce("end",?)-start)::float8 s from entries where day>=? group by user_id`,
      Math.floor(at / 1000), week)).map((r) => [r.user_id, r.s]));
    const short = people.filter((u) => (done.get(u.id) || 0) < log.hours * 3600);
    sent.log = week;
    await mark();
    for (const u of log.email ? short : []) {
      note("log", 1, await send(db, { slack: false, email: true }, [u], "Please log your time",
        `You have ${hoursText(done.get(u.id) || 0)} logged this week, under the ${log.hours}h the team aims for. Please add anything missing.`));
    }
    if (log.slack && short.length) {
      note("log", log.email ? 0 : short.length, await send(db, { slack: true, email: false }, [], "Time not fully logged this week",
        `Under ${log.hours}h so far: ${list(short.map((u) => `${u.name} (${hoursText(done.get(u.id) || 0)})`))}`));
    }
  }

  const submit = c.kinds.submit;
  if (on(submit) && weekday === submit.day && hour >= submit.hour && sent.submit !== week) {
    const last = addDays(week, -7);
    const open = await db.rows(
      `select distinct e.user_id from entries e left join weeks w on w.user_id=e.user_id and w.week=?
       where e.day between ? and ? and coalesce(w.status,'open') in ('open','rejected')`, last, last, addDays(last, 6));
    const late = people.filter((u) => open.some((o) => o.user_id === u.id));
    sent.submit = week;
    await mark();
    for (const u of submit.email ? late : []) {
      note("submit", 1, await send(db, { slack: false, email: true }, [u], "Please submit last week's time",
        `Your week of ${last} has time on it but has not been submitted for approval yet.`));
    }
    if (submit.slack && late.length) {
      note("submit", submit.email ? 0 : late.length, await send(db, { slack: true, email: false }, [], "Weeks waiting to be submitted",
        `Week of ${last} not submitted yet: ${list(late.map((u) => u.name))}`));
    }
  }

  const retainer = c.kinds.retainer;
  if (on(retainer)) {
    const levels = String(retainer.levels).split(",").map(Number);
    const admins = people.filter((u) => u.role !== "member");
    const rows = await db.rows(
      `select p.id, p.name, p.estimate_hours sold, coalesce(sum(e."end"-e.start),0)::float8 used
       from projects p left join entries e on e.project_id=p.id and e."end" is not null and e.day>=?
       where p.active=1 and p.estimate_monthly=1 and p.estimate_hours>0 group by p.id`, `${month}-01`);
    for (const r of rows) {
      const pct = r.used / 3600 / r.sold * 100, key = `${r.id}|${month}`;
      const reached = levels.filter((l) => pct >= l).pop();
      if (!reached || (sent.retainer[key] || 0) >= reached) continue;
      sent.retainer[key] = reached;
      await mark();
      note("retainer", 1, await send(db, retainer, admins, `${r.name} is at ${Math.round(pct)}% of its retainer`,
        `${r.name} has used ${hoursText(r.used)} of the ${r.sold}h sold for ${month} (${Math.round(pct)}%).`));
    }
    for (const key of Object.keys(sent.retainer)) if (!key.endsWith(`|${month}`)) delete sent.retainer[key]; // last month's are done with
  }

  const timer = c.kinds.timer;
  if (on(timer)) {
    const running = await db.rows(`select e.id, e.start, u.name, u.email from entries e join users u on u.id=e.user_id where e."end" is null`);
    for (const r of running) {
      if (at / 1000 - r.start < timer.hours * 3600 || sent.timer.includes(r.id)) continue;
      sent.timer.push(r.id);
      await mark();
      note("timer", 1, await send(db, timer, [r], `${r.name}'s timer is still running`,
        `A timer has been running for ${hoursText(at / 1000 - r.start)}. If it was left on by mistake, stop it and fix the end time.`));
    }
    sent.timer = sent.timer.filter((id: number) => running.some((r) => r.id === id));
  }

  // Team reminders (Team > Reminders): checked at 9am for the day, week or month that just ended.
  sent.reminders ??= {};
  const rules = (await reminders(db)).filter((x) => x.on && (x.slack || x.email));
  if (rules.length && hour >= 9) {
    const u = await utilization(db);
    const workdays = (from: string, to: string) => {
      let n = 0;
      for (let d = from; d <= to; d = addDays(d, 1)) { const w = new Date(d + "T12:00:00Z").getUTCDay(); if (w > 0 && w < 6) n++; }
      return n;
    };
    const yesterday = addDays(today, -1), lastWeek = addDays(week, -7);
    const lastMonthEnd = addDays(`${month}-01`, -1), lastMonthStart = lastMonthEnd.slice(0, 8) + "01";
    const groupMembers = await db.rows("select group_id, user_id from group_members");
    for (const rule of rules) {
      // the period that just ended, and its share of a working week (capacity is set per week)
      const [key, from, to, share] = rule.period === "daily" ? [yesterday, yesterday, yesterday, workdays(yesterday, yesterday) / 5]
        : rule.period === "weekly" ? (weekday === 1 ? [lastWeek, lastWeek, addDays(lastWeek, 6), 1] : [])
          : p.day === "01" ? [lastMonthStart, lastMonthStart, lastMonthEnd, workdays(lastMonthStart, lastMonthEnd) / 5] : [];
      if (!key || sent.reminders[rule.id] === key || !share) continue; // not due, already done, or a weekend day
      const inGroups = new Set(groupMembers.filter((m) => rule.groups.includes(m.group_id)).map((m) => m.user_id));
      const who = people.filter((x) => rule.everyone || rule.users.includes(x.id) || inGroups.has(x.id));
      const done = new Map((await db.rows(`select user_id, sum("end"-start)::float8 s from entries where "end" is not null and day between ? and ? group by user_id`,
        from, to)).map((x) => [x.user_id, x.s]));
      const off = await offHours(db, from, to); // time off lowers what each person is expected to track
      const hits = who.map((x) => {
        const limit = Math.max(0, (rule.amount === "capacity" ? (u.weekly[x.id] ?? u.hours) * share : rule.amount) - (off.get(x.id) || 0));
        const got = (done.get(x.id) || 0) / 3600;
        return { ...x, limit, got };
      }).filter((x) => x.limit > 0 && (rule.compare === "less" ? x.got < x.limit : x.got > x.limit));
      sent.reminders[rule.id] = key;
      await mark();
      if (!hits.length) continue;
      const when = rule.period === "daily" ? `on ${from}` : rule.period === "weekly" ? `in the week of ${from}` : `in ${from.slice(0, 7)}`;
      const word = rule.compare === "less" ? "under" : "over";
      const line = (x: any) => `${x.name}: ${x.got.toFixed(1)}h of ${x.limit.toFixed(1)}h`;
      if (rule.email) {
        if (rule.to === "them") {
          for (const x of hits) note("reminder", 1, await send(db, { slack: false, email: true }, [x], rule.compare === "less" ? "Please check your time" : "You tracked a lot of time",
            `You tracked ${x.got.toFixed(1)}h ${when}, ${word} the ${x.limit.toFixed(1)}h expected. ${rule.compare === "less" ? "Please add anything missing." : "Please check nothing was logged twice or left running."}`));
        } else {
          const managers = rule.to === "admins" ? people.filter((x) => x.role !== "member").map((x) => ({ ...x, mine: hits }))
            : await managerPairs(db).then((pairs) => people.map((m) => {
              const team = new Set(pairs.filter((x) => x.manager_id === m.id).map((x) => x.user_id));
              return { ...m, mine: hits.filter((x) => team.has(x.id) && x.id !== m.id) };
            }));
          for (const m of managers.filter((x) => x.mine.length)) {
            note("reminder", 1, await send(db, { slack: false, email: true }, [m], `Time ${word} target ${when}`, m.mine.map(line).join("\n")));
          }
        }
      }
      if (rule.slack) note("reminder", rule.email ? 0 : 1, await send(db, { slack: true, email: false }, [], `Time ${word} target ${when}`, hits.map(line).join("\n")));
    }
    const live = new Set(rules.map((x) => String(x.id)));
    for (const id of Object.keys(sent.reminders)) if (!live.has(id)) delete sent.reminders[id];
  }

  // Client reports (Client report screen > Schedule): last month's, from 9am on the 1st.
  const mailReady = await channelsOf(db).then((x) => !!(x.resend && x.c.from)); // until email works, nothing is marked as sent
  if (p.day === "01" && hour >= 9 && mailReady) {
    const last = previousMonth(month);
    for (const s of await db.rows("select client_id from client_report_schedules where active=1 and last_month is distinct from ?", last)) {
      // marked first, as with every notice: a run that stops halfway never sends a report twice
      await db.run("update client_report_schedules set last_month=? where client_id=?", last, s.client_id);
      const out = await sendClientReport(db, s.client_id, last);
      note("client report", out.to.length, out.problems);
    }
  }

  result.problems = [...new Set(result.problems)].slice(0, 10);
  await put(db, "notify_sent", JSON.stringify(sent));
  if (Object.keys(result.sent).length || result.problems.length) await put(db, "notify_last", JSON.stringify(result));
  return result;
}
