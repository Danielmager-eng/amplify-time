// Monthly client reports by email: the same report as the Client report screen, built here as email-safe HTML
// (tables and inline styles, which every mail program shows) in the AmplifyOps brand colours.
import { Fail, type Db } from "./core.mts";

export type ReportOptions = { entries: boolean; names: boolean; amounts: boolean };
const BRAND = { slate: "#2A2E35", teal: "#00B8D4", smoke: "#F4F5F7", graphite: "#546E7A", line: "#E4EAEE" };

const esc = (s: any) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const hrs = (s: number) => (s / 3600).toFixed(2);
const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const monthName = (m: string) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
const lastDay = (m: string) => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)).toISOString().slice(0, 10);
const short = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
/** The month before this one, as YYYY-MM. */
export const previousMonth = (m: string) => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7) - 2, 15)).toISOString().slice(0, 7);

export function validMonth(m: any): string {
  if (typeof m !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw new Fail(400, "Choose a month.");
  return m;
}

/** One client's finished time for a month, with everything the report shows. */
async function gather(db: Db, clientId: number, month: string) {
  const client = await db.one("select id, name from clients where id=?", clientId);
  if (!client) throw new Fail(404, "Client not found.");
  const from = `${month}-01`, to = lastDay(month);
  const entries = await db.rows(
    `select e.id, e.user_id, e.day, e.start, e."end", e.description, e.billable, e.requester, e.area, e.project_id,
       u.name person, p.name project,
       coalesce((select string_agg(t.name, ', ' order by t.name) from entry_tags x join tags t on t.id=x.tag_id where x.entry_id=e.id),'') tags
     from entries e join projects p on p.id=e.project_id join users u on u.id=e.user_id
     where p.client_id=? and e."end" is not null and e.day between ? and ? order by e.start`, clientId, from, to);
  // monthly retainers still show with no time, so the client sees the whole allocation
  const projects = await db.rows(
    `select id, name, estimate_hours, estimate_monthly from projects where client_id=? and
       (id = any(?::int[]) or (active=1 and estimate_monthly=1 and estimate_hours>0))`, clientId, [...new Set(entries.map((e) => e.project_id))]);
  // each entry's amount at the rate its person had on its day
  const history = new Map<number, any[]>();
  for (const r of await db.rows("select user_id, from_day, billable from rate_history where user_id = any(?::int[]) order by from_day",
    [...new Set(entries.map((e) => e.user_id))])) history.set(r.user_id, [...(history.get(r.user_id) || []), r]);
  for (const e of entries) {
    e.seconds = Math.max(0, e.end - e.start);
    let rate = 0;
    for (const r of history.get(e.user_id) || []) if (r.from_day <= e.day) rate = r.billable || 0;
    e.amount = e.billable ? Math.round((e.seconds / 3600) * rate * 100) / 100 : 0;
  }
  const logo = (await db.one("select data from client_logos where client_id=?", clientId))?.data as string | undefined;
  return { client, from, to, entries, projects, logo };
}

const total = (list: any[]) => list.reduce((n, e) => n + e.seconds, 0);
const money = (list: any[]) => list.reduce((n, e) => n + e.amount, 0);

/** The report as an email: subject, HTML, a plain-text version, and the logo as an inline picture when there is one. */
export async function buildReport(db: Db, clientId: number, month: string, o: ReportOptions) {
  const { client, from, to, entries, projects, logo } = await gather(db, clientId, month);
  const rows = projects.map((p) => ({ p, list: entries.filter((e) => e.project_id === p.id) })).sort((a, b) => total(b.list) - total(a.list));
  const groupBy = (key: string) => [...entries.reduce((m, e) => m.set(e[key] || "Not set", (m.get(e[key] || "Not set") || 0) + e.seconds), new Map<string, number>())]
    .sort((a, b) => b[1] - a[1]);
  // Mail programs show pictures sent with the email (not data links); an SVG logo is left out, as most do not show it.
  const picture = logo && /^data:image\/(png|jpeg|gif|webp);base64,/.exec(logo);
  const attachments = picture ? [{ filename: `logo.${picture[1] === "jpeg" ? "jpg" : picture[1]}`, content: logo!.split(",")[1], content_id: "clientlogo" }] : [];

  const th = (s: string, right = false) => `<th style="text-align:${right ? "right" : "left"};color:${BRAND.graphite};font-weight:500;font-size:11px;text-transform:uppercase;letter-spacing:.3px;padding:6px 8px;border-bottom:1px solid #d5dde2">${esc(s)}</th>`;
  const td = (s: string, right = false, bold = false) => `<td style="padding:6px 8px;border-bottom:1px solid #eef1f3;font-size:13px;${right ? "text-align:right;white-space:nowrap;" : ""}${bold ? "font-weight:600;" : ""}">${s}</td>`;
  const h3 = (s: string) => `<h3 style="font-family:Poppins,Arial,sans-serif;font-size:15px;font-weight:600;margin:22px 0 8px;color:${BRAND.slate};border-bottom:2px solid ${BRAND.teal};padding-bottom:4px;display:inline-block">${esc(s)}</h3>`;
  const table = (head: string, body: string) => `<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">${head}${body}</table>`;
  const stat = (label: string, value: string) => `<td style="background:${BRAND.smoke};border-top:3px solid ${BRAND.teal};padding:10px 14px;width:25%">
    <div style="color:${BRAND.graphite};font-size:11px;text-transform:uppercase;letter-spacing:.4px">${esc(label)}</div>
    <div style="font-family:Poppins,Arial,sans-serif;font-size:22px;font-weight:600;color:${BRAND.slate}">${esc(value)}</div></td>`;
  const grouped = (key: string, title: string, head: string) => {
    const list = groupBy(key);
    return list.length ? h3(title) + table(`<tr>${th(head)}${th("Hours", true)}</tr>`, list.map(([n, s]) => `<tr>${td(esc(n))}${td(hrs(s), true)}</tr>`).join("")) : "";
  };
  const billable = total(entries.filter((e) => e.billable));
  const projectRows = rows.map(({ p, list }) => {
    const h = total(list) / 3600, a = p.estimate_monthly ? p.estimate_hours : null;
    return `<tr>${td(esc(p.name))}${td(h.toFixed(2), true)}${td(a ? a.toFixed(2) : "-", true)}${td(a ? `${Math.round((h / a) * 100)}%` : "-", true)}${td(a ? (a - h).toFixed(2) : "-", true)}${o.amounts ? td(usd(money(list)), true) : ""}</tr>`;
  }).join("") + `<tr>${td("Total", false, true)}${td(hrs(total(entries)), true, true)}${td("")}${td("")}${td("")}${o.amounts ? td(usd(money(entries)), true, true) : ""}</tr>`;
  const entryRows = entries.map((e) => `<tr>${td(short(e.day))}${o.names ? td(esc(e.person)) : ""}${td(esc(e.description || "(no description)"))}${td(esc(e.project))}${td(hrs(e.seconds), true)}</tr>`).join("");
  const prepared = new Date().toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });

  const html = `<!DOCTYPE html><html><body style="margin:0;padding:24px 12px;background:${BRAND.smoke};font-family:Inter,'Open Sans',Arial,sans-serif;color:${BRAND.slate}">
<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table width="680" cellpadding="0" cellspacing="0" style="max-width:680px;width:100%;background:#fff;border:1px solid ${BRAND.line}">
<tr><td style="background:${BRAND.slate};padding:16px 28px">
  <table width="100%" cellpadding="0" cellspacing="0"><tr>
    <td style="font-family:Poppins,Arial,sans-serif;font-weight:700;font-size:18px;color:#fff;border-left:4px solid ${BRAND.teal};padding-left:10px">AmplifyOps</td>
    <td align="right" style="color:${BRAND.smoke};font-size:13px">Monthly time report</td></tr></table></td></tr>
<tr><td style="padding:24px 28px 28px">
  <table width="100%" cellpadding="0" cellspacing="0"><tr>
    <td><h1 style="font-family:Poppins,Arial,sans-serif;font-weight:700;font-size:26px;margin:0;color:${BRAND.slate}">${esc(client.name)}</h1>
      <div style="color:${BRAND.graphite};margin:4px 0 18px;font-size:14px">${esc(monthName(month))} (${short(from)} to ${short(to)})</div></td>
    ${attachments.length ? `<td align="right" valign="top"><img src="cid:clientlogo" alt="${esc(client.name)}" style="max-height:56px;max-width:180px"></td>` : ""}
  </tr></table>
  <table width="100%" cellpadding="0" cellspacing="6" style="border-collapse:separate"><tr>
    ${stat("Total hours", hrs(total(entries)))}${stat("Billable hours", hrs(billable))}${stat("Projects", String(rows.filter((r) => r.list.length).length))}${o.amounts ? stat("Amount", usd(money(entries))) : ""}
  </tr></table>
  ${h3("By project")}${table(`<tr>${th("Project")}${th("Hours", true)}${th("Monthly allocation", true)}${th("Used", true)}${th("Remaining", true)}${o.amounts ? th("Amount", true) : ""}</tr>`, projectRows)}
  ${grouped("area", "By Delivery Area", "Delivery Area")}${grouped("requester", "By Requester", "Requester")}${grouped("tags", "By type of work", "Tags")}
  ${o.entries && entries.length ? h3("Entries") + table(`<tr>${th("Date")}${o.names ? th("Team member") : ""}${th("Description")}${th("Project")}${th("Hours", true)}</tr>`, entryRows) : ""}
  ${entries.length ? "" : `<p style="color:${BRAND.graphite}">No time was logged for this client this month.</p>`}
  <div style="margin-top:24px;color:${BRAND.graphite};font-size:11px;border-top:1px solid #eef1f3;padding-top:10px">Prepared by AmplifyOps on ${esc(prepared)}</div>
</td></tr></table></td></tr></table></body></html>`;

  const text = [`${client.name}: time report for ${monthName(month)}`, "",
    `Total hours: ${hrs(total(entries))}`, `Billable hours: ${hrs(billable)}`, ...(o.amounts ? [`Amount: ${usd(money(entries))}`] : []), "",
    ...rows.map(({ p, list }) => `${p.name}: ${hrs(total(list))}h${p.estimate_monthly && p.estimate_hours ? ` of ${p.estimate_hours}h` : ""}`),
    "", `Prepared by AmplifyOps on ${prepared}`].join("\n");
  return { subject: `${client.name}: time report for ${monthName(month)}`, html, text, attachments, client: client.name, hours: total(entries) };
}

// ---------- schedules ----------
const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
export function recipientList(v: any): string[] {
  const list = [...new Set(String(v ?? "").split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean))];
  if (list.length > 10) throw new Fail(400, "Up to 10 email addresses per client.");
  const bad = list.find((s) => !EMAIL.test(s));
  if (bad) throw new Fail(400, `That is not an email address: ${bad}`);
  return list;
}

export async function schedules(db: Db) {
  return (await db.rows("select * from client_report_schedules order by client_id")).map((s) => ({ ...s, recipients: s.recipients ? s.recipients.split(",") : [] }));
}

export async function saveSchedule(db: Db, user: any, clientId: number, body: any) {
  if (!(await db.one("select 1 from clients where id=?", clientId))) throw new Fail(404, "Client not found.");
  const was = await db.one("select * from client_report_schedules where client_id=?", clientId);
  const pick = (k: string, fallback: number) => (k in body ? (body[k] ? 1 : 0) : (was?.[k] ?? fallback));
  const recipients = "recipients" in body ? recipientList(body.recipients) : (was?.recipients ? was.recipients.split(",") : []);
  const active = pick("active", 0), review = pick("review", 1);
  // amounts are money: only someone with rate access may switch them on or off
  let amounts = was?.amounts ?? 0;
  if ("amounts" in body && (body.amounts ? 1 : 0) !== amounts) {
    if (!user.can_rates) throw new Fail(403, "Only people with rate access can add amounts to a client report.");
    amounts = body.amounts ? 1 : 0;
  }
  if (active && !review && !recipients.length) throw new Fail(400, "Add the client's email address, or send to the admins for review.");
  await db.run(`insert into client_report_schedules(client_id,active,recipients,review,entries,names,amounts) values(?,?,?,?,?,?,?)
    on conflict(client_id) do update set active=excluded.active, recipients=excluded.recipients, review=excluded.review,
      entries=excluded.entries, names=excluded.names, amounts=excluded.amounts`,
    clientId, active, recipients.join(","), review, pick("entries", 1), pick("names", 1), amounts);
}
