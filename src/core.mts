// Amplify Time back end for Netlify. The same rules as server.py (the local Python build), on Postgres.
// Who is calling is decided outside this file (Netlify Identity in production) and passed in as an email.
import { strToU8, zipSync } from "fflate";
import pg from "pg";
import * as clock from "./clockify.mts";
import * as hub from "./hubspot.mts";
import * as notify from "./notify.mts";
import * as reports from "./reports.mts";
import * as planning from "./planning.mts";
import * as backup from "./backup.mts";
import * as jobs from "./jobs.mts";

pg.types.setTypeParser(20, Number); // bigint columns (clock times) come back as numbers

export const LOCK_DAYS = 10;
export const ROUND_SECONDS = 15 * 60;

export class Fail extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
class Skip extends Error {} // an import row that cannot be read
const bad = () => new Fail(400, "Some details are missing or invalid.");

/** One request's database connection. SQL is written with ? and numbered here. */
export class Db {
  client: any;
  constructor(client: any) {
    this.client = client;
  }
  async run(text: string, ...args: any[]) {
    let n = 0;
    return this.client.query(text.replace(/\?/g, () => `$${++n}`), args);
  }
  async rows(text: string, ...args: any[]): Promise<any[]> {
    return (await this.run(text, ...args)).rows;
  }
  async one(text: string, ...args: any[]): Promise<any> {
    return (await this.rows(text, ...args))[0];
  }
  async insert(text: string, ...args: any[]): Promise<number> {
    return (await this.one(`${text} returning id`, ...args)).id;
  }
}

// ---------- small helpers ----------
const pad = (n: number) => String(n).padStart(2, "0");
const now = () => Math.floor(Date.now() / 1000);
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const thisMonth = () => new Date().toISOString().slice(0, 7);
const hms = (s: number) => `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
const flag = (v: any) => (v ? 1 : 0);
const has = (body: any, key: string) => Object.prototype.hasOwnProperty.call(body, key);

function int(v: any): number {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\s*-?\d+\s*$/.test(v) ? Number(v) : NaN;
  if (!Number.isSafeInteger(n)) throw bad();
  return n;
}
function list(v: any): any[] {
  if (!Array.isArray(v)) throw bad();
  return v;
}
function validDay(day: any): string {
  // a real calendar day: 2026-02-30 is refused (JavaScript would quietly read it as March 2)
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw bad();
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== day) throw bad();
  return day;
}
export function addDays(day: string, n: number) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return isoDay(d);
}
export function localDay(ts: number, tz: number) {
  return isoDay(new Date((ts + tz * 60) * 1000));
}
/** Weeks run Sunday to Saturday, as in Clockify. */
export function weekOf(day: string) {
  return addDays(validDay(day), -new Date(`${day}T00:00:00Z`).getUTCDay());
}
export const isAdmin = (u: any) => u.role === "owner" || u.role === "admin";
export function needAdmin(u: any) {
  if (!isAdmin(u)) throw new Fail(403, "Only owners and admins can do that.");
}
/** The people a manager manages, as SQL taking the manager's id twice: picked one by one, or in a group they manage. */
const MANAGED = `select user_id from team_managers where manager_id=?
  union select m.user_id from group_members m join group_managers g on g.group_id=m.group_id where g.user_id=? and m.user_id<>g.user_id`;
async function teamOf(db: Db, user: any): Promise<Set<number>> {
  return new Set((await db.rows(MANAGED, user.id, user.id)).map((r) => r.user_id));
}
async function managedProjects(db: Db, user: any): Promise<Set<number>> {
  return new Set((await db.rows("select project_id from project_managers where user_id=?", user.id)).map((r) => r.project_id));
}
function number(v: any) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (typeof v === "boolean" || !(Number.isFinite(n) && n >= 0)) throw new Fail(400, "Enter a number of zero or more.");
  return n;
}
function requiredName(body: any) {
  const name = String(body.name ?? "").trim().slice(0, 200);
  if (!name) throw new Fail(400, "Name is required.");
  return name;
}
/** Audit log: who did what, and whose time or account it touched. Never holds rates or amounts. */
export async function log(db: Db, user: any, what: string, about: number | null = null) {
  await db.run("insert into audit(at,user_id,about_id,what) values(?,?,?,?)", now(), user.id, about, what.slice(0, 500));
}

/** Refuse changes to submitted or approved weeks, and (for members) to old entries.
 *  `running`: a timer still running may always be stopped or deleted by its owner, however long ago it started. */
async function checkOpen(db: Db, user: any, ownerId: number, day: string, status?: string, running = false) {
  if (status === undefined) {
    status = (await db.one("select status from weeks where user_id=? and week=?", ownerId, weekOf(day)))?.status;
  }
  if (status === "submitted" || status === "approved") {
    throw new Fail(409, `That week is ${status}. It has to be withdrawn or rejected before editing.`);
  }
  // Server clock minus the widest timezone, so a forged offset cannot buy extra days.
  const oldest = addDays(isoDay(new Date(Date.now() - 12 * 3600e3)), -LOCK_DAYS);
  if (!isAdmin(user) && !running && day < oldest) throw new Fail(409, `Entries older than ${LOCK_DAYS} days are locked. Ask an admin.`);
}

async function visibleProjects(db: Db, user: any) {
  return db.rows(
    `select p.*, c.name client from projects p join clients c on c.id=p.client_id
     where (?::boolean or p.private=0
            or exists(select 1 from project_members m where m.project_id=p.id and m.user_id=?)
            or exists(select 1 from project_managers g where g.project_id=p.id and g.user_id=?))
     order by c.name, p.name`,
    isAdmin(user), user.id, user.id);
}

function seconds(entry: any, rounding: boolean) {
  const length = Math.max(0, (entry.end ?? now()) - entry.start);
  return rounding ? Math.ceil(length / ROUND_SECONDS) * ROUND_SECONDS : length;
}

/** Entries the signed-in user may see: their own, plus their team's and their managed projects'. */
async function fetchEntries(db: Db, user: any, q: any) {
  const where = ["e.day>=?", "e.day<=?"];
  const args: any[] = [q.from || "0000", q.to || "9999"];
  if (!isAdmin(user)) {
    where.push(`(e.user_id=? or e.user_id in (${MANAGED})
      or e.project_id in (select project_id from project_managers where user_id=?))`);
    args.push(user.id, user.id, user.id, user.id);
  }
  if (q.group) {
    where.push("e.user_id in (select user_id from group_members where group_id=?)");
    args.push(int(q.group));
  }
  for (const [key, column] of [["user", "e.user_id"], ["project", "e.project_id"], ["client", "p.client_id"]]) {
    if (q[key]) {
      where.push(`${column}=?`);
      args.push(int(q[key]));
    }
  }
  if (q.tag) {
    where.push("exists(select 1 from entry_tags t where t.entry_id=e.id and t.tag_id=?)");
    args.push(int(q.tag));
  }
  if (q.billable === "yes" || q.billable === "no") {
    where.push("e.billable=?");
    args.push(q.billable === "yes" ? 1 : 0);
  }
  if (q.q) {
    where.push("e.description ilike ? escape '\\'");
    args.push(`%${String(q.q).replace(/[\\%_]/g, "\\$&")}%`);
  }
  const found = await db.rows(
    `select e.*, u.name "user", u.email, p.name project, p.color, p.client_id, c.name client, k.name task
     from entries e join users u on u.id=e.user_id left join projects p on p.id=e.project_id
     left join clients c on c.id=p.client_id left join tasks k on k.id=e.task_id
     where ${where.join(" and ")} order by e.start desc, e.id desc`,
    ...args);
  const tags = new Map<number, any[]>();
  if (found.length) {
    const linked = await db.rows(
      `select x.entry_id, t.id, t.name from entry_tags x join tags t on t.id=x.tag_id
       where x.entry_id = any(?::int[]) order by t.name`,
      found.map((e) => e.id));
    for (const t of linked) tags.set(t.entry_id, [...(tags.get(t.entry_id) || []), t]);
  }
  // Each person's rates over time, oldest first: an entry uses the last one that started on or before its day.
  const rates = new Map<number, any[]>();
  if (user.can_rates) {
    for (const r of await db.rows("select * from rate_history order by user_id, from_day")) rates.set(r.user_id, [...(rates.get(r.user_id) || []), r]);
  }
  const rateOn = (id: number, day: string) => {
    const list = rates.get(id) || [];
    let found: any = {};
    for (const r of list) if (r.from_day <= day) found = r;
    return found;
  };
  for (const e of found) {
    const mine = tags.get(e.id) || [];
    e.tag_ids = mine.map((t) => t.id);
    e.tags = mine.map((t) => t.name);
    e.seconds = seconds(e, q.round === "1");
    if (!isAdmin(user) && e.user_id !== user.id) e.email = ""; // managers see names, not addresses
    if (user.can_rates) { // money fields do not exist at all for anyone else
      const r = rateOn(e.user_id, e.day);
      const hours = e.seconds / 3600;
      e.billable_rate = r.billable || 0;
      e.cost_rate = r.cost || 0;
      e.amount = e.billable ? Math.round(hours * (r.billable || 0) * 100) / 100 : 0;
      e.cost = Math.round(hours * (r.cost || 0) * 100) / 100;
    }
  }
  return found;
}

async function entryText(db: Db, e: any) {
  const project = await db.one("select name from projects where id=?", e.project_id);
  return `${e.day} · ${project ? project.name : "no project"} · ${hms(e.end - e.start)}`
    + `${e.billable ? "" : " · non-billable"} · "${e.description.slice(0, 80)}"`;
}

// While Clockify is the master, an entry that came from it is changed there, never here, or the next sync would
// quietly undo the change. After the switch to Amplify Time, every entry can be changed here.
async function clockifyLocked(db: Db, entry: any) {
  if (!entry?.clockify_id) return;
  if (await clock.clockifyIsMaster(db)) {
    throw new Fail(409, "This entry comes from Clockify, which is the master for now. Change it in Clockify; it updates here within the hour.");
  }
}

async function saveEntry(db: Db, user: any, body: any, entryId: number | null = null) {
  let old: any = null;
  if (entryId) {
    old = await db.one("select * from entries where id=?", entryId);
    if (!old || (old.user_id !== user.id && !isAdmin(user))) throw new Fail(404, "Entry not found.");
    await clockifyLocked(db, old);
    await checkOpen(db, user, old.user_id, old.day, undefined, old.end === null);
  }
  const owner = old ? old.user_id : user.id;
  const start = int(body.start);
  const tz = int(body.tz ?? 0);
  const end = body.end === null || body.end === undefined ? null : int(body.end);
  if (!(tz >= -720 && tz <= 840)) throw new Fail(400, "Bad timezone.");
  if (end !== null && !(end - start > 0 && end - start <= 24 * 3600)) {
    if (old?.end === null && end - start > 24 * 3600) {
      throw new Fail(400, "This timer ran for more than 24 hours. Change its start time to when you really began, or delete it.");
    }
    throw new Fail(400, "End must be after start, and within 24 hours.");
  }
  if (start > now() + 86400) throw new Fail(400, "Start is in the future.");
  if (start < 0) throw bad();
  const day = localDay(start, tz);
  // a forgotten timer can be stopped, or its start moved later, even once its day is past the lock
  await checkOpen(db, user, owner, day, undefined, old?.end === null && start >= old.start);

  const description = String(body.description ?? "").trim().slice(0, 500);
  const projectId = body.project_id ? int(body.project_id) : null;
  const taskId = body.task_id ? int(body.task_id) : null;
  const tagIds = [...new Set(list(body.tag_ids ?? []).map(int))].sort((a, b) => a - b);
  if (projectId && !(await db.one(
    `select 1 from projects p where p.id=? and p.active=1 and (?::boolean or p.private=0
       or exists(select 1 from project_members m where m.project_id=p.id and m.user_id=?)
       or exists(select 1 from project_managers g where g.project_id=p.id and g.user_id=?))`,
    projectId, isAdmin(user), user.id, user.id))) {
    // an existing entry may keep an archived project
    if (!(old && old.project_id === projectId)) throw new Fail(403, "You do not have access to that project.");
  }
  if (taskId && !(await db.one("select 1 from tasks where id=? and project_id=?", taskId, projectId))) {
    throw new Fail(400, "That task belongs to another project.");
  }
  if (end === null) {
    if (await db.one('select 1 from entries where user_id=? and "end" is null and id is distinct from ?', owner, entryId)) {
      throw new Fail(409, "A timer is already running.");
    }
  } else if (!(description && projectId && tagIds.length)) { // a running timer may be filled in before stopping
    throw new Fail(400, "Description, project and at least one tag are required.");
  }

  const values = [description, projectId, taskId, flag(body.billable ?? true), start, end, tz, day,
    String(body.requester ?? "").slice(0, 200), String(body.area ?? "").slice(0, 200)];
  if (entryId) {
    await db.run(
      `update entries set description=?,project_id=?,task_id=?,billable=?,start=?,"end"=?,tz=?,day=?,requester=?,area=?
       where id=?`, ...values, entryId);
    await db.run("delete from entry_tags where entry_id=?", entryId);
  } else {
    entryId = await db.insert(
      `insert into entries(description,project_id,task_id,billable,start,"end",tz,day,requester,area,user_id)
       values(?,?,?,?,?,?,?,?,?,?,?)`, ...values, owner);
  }
  if (tagIds.length) await db.run("insert into entry_tags select ?, unnest(?::int[])", entryId, tagIds);
  if (old && old.end && end) { // changes to finished time; starting and stopping a timer is not logged
    const before = await entryText(db, old);
    const after = await entryText(db, await db.one("select * from entries where id=?", entryId));
    if (before !== after) await log(db, user, `Edited entry: ${before}  →  ${after}`, owner);
  }
  return { id: entryId };
}

// ---------- exports ----------
/** Header and one row per entry, with the same column names and date formats as Clockify's Detailed
 *  export. Numbers stay numbers. Rate and amount columns exist only for people with rate access. */
async function exportRows(db: Db, found: any[], money: boolean): Promise<[string[], any[][]]> {
  const clock = (ts: number | null, tz: number) => {
    if (ts === null) return ["", ""];
    const d = new Date((ts + tz * 60) * 1000);
    const h = d.getUTCHours();
    return [`${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}/${d.getUTCFullYear()}`,
      `${pad(h % 12 || 12)}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} ${h < 12 ? "AM" : "PM"}`];
  };
  const groups = new Map<number, string[]>();
  for (const g of await db.rows(
    "select m.user_id, g.name from group_members m join groups_ g on g.id=m.group_id order by g.name")) {
    groups.set(g.user_id, [...(groups.get(g.user_id) || []), g.name]);
  }
  const head = ["Project", "Client", "Description", "Task", "User", "Group", "Email", "Tags", "Billable",
    "Start Date", "Start Time", "End Date", "End Time", "Duration (h)", "Duration (decimal)",
    ...(money ? ["Billable Rate (USD)", "Billable Amount (USD)", "Cost Rate (USD)", "Cost Amount (USD)"] : []),
    "ONE | Requester", "ONE | Delivery Area",
    // Permanent IDs from this app's database (and Clockify's own entry ID), after Clockify's columns so its layout is kept.
    "Entry ID", "Clockify ID", "User ID", "Project ID", "Client ID", "Task ID", "Tag IDs"];
  const id = (v: any) => (v === null || v === undefined ? "" : String(v)); // text, so a CSV shows 12, not 12.00
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const lines = found.map((e) => [ // newest first, as Clockify does
    e.project, e.client, e.description, e.task, e.user, (groups.get(e.user_id) || []).join(", "), e.email,
    e.tags.join(", "), e.billable ? "Yes" : "No", ...clock(e.start, e.tz), ...clock(e.end, e.tz),
    hms(e.seconds), round2(e.seconds / 3600),
    ...(money ? [e.billable_rate, e.amount, e.cost_rate, e.cost].map((v) => round2(Number(v))) : []),
    e.requester, e.area,
    id(e.id), id(e.clockify_id), id(e.user_id), id(e.project_id), id(e.client_id), id(e.task_id), (e.tag_ids || []).join(", ")]);
  return [head, lines];
}

/** The Detailed CSV. It can be imported back, and sheets built on Clockify's file keep working. */
function csvText(head: string[], lines: any[][]) {
  const cell = (v: any) => {
    if (typeof v === "number") return v.toFixed(2);
    let s = v === null || v === undefined ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // stop spreadsheet formulas hiding in typed text
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  // the marker makes Excel read accents correctly
  return "﻿" + [head, ...lines].map((line) => line.map(cell).join(",") + "\r\n").join("");
}

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN_NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const DOC_RELS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_RELS = "http://schemas.openxmlformats.org/package/2006/relationships";
const SHEET_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml";
// style 1 = bold (header row), style 2 = number with two decimals
const STYLES = `<styleSheet ${MAIN_NS}>`
  + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>'
  + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
  + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
  + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
  + '<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
  + '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>'
  + '<xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>';
const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** An Excel workbook from [[sheet name, rows]]. The first row of each sheet is a bold, frozen header.
 *  Text is stored as text, so nothing typed into an entry can run as a formula. */
export function xlsx(sheets: [string, any[][]][]): Uint8Array {
  const letters = (col: number) => { // 0 -> A, 26 -> AA
    let out = "";
    for (col += 1; col; col = Math.floor((col - 1) / 26)) out = String.fromCharCode(65 + ((col - 1) % 26)) + out;
    return out;
  };
  const cell = (col: number, row: number, v: any) => {
    const at = `${letters(col)}${row}`;
    if (typeof v === "number" && Number.isFinite(v)) return `<c r="${at}" s="2"><v>${v}</v></c>`;
    // eslint-disable-next-line no-control-regex
    const text = xmlEscape(String(v ?? "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f￾￿]/g, "").slice(0, 32000));
    return `<c r="${at}" t="inlineStr"${row === 1 ? ' s="1"' : ""}><is><t xml:space="preserve">${text}</t></is></c>`;
  };
  const files: Record<string, Uint8Array> = {};
  const names: string[] = [], links: string[] = [], types: string[] = [];
  sheets.forEach(([title, lines], i) => {
    const n = i + 1;
    names.push(`<sheet name="${xmlEscape(title.replace(/[[\]:*?/\\]/g, " ").slice(0, 31))}" sheetId="${n}" r:id="rId${n}"/>`);
    links.push(`<Relationship Id="rId${n}" Type="${DOC_RELS}/worksheet" Target="worksheets/sheet${n}.xml"/>`);
    types.push(`<Override PartName="/xl/worksheets/sheet${n}.xml" ContentType="${SHEET_TYPE}.worksheet+xml"/>`);
    const wide: number[] = [];
    for (const line of lines) line.forEach((v, c) => { wide[c] = Math.min(60, Math.max(wide[c] || 8, String(v ?? "").length + 2)); });
    const cols = wide.map((w, c) => `<col min="${c + 1}" max="${c + 1}" width="${w || 8}" customWidth="1"/>`).join("");
    const body = lines.map((line, r) => `<row r="${r + 1}">${line.map((v, c) => cell(c, r + 1, v)).join("")}</row>`).join("");
    files[`xl/worksheets/sheet${n}.xml`] = strToU8(`${XML_HEAD}<worksheet ${MAIN_NS}><sheetViews><sheetView workbookViewId="0">`
      + '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
      + `${cols ? `<cols>${cols}</cols>` : ""}<sheetData>${body}</sheetData></worksheet>`);
  });
  files["[Content_Types].xml"] = strToU8(`${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + `<Override PartName="/xl/workbook.xml" ContentType="${SHEET_TYPE}.sheet.main+xml"/>`
    + `<Override PartName="/xl/styles.xml" ContentType="${SHEET_TYPE}.styles+xml"/>${types.join("")}</Types>`);
  files["_rels/.rels"] = strToU8(`${XML_HEAD}<Relationships xmlns="${PKG_RELS}">`
    + `<Relationship Id="rId1" Type="${DOC_RELS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  files["xl/workbook.xml"] = strToU8(`${XML_HEAD}<workbook ${MAIN_NS} xmlns:r="${DOC_RELS}"><sheets>${names.join("")}</sheets></workbook>`);
  files["xl/_rels/workbook.xml.rels"] = strToU8(`${XML_HEAD}<Relationships xmlns="${PKG_RELS}">${links.join("")}`
    + `<Relationship Id="rId${sheets.length + 1}" Type="${DOC_RELS}/styles" Target="styles.xml"/></Relationships>`);
  files["xl/styles.xml"] = strToU8(XML_HEAD + STYLES);
  return zipSync(files);
}

/** Rows the browser worked out (summary, allocation) for the workbook: plain text and numbers only. */
function sheetRows(value: any): any[][] {
  if (!Array.isArray(value) || value.length > 5000) throw new Fail(400, "Too many rows to export.");
  for (const line of value) {
    if (!Array.isArray(line) || line.length > 20 || !line.every((v) => typeof v === "string" || typeof v === "number")) throw bad();
  }
  return value;
}

/** Summary (as grouped on screen), allocation when shown, and every entry, in one workbook. */
async function excelExport(db: Db, user: any, q: any, body: any) {
  const sheets: [string, any[][]][] = [];
  for (const [name, key] of [["Summary", "summary"], ["Allocation", "allocation"]]) {
    if (Array.isArray(body[key]) ? body[key].length : body[key]) sheets.push([name, sheetRows(body[key])]);
  }
  const [head, lines] = await exportRows(db, await fetchEntries(db, user, q), !!user.can_rates);
  return xlsx([...sheets, ["Detailed", [head, ...lines]]]);
}

// ---------- weeks, people, projects ----------
async function changeWeek(db: Db, user: any, body: any) {
  const action = body.action;
  const week = weekOf(validDay(body.week));
  const target = int(body.user_id || user.id);
  const status = (await db.one("select status from weeks where user_id=? and week=?", target, week))?.status ?? "open";
  if (await clock.clockifyIsMaster(db)) { // while Clockify is the master, its approvals are copied here every hour
    throw new Fail(409, "Approvals happen in Clockify for now. Submit and approve there; the status shows here within the hour.");
  }
  let next: string;
  if (action === "submit" || action === "withdraw") {
    if (target !== user.id) throw new Fail(403, "You can only submit or withdraw your own week.");
    const allowed = action === "submit" ? ["open", "rejected"] : ["submitted"];
    if (!allowed.includes(status)) throw new Fail(409, `This week is ${status}.`);
    if (action === "submit") {
      const span = "from entries where user_id=? and day between ? and ?";
      const args = [target, week, addDays(week, 6)];
      if (!(await db.one(`select 1 ${span}`, ...args))) throw new Fail(400, "There is no time in that week.");
      if (await db.one(`select 1 ${span} and "end" is null`, ...args)) throw new Fail(409, "Stop the running timer first.");
    }
    next = action === "submit" ? "submitted" : "open";
  } else if (action === "approve" || action === "reject") {
    const team = await teamOf(db, user);
    team.delete(user.id);
    if (!isAdmin(user) && !team.has(target)) throw new Fail(403, "Only admins and that person's team manager can do that.");
    if (status !== "submitted" && !(action === "reject" && status === "approved")) throw new Fail(409, `This week is ${status}.`);
    next = action === "approve" ? "approved" : "rejected";
  } else {
    throw new Fail(400, "Unknown action.");
  }
  await setWeek(db, target, week, next, user.id);
  await log(db, user, `Week of ${week}: ${action} (now ${next})`, target);
  if (next === "approved" || next === "rejected") await notify.weekDecided(db, target, week, next, user);
  return { status: next };
}
async function setWeek(db: Db, userId: number, week: string, status: string, by: number) {
  await db.run(
    `insert into weeks(user_id,week,status,decided_by) values(?,?,?,?)
     on conflict(user_id,week) do update set status=excluded.status, decided_by=excluded.decided_by`,
    userId, week, status, by);
}

async function saveUser(db: Db, user: any, method: string, ident: number | null, body: any) {
  needAdmin(user);
  const owner = user.role === "owner";
  if (method === "POST") {
    const role = body.role ?? "member";
    if (role !== "admin" && role !== "member") throw new Fail(400, "New people can be a member or an admin.");
    const name = requiredName(body);
    const email = String(body.email ?? "").trim().toLowerCase();
    if (!email.includes("@")) throw new Fail(400, "A valid email is required.");
    const id = await db.insert("insert into users(name,email,role) values(?,?,?)", name, email, role);
    await log(db, user, `Added person as ${role}`, id);
    return { id };
  }
  const target = await db.one("select * from users where id=?", ident);
  if (!target) throw new Fail(404, "Person not found.");
  const role = body.role ?? target.role;
  const active = flag(body.active ?? target.active);
  const canRates = flag(body.can_rates ?? target.can_rates);
  // As in Clockify: the owner and admins manage everyone except the owner. Seeing rates is the owner's to give.
  if (!owner && target.role === "owner") throw new Fail(403, "Only the owner can change the owner.");
  if (!owner && canRates !== target.can_rates) throw new Fail(403, "Only the owner can change rate access.");
  if (target.id === user.id && (role !== target.role || active !== target.active)) {
    throw new Fail(400, "You cannot change your own role or deactivate yourself.");
  }
  if (!["owner", "admin", "member"].includes(role) || (target.role === "owner") !== (role === "owner")) {
    throw new Fail(400, "The owner role cannot be given or removed.");
  }
  if (role === "owner" && !(active && canRates)) throw new Fail(400, "The owner stays active, with rate access.");
  await db.run("update users set role=?,active=?,can_rates=? where id=?", role, active, canRates, ident);
  const changes = [
    [target.role, role, `role ${target.role} → ${role}`],
    [target.active, active, active ? "reactivated" : "deactivated"],
    [target.can_rates, canRates, canRates ? "rate access given" : "rate access removed"],
  ].filter(([was, is]) => was !== is).map(([, , text]) => text);
  if (changes.length) await log(db, user, `Changed person: ${changes.join(", ")}`, ident);
  return {};
}

async function replaceLinks(db: Db, table: string, key: string, other: string, ident: number, values: any) {
  await db.run(`delete from ${table} where ${key}=?`, ident);
  const ids = [...new Set(list(values).map(int))];
  if (ids.length) await db.run(`insert into ${table}(${key},${other}) select ?, unnest(?::int[])`, ident, ids);
}

async function saveProject(db: Db, user: any, ident: number | null, body: any) {
  if (!isAdmin(user)) {
    if (ident === null || !(await managedProjects(db, user)).has(ident)) {
      throw new Fail(403, "Only admins and this project's manager can change it.");
    }
    const current = await db.one("select * from projects where id=?", ident);
    // a project manager cannot move the project to another client or change who manages it
    body = { ...body, client_id: current.client_id };
    delete body.manager_ids;
  }
  const values = [requiredName(body), int(body.client_id), String(body.color ?? "#03a9f4").slice(0, 7),
    flag(body.private), number(body.estimate_hours), flag(body.estimate_monthly), flag(body.custom_fields),
    flag(body.active ?? true)];
  await log(db, user, `${ident === null ? "Added" : "Changed"} project "${values[0]}"`);
  if (ident === null) {
    ident = await db.insert(
      `insert into projects(name,client_id,color,private,estimate_hours,estimate_monthly,custom_fields,active)
       values(?,?,?,?,?,?,?,?)`, ...values);
  } else {
    await db.run(
      `update projects set name=?,client_id=?,color=?,private=?,estimate_hours=?,estimate_monthly=?,custom_fields=?,active=?
       where id=?`, ...values, ident);
  }
  if (has(body, "member_ids")) await replaceLinks(db, "project_members", "project_id", "user_id", ident, body.member_ids);
  if (has(body, "manager_ids")) await replaceLinks(db, "project_managers", "project_id", "user_id", ident, body.manager_ids);
  return { id: ident };
}

// ---------- Clockify import ----------
/** Split CSV text into rows of cells (quotes, doubled quotes and line breaks inside quotes all handled). */
export function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      if (row.length > 1 || row[0] !== "") out.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  row.push(cell);
  if (row.length > 1 || row[0] !== "") out.push(row);
  return out;
}

/** A date and a clock time as typed in the file, as if they were UTC. The caller shifts it to the real zone. */
function readWhen(day: string, clock: string, dayFirst: boolean): number {
  day = day.trim();
  clock = clock.trim();
  let y = 0, m = 0, d = 0;
  let got = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(day);
  if (got) [y, m, d] = [+got[1], +got[2], +got[3]];
  else if ((got = /^(\d{1,2})[/.](\d{1,2})[/.](\d{4})$/.exec(day))) {
    [y, m, d] = dayFirst ? [+got[3], +got[2], +got[1]] : [+got[3], +got[1], +got[2]];
  }
  const time = /^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([AP]M))?$/i.exec(clock);
  if (!got || !time) throw new Skip("unreadable date or time");
  let h = +time[1];
  if (time[4]) {
    if (h < 1 || h > 12) throw new Skip("unreadable date or time");
    h = (h % 12) + (time[4].toUpperCase() === "PM" ? 12 : 0);
  }
  const ms = Date.UTC(y, m - 1, d, h, +time[2], +(time[3] || 0));
  const back = new Date(ms);
  if (h > 23 || +time[2] > 59 || +(time[3] || 0) > 59 || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) {
    throw new Skip("unreadable date or time");
  }
  return ms;
}

/** Bring in a Clockify Detailed CSV. Nothing is kept unless body.commit is true.
 *  Clock times in the file are read in the importing person's timezone (body.zone, sent by the browser). */
// Writes many rows in a few statements (500 rows each). Returns the new ids, in the order the rows were given,
// when the ending asks for them.
export async function bulk(db: Db, head: string, rows: any[][], ending = ""): Promise<number[]> {
  const ids: number[] = [];
  for (let at = 0; at < rows.length; at += 500) {
    const part = rows.slice(at, at + 500);
    const marks = part.map((r) => `(${r.map(() => "?").join(",")})`).join(",");
    const out = await db.rows(`${head} values ${marks} ${ending}`, ...part.flat());
    for (const r of out) ids.push(r.id);
  }
  return ids;
}

async function importCsv(db: Db, user: any, body: any) {
  needAdmin(user);
  const zone = String(body.zone || "UTC");
  let clockIn: Intl.DateTimeFormat;
  try {
    clockIn = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit",
      day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    throw new Fail(400, "Unknown timezone.");
  }
  const offset = (ms: number) => { // minutes east of UTC in that zone at that moment
    const p: any = Object.fromEntries(clockIn.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
    return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ms) / 60000;
  };
  const toUtc = (wall: number) => { // the second look copes with days when the clocks change
    const first = wall - offset(wall) * 60000;
    return wall - offset(first) * 60000;
  };

  const table = parseCsv(String(body.csv ?? "").replace(/^﻿+/, ""));
  const fields = table.shift() || [];
  const headers = new Map(fields.map((h, i) => [h.trim().toLowerCase(), i]));
  const missing = ["project", "description", "start date", "start time", "end date", "end time"].filter((h) => !headers.has(h));
  if (missing.length || !(headers.has("email") || headers.has("user"))) {
    throw new Fail(400, `This does not look like a Detailed export. Missing: ${(missing.length ? missing : ["user or email"]).join(", ")}`);
  }
  const column = (line: string[], name: string) => (headers.has(name) ? line[headers.get(name)!] || "" : "").trim();
  const custom = (line: string[], word: string) => {
    for (const [key, i] of headers) if (key.includes(word)) return (line[i] || "").trim().slice(0, 200);
    return "";
  };
  const lower = async (sql: string) => new Map((await db.rows(sql)).map((r) => [String(r.name).toLowerCase(), r.id as number]));
  const people = await db.rows("select * from users");
  const byEmail = new Map(people.map((u) => [u.email.toLowerCase(), u.id]));
  const byName = new Map(people.map((u) => [u.name.toLowerCase(), u.id]));
  const projects = await lower("select * from projects");
  const tags = await lower("select * from tags");
  const clients = await lower("select * from clients");
  const groups = await lower("select * from groups_");
  // What is already here, read once: used to spot duplicates and weeks that already had time. Only the file's own
  // dates are read (with a week either side, so every week it touches is whole), not the whole history.
  let lo = Infinity, hi = -Infinity;
  for (const line of table) {
    try {
      const at = toUtc(readWhen(column(line, "start date"), column(line, "start time"), !!body.day_first));
      if (Number.isFinite(at)) [lo, hi] = [Math.min(lo, at), Math.max(hi, at)];
    } catch { /* an unreadable row is reported in the main pass */ }
  }
  const known = new Set<string>(), before = new Map<string, number>();
  const nearby = lo <= hi ? await db.rows('select user_id,start,"end",description,day from entries where day between ? and ?',
    isoDay(new Date(lo - 8 * 86400e3)), isoDay(new Date(hi + 8 * 86400e3))) : [];
  for (const e of nearby) {
    known.add(`${e.user_id}|${e.start}|${e.end}|${e.description}`);
    const key = `${e.user_id}|${weekOf(e.day)}`;
    before.set(key, (before.get(key) || 0) + 1);
  }
  const status = new Map((await db.rows("select * from weeks")).map((w) => [`${w.user_id}|${w.week}`, w.status]));
  const tasks = new Map((await db.rows("select * from tasks")).map((t) => [`${t.project_id}|${t.name}`, t.id]));
  const findOrAdd = async (seen: Map<string, number>, name: string, sql: string, ...more: any[]) => {
    if (!seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), await db.insert(sql, name, ...more));
    return seen.get(name.toLowerCase())!;
  };

  let added = 0, duplicates = 0, secondsAdded = 0;
  const entries: any[][] = [], entryTags: number[][] = [];
  const options = new Map<string, any[]>(), members = new Map<string, any[]>();
  const skipped: Record<string, number> = {}, newProjects: string[] = [], weeks = new Map<string, boolean>();
  for (const line of table) {
    let owner: number, start: number, end: number, tz: number, day: string;
    const description = column(line, "description").slice(0, 500);
    try {
      owner = byEmail.get(column(line, "email").toLowerCase()) || byName.get(column(line, "user").toLowerCase());
      if (!owner) throw new Skip(`unknown person: ${column(line, "email") || column(line, "user")}`);
      const first = toUtc(readWhen(column(line, "start date"), column(line, "start time"), !!body.day_first));
      const last = toUtc(readWhen(column(line, "end date"), column(line, "end time"), !!body.day_first));
      [start, end, tz] = [first / 1000, last / 1000, offset(first)];
      if (!(end - start > 0 && end - start <= 24 * 3600)) throw new Skip("length is zero or over 24 hours");
      // rows added from this same file do not count, so two identical rows both come across
      if (known.has(`${owner}|${start}|${end}|${description}`)) {
        duplicates++;
        continue;
      }
      day = localDay(start, tz);
      await checkOpen(db, user, owner, day, status.get(`${owner}|${weekOf(day)}`) ?? "open");
    } catch (e: any) {
      if (!(e instanceof Skip || e instanceof Fail)) throw e;
      skipped[e.message] = (skipped[e.message] || 0) + 1;
      continue;
    }
    const requester = custom(line, "requester"), area = custom(line, "delivery area");
    let project: number | null = null, task: number | null = null;
    const name = column(line, "project");
    if (name) {
      if (!projects.has(name.toLowerCase())) {
        const client = await findOrAdd(clients, column(line, "client") || "(no client)", "insert into clients(name) values(?)");
        projects.set(name.toLowerCase(), await db.insert(
          "insert into projects(name,client_id,color,custom_fields) values(?,?,?,?)", name, client, "#90a4ae", flag(requester || area)));
        newProjects.push(name);
      }
      project = projects.get(name.toLowerCase())!;
      const taskName = column(line, "task");
      if (taskName) {
        if (!tasks.has(`${project}|${taskName}`)) {
          tasks.set(`${project}|${taskName}`, await db.insert("insert into tasks(project_id,name) values(?,?)", project, taskName));
        }
        task = tasks.get(`${project}|${taskName}`);
      }
    }
    // Rows are gathered here and written together after the loop: one trip to the database per row is too slow when hosted.
    const tagIds: number[] = [];
    for (const tag of new Set(column(line, "tags").split(",").map((t) => t.trim()).filter(Boolean))) {
      tagIds.push(await findOrAdd(tags, tag, "insert into tags(name) values(?)"));
    }
    entries.push([owner, description, project, task, flag(column(line, "billable").toLowerCase() !== "no"), start, end, tz, day, requester, area]);
    entryTags.push(tagIds);
    if (requester) options.set(`requester|${requester}`, ["requester", requester]);
    if (area) options.set(`area|${area}`, ["area", area]);
    for (const group of column(line, "group").split(",").map((g) => g.trim()).filter(Boolean)) {
      const id = await findOrAdd(groups, group, "insert into groups_(name) values(?)");
      members.set(`${id}|${owner}`, [id, owner]);
    }
    const key = `${owner}|${weekOf(day)}`;
    weeks.set(key, (weeks.get(key) ?? true) && column(line, "approval status").toLowerCase() === "approved");
    added++;
    secondsAdded += end - start;
  }
  const ids = await bulk(db, `insert into entries(user_id,description,project_id,task_id,billable,start,"end",tz,day,requester,area)`,
    entries, "returning id");
  await bulk(db, "insert into entry_tags", entryTags.flatMap((tagIds, i) => tagIds.map((tag) => [ids[i], tag])), "on conflict do nothing");
  await bulk(db, "insert into field_options", [...options.values()], "on conflict do nothing");
  await bulk(db, "insert into group_members", [...members.values()], "on conflict do nothing");
  let approved = 0;
  for (const [key, allApproved] of weeks) {
    // a week is only marked approved when every entry in it came from this file and was approved in Clockify
    if (allApproved && !before.get(key)) {
      const [owner, week] = key.split("|");
      await setWeek(db, +owner, week, "approved", user.id);
      approved++;
    }
  }
  const committed = !!body.commit;
  if (committed) await log(db, user, `Imported ${added} entries from a CSV file`);
  return { added, seconds: secondsAdded, duplicates, skipped, committed, new_projects: newProjects, approved_weeks: approved };
}

// ---------- utilization: a team billable target and each person's weekly hours ----------
export async function utilization(db: Db) {
  const saved = (await db.one("select value from settings where key='utilization'"))?.value;
  return { target: 75, hours: 40, weekly: {} as Record<string, number>, ...(saved ? JSON.parse(saved) : {}) };
}

// ---------- reminders: "if these people track less (or more) than X on a daily/weekly/monthly basis, tell someone" ----------
export async function reminders(db: Db): Promise<any[]> {
  const saved = (await db.one("select value from settings where key='reminders'"))?.value;
  try { return saved ? JSON.parse(saved) : []; } catch { return []; }
}
async function saveReminders(db: Db, given: any) {
  if (!Array.isArray(given) || given.length > 50) throw bad();
  const ids = (v: any) => (Array.isArray(v) ? [...new Set(v.map(int))].slice(0, 500) : []);
  const pick = (v: any, allowed: string[]) => { if (!allowed.includes(v)) throw bad(); return v; };
  const clean = given.map((g: any, i: number) => ({
    id: Number.isInteger(g?.id) && g.id > 0 ? g.id : Date.now() + i,
    users: ids(g.users), groups: ids(g.groups), everyone: !!g.everyone,
    compare: pick(g.compare, ["less", "more"]),
    amount: g.amount === "capacity" ? "capacity" : (() => { const n = Number(g.amount); if (!Number.isFinite(n) || n <= 0 || n > 744) throw bad(); return n; })(),
    period: pick(g.period, ["daily", "weekly", "monthly"]),
    to: pick(g.to, ["them", "admins", "managers"]),
    slack: !!g.slack, email: !!g.email, on: g.on !== false,
  }));
  await db.run("insert into settings(key,value) values('reminders',?) on conflict(key) do update set value=excluded.value", JSON.stringify(clean));
  return clean;
}

// ---------- everything the screens need at start ----------
async function bootstrap(db: Db, user: any) {
  const projects = await visibleProjects(db, user);
  const allowed = new Set(projects.map((p) => p.id));
  const team = await teamOf(db, user);
  const managed = await managedProjects(db, user);
  const data: any = {
    me: user,
    projects,
    tags: await db.rows("select * from tags order by name"),
    clients: await db.rows("select * from clients order by name"),
    tasks: (await db.rows("select * from tasks order by name")).filter((t) => allowed.has(t.project_id)),
    weeks: await db.rows(
      `select * from weeks where ?::boolean or user_id=? or user_id in
       (${MANAGED}) order by week desc`, isAdmin(user), user.id, user.id, user.id),
    users: [user],
    options: await db.rows("select * from field_options order by name"),
    archived: await db.rows("select * from archived"),
    team: [...team].sort((a, b) => a - b),
    managed: [...managed].sort((a, b) => a - b),
    reports: (await db.rows("select * from saved_reports where user_id=? or shared=1 order by name", user.id))
      .map((r) => ({ ...r, settings: JSON.parse(r.settings), mine: r.user_id === user.id })),
    groups: [],
    clockify: true, // these two screens exist in this build; each one says whether it is connected
    hubspot: true,
    notify: true, // these screens exist in this build; each says whether it is connected
    clockify_master: await clock.clockifyIsMaster(db), // until the switch, entries from Clockify are read-only here
  };
  let tracked = managed; // projects whose total hours this person may see
  if (isAdmin(user)) {
    data.users = await db.rows("select id,name,email,role,active,can_rates from users order by name");
    data.groups = await db.rows("select * from groups_ order by name");
    data.group_members = await db.rows("select * from group_members");
    data.team_managers = await db.rows("select * from team_managers");
    data.group_managers = await db.rows("select * from group_managers");
    data.reminders = await reminders(db);
    data.managers = await db.rows("select * from project_managers");
    tracked = allowed;
  } else { // members should not learn the whole client list
    const mine = new Set(projects.map((p) => p.client_id));
    data.clients = data.clients.filter((c: any) => mine.has(c.id));
    // people whose time this person can see (the same rule as fetchEntries), without loading the entries themselves
    const seen = new Set([...(await db.rows(
      `select distinct user_id from entries where user_id=? or user_id in (${MANAGED})
       or project_id in (select project_id from project_managers where user_id=?)`, user.id, user.id, user.id, user.id)).map((r) => r.user_id), ...team]);
    // a project manager also needs names to give people access to their project; no emails either way
    data.users.push(...(await db.rows("select id,name,role,active from users order by name"))
      .filter((u) => u.id !== user.id && (seen.has(u.id) || (tracked.size && u.active))));
  }
  if (tracked.size) {
    data.members = (await db.rows("select * from project_members")).filter((m) => tracked.has(m.project_id));
    // tracked time per project, added up by the database: all time, or this month for monthly projects
    data.project_seconds = Object.fromEntries((await db.rows(
      `select e.project_id, sum(greatest(0, coalesce(e."end", ?) - e.start))::float8 s
       from entries e join projects p on p.id=e.project_id
       where e.project_id = any(?::int[]) and (p.estimate_monthly=0 or e.day like ?)
       group by e.project_id`, now(), [...tracked], `${thisMonth()}%`)).map((r) => [r.project_id, r.s]));
  }
  data.utilization = await utilization(db);
  data.time_off = await planning.timeOffVisible(db, user, team, isAdmin(user));
  if (user.can_rates) {
    data.rates = await db.rows("select * from rates");
    data.rate_history = await db.rows("select * from rate_history order by user_id, from_day desc");
    // Each project's billable amount (same period as project_seconds), at the rate each person had on the day.
    // Time is first added up per person and day, then each day finds its rate: the person's latest rate change on or
    // before it, or their current rate if they have no rate history yet.
    data.project_amounts = Object.fromEntries((await db.rows(
      `with days as (
         select e.project_id, e.user_id, e.day, sum(greatest(0, e."end" - e.start))::float8 s
         from entries e join projects p on p.id=e.project_id
         where e.project_id = any(?::int[]) and e.billable=1 and e."end" is not null and (p.estimate_monthly=0 or e.day like ?)
         group by e.project_id, e.user_id, e.day)
       select d.project_id, sum(d.s / 3600 * coalesce(r.billable, 0))::float8 amount
       from days d
       left join lateral (select h.billable from rate_history h
         where h.user_id=d.user_id and h.from_day<=d.day order by h.from_day desc limit 1) rh on true
       left join rates x on x.user_id=d.user_id
       cross join lateral (select case when exists(select 1 from rate_history h where h.user_id=d.user_id)
         then rh.billable else x.billable end billable) r
       group by d.project_id`, [...allowed], `${thisMonth()}%`)).map((r) => [r.project_id, Math.round(r.amount * 100) / 100]));
  }
  data.project_templates = JSON.parse((await db.one("select value from settings where key='project_templates'"))?.value || "[]");
  return data;
}

/** Route one signed-in request. parts is the path after /api. */
async function api(db: Db, user: any, method: string, parts: string[], q: any, body: any): Promise<any> {
  const name = parts[0];
  const ident = parts.length > 1 ? int(parts[1]) : null;
  const route = `${method} ${name}`;

  if (route === "GET bootstrap") return bootstrap(db, user);
  if (route === "GET entries") return fetchEntries(db, user, q);
  if (route === "POST entries") return saveEntry(db, user, body);
  if (route === "PUT entries" && ident) return saveEntry(db, user, body, ident);
  if (route === "DELETE entries") {
    const e = await db.one("select * from entries where id=?", ident);
    if (!e || (e.user_id !== user.id && !isAdmin(user))) throw new Fail(404, "Entry not found.");
    await clockifyLocked(db, e);
    await checkOpen(db, user, e.user_id, e.day, undefined, e.end === null);
    await db.run("delete from entries where id=?", ident);
    await clock.forget(db, e.clockify_id); // after the switch, deleted in Clockify too at the next copy
    if (e.end) await log(db, user, `Deleted entry: ${await entryText(db, e)}`, e.user_id);
    return {};
  }
  if (route === "POST weeks") return changeWeek(db, user, body);
  if (route === "GET weektotals") { // each person's tracked time per week (Sunday start), for the Approvals screen
    const from = weekOf(validDay(q.from)), to = validDay(q.to);
    // only the time this person may see is read: admins everyone, others themselves and their team
    const rows = await db.rows(`select user_id, day, sum(coalesce("end",?)-start)::float8 s from entries
      where day between ? and ? and (?::boolean or user_id=? or user_id in (${MANAGED})) group by user_id, day`,
      now(), from, to, isAdmin(user), user.id, user.id, user.id);
    const out = new Map<string, any>();
    for (const r of rows) {
      const key = `${r.user_id}|${weekOf(r.day)}`;
      const x = out.get(key) || { user_id: r.user_id, week: weekOf(r.day), seconds: 0 };
      x.seconds += r.s;
      out.set(key, x);
    }
    return [...out.values()];
  }
  if (route === "POST remind") { // "Remind to submit" / "Remind to approve" from the Approvals screen
    const team = await teamOf(db, user);
    const users = list(body.user_ids).map(int).filter((id) => isAdmin(user) || team.has(id));
    if (!users.length || (body.kind !== "submit" && body.kind !== "approve")) throw bad();
    const result = await notify.remind(db, user, body.kind, users, list(body.weeks).map((w: any) => weekOf(validDay(w))));
    await log(db, user, `Sent a reminder to ${body.kind} (${users.length} people)`);
    return result;
  }
  if (route === "POST clients" || route === "POST tags") {
    needAdmin(user);
    return { id: await db.insert(`insert into ${name}(name) values(?)`, requiredName(body)) };
  }
  if (route === "POST tasks") {
    const project = int(body.project_id);
    if (!isAdmin(user) && !(await managedProjects(db, user)).has(project)) needAdmin(user);
    return { id: await db.insert("insert into tasks(project_id,name) values(?,?)", project, requiredName(body)) };
  }
  if (method === "PUT" && (name === "clients" || name === "tags") && ident) {
    needAdmin(user);
    if (has(body, "name")) await db.run(`update ${name} set name=? where id=?`, requiredName(body), ident);
    if (has(body, "archived")) {
      await db.run(body.archived ? "insert into archived values(?,?) on conflict do nothing"
        : "delete from archived where kind=? and id=?", name, ident);
    }
    return {};
  }
  // Client logos: anyone may see the logos of clients they can see; only owners and admins change them.
  // Monthly client reports by email (see reports.mts): admins set them up, preview them and send them
  // Time off (Team > Time off): admins add and remove it; everyone sees their own, their team's and holidays
  if (route === "POST timeoff") {
    needAdmin(user);
    const out = await planning.addTimeOff(db, body);
    await log(db, user, `Added time off (${out.kind}): ${out.from} to ${out.to}, ${out.days} workday${out.days === 1 ? "" : "s"}${out.user_id ? "" : ", everyone"}`, out.user_id);
    return out;
  }
  if (route === "DELETE timeoff" && ident) {
    needAdmin(user);
    const gone = await planning.removeTimeOff(db, ident);
    await log(db, user, `Removed time off: ${gone[0].day} to ${gone[gone.length - 1].day}`, gone[0].user_id);
    return {};
  }
  // Planning: planned hours per person, project and week, against tracked time. Admins plan anyone, team managers their people.
  // Everyone may read their own plan (the "My week" panel); ?mine=1 asks for only that.
  if (route === "GET plans") {
    const team = await teamOf(db, user);
    if (q.mine || (!isAdmin(user) && !team.size)) return planning.weekPlan(db, user, new Set(), false, q.week);
    return planning.weekPlan(db, user, team, isAdmin(user), q.week);
  }
  if (route === "PUT plans") {
    if (!isAdmin(user) && !(await teamOf(db, user)).has(Number(body.user_id))) throw new Fail(403, "You can plan only your own people's time.");
    return planning.savePlan(db, body);
  }
  if (route === "POST plans") { // copy last week's plan into this week
    const team = await teamOf(db, user);
    if (!isAdmin(user) && !team.size) throw new Fail(403, "Only admins and team managers plan time.");
    return planning.copyPlans(db, body.week, isAdmin(user) ? null : [...team]);
  }
  if (route === "GET reportschedules") {
    needAdmin(user);
    return reports.schedules(db);
  }
  if (route === "PUT reportschedules" && ident) {
    needAdmin(user);
    await reports.saveSchedule(db, user, ident, body);
    const name = (await db.one("select name from clients where id=?", ident)).name;
    await log(db, user, `Changed the monthly report for client ${name}`);
    return (await reports.schedules(db)).find((s) => s.client_id === ident);
  }
  if (route === "GET reportpreview" && ident) {
    needAdmin(user);
    const s = await db.one("select * from client_report_schedules where client_id=?", ident);
    const r = await reports.buildReport(db, ident, reports.validMonth(q.month),
      { entries: !!(s?.entries ?? 1), names: !!(s?.names ?? 1), amounts: !!s?.amounts && !!user.can_rates });
    // the preview shows the logo from the database; the email carries it as an attached picture
    const logo = (await db.one("select data from client_logos where client_id=?", ident))?.data;
    return { subject: r.subject, html: logo ? r.html.replace('src="cid:clientlogo"', `src="${logo}"`) : r.html };
  }
  if (route === "POST reportsend" && ident) {
    needAdmin(user);
    const month = reports.validMonth(body.month);
    const s = await db.one("select amounts from client_report_schedules where client_id=?", ident);
    if (s?.amounts && !user.can_rates) throw new Fail(403, "This report has amounts: only someone with rate access can send it.");
    const out = await notify.sendClientReport(db, ident, month, body.to === "me" ? user.email : undefined);
    if (out.problems.length) throw new Fail(502, out.problems[0]);
    const name = (await db.one("select name from clients where id=?", ident)).name;
    await log(db, user, `Sent the ${month} report for client ${name} to ${out.to.length} address${out.to.length === 1 ? "" : "es"}`);
    return { to: out.to };
  }
  if (route === "GET logos") {
    if (isAdmin(user)) return db.rows("select client_id, data from client_logos");
    const seen = [...new Set((await visibleProjects(db, user)).map((p: any) => p.client_id))];
    return seen.length ? db.rows("select client_id, data from client_logos where client_id = any(?::int[])", seen) : [];
  }
  if ((route === "PUT logos" || route === "DELETE logos") && ident) {
    needAdmin(user);
    const client = await db.one("select name from clients where id=?", ident);
    if (!client) throw bad();
    if (route === "DELETE logos") {
      await db.run("delete from client_logos where client_id=?", ident);
      await log(db, user, `Removed the logo of client ${client.name}`);
      return {};
    }
    const data = String(body.data || "");
    // pictures only, as base64; an SVG shown through an <img> tag cannot run scripts
    if (!/^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/]+=*$/.test(data)) throw new Fail(400, "Use a PNG, JPG, WebP, GIF or SVG picture.");
    if (data.length > 400_000) throw new Fail(400, "That logo is too large. Use a picture under 300 KB.");
    await db.run("insert into client_logos(client_id,data) values(?,?) on conflict(client_id) do update set data=excluded.data", ident, data);
    await log(db, user, `Changed the logo of client ${client.name}`);
    return {};
  }
  if (route === "PUT utilization") { // team target %, standard weekly hours, and each person's own weekly hours
    needAdmin(user);
    const u = await utilization(db);
    const num = (v: any, max: number) => {
      const n = Number(v);
      if (v === "" || !Number.isFinite(n) || n < 0 || n > max) throw bad();
      return n;
    };
    if (has(body, "target")) u.target = num(body.target, 100);
    if (has(body, "hours")) u.hours = num(body.hours, 80);
    if (has(body, "user_id")) {
      const who = String(int(body.user_id));
      if (body.weekly === null || body.weekly === "") delete u.weekly[who];
      else u.weekly[who] = num(body.weekly, 80);
    }
    await db.run("insert into settings(key,value) values('utilization',?) on conflict(key) do update set value=excluded.value", JSON.stringify(u));
    await log(db, user, "Changed utilization targets", has(body, "user_id") ? int(body.user_id) : null);
    return u;
  }
  if (route === "POST options") {
    needAdmin(user);
    if (body.field !== "requester" && body.field !== "area") throw bad();
    await db.run("insert into field_options values(?,?) on conflict do nothing", body.field, requiredName(body));
    return {};
  }
  if (route === "DELETE options") { // past entries keep their text
    needAdmin(user);
    await db.run("delete from field_options where field=? and name=?", String(body.field ?? ""), String(body.name ?? ""));
    return {};
  }
  if (route === "POST groups") {
    needAdmin(user);
    return { id: await db.insert("insert into groups_(name) values(?)", requiredName(body)) };
  }
  if (route === "PUT groups" && ident) {
    needAdmin(user);
    if (has(body, "name")) await db.run("update groups_ set name=? where id=?", requiredName(body), ident);
    if (has(body, "user_ids")) await replaceLinks(db, "group_members", "group_id", "user_id", ident, body.user_ids);
    if (has(body, "manager_ids")) await replaceLinks(db, "group_managers", "group_id", "user_id", ident, body.manager_ids);
    return {};
  }
  if (route === "DELETE groups" && ident) { // people and their time stay; only the grouping goes
    needAdmin(user);
    await db.run("delete from group_members where group_id=?", ident);
    await db.run("delete from group_managers where group_id=?", ident);
    await db.run("delete from groups_ where id=?", ident);
    return {};
  }
  if (route === "PUT templates") { // projects whose settings, people and tasks new projects can start from
    needAdmin(user);
    const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(int))].slice(0, 100) : null;
    if (!ids) throw bad();
    await db.run("insert into settings(key,value) values('project_templates',?) on conflict(key) do update set value=excluded.value", JSON.stringify(ids));
    return ids;
  }
  if (route === "PUT reminders") {
    needAdmin(user);
    return saveReminders(db, body.reminders);
  }
  if (route === "PUT team" && ident) {
    needAdmin(user);
    await replaceLinks(db, "team_managers", "manager_id", "user_id", ident, list(body.user_ids).filter((v) => int(v) !== ident));
    return {};
  }
  if (route === "POST reports") { // a saved report is only a set of filters; what it shows still follows permissions
    const settings = body.settings;
    if (!settings || typeof settings !== "object" || Array.isArray(settings) || JSON.stringify(settings).length > 2000) throw bad();
    const title = requiredName(body);
    await db.run("delete from saved_reports where user_id=? and name=?", user.id, title);
    return { id: await db.insert("insert into saved_reports(user_id,name,settings,shared) values(?,?,?,?)",
      user.id, title, JSON.stringify(settings), flag(body.shared && isAdmin(user))) };
  }
  if (route === "DELETE reports" && ident) {
    const gone = await db.run("delete from saved_reports where id=? and (user_id=? or (shared=1 and ?::boolean))",
      ident, user.id, isAdmin(user));
    if (!gone.rowCount) throw new Fail(404, "Saved report not found.");
    return {};
  }
  if (route === "POST import") return importCsv(db, user, body);
  if (route === "GET audit") {
    needAdmin(user);
    return db.rows(`select a.id, a.at, a.what, u.name who, o.name about from audit a join users u on u.id=a.user_id
                    left join users o on o.id=a.about_id order by a.id desc limit 1000`);
  }
  if (name === "clockify") { // two-way sync while the team uses both; see clockify.mts
    needAdmin(user);
    if (route === "GET clockify") return clock.status(db);
    if (route === "PUT clockify" && (has(body, "key") || has(body, "workspace"))) {
      await clock.saveKey(db, body.key, body.workspace);
      await log(db, user, has(body, "key") ? (body.key ? "Saved a Clockify API key" : "Removed the Clockify API key") : "Chose the Clockify workspace");
      return {}; // the key itself is never written to the log or sent back
    }
    if (route === "PUT clockify" && has(body, "mode")) { // the switch: who is the master
      const r = await clock.setMode(db, body.mode, !!body.force);
      await log(db, user, r.mode === "app" ? "Made Amplify Time the master; Clockify is now kept as a copy" : "Went back to Clockify as the master");
      return r;
    }
    if (route === "PUT clockify") return clock.setPush(db, body.push);
    if (route === "POST clockify" && body.check) return clock.compareCheck(db, body.days); // side-by-side check, changes nothing
    if (route === "POST clockify" && body.remove_extra) { // entries here that the last sync found nowhere in Clockify
      const n = await clock.removeExtra(db);
      await log(db, user, `Removed ${n} entries that are not in Clockify`);
      return { removed: n };
    }
    if (route === "POST clockify" && (await clock.mode(db)) === "app") {
      const r = await clock.mirror(db, body.days);
      await log(db, user, `Copy to Clockify: ${r.sent} sent, ${r.updated} updated, ${r.removed} deleted, ${r.pulled} brought in`);
      return r;
    }
    if (route === "POST clockify") {
      const r = await clock.sync(db, body.days, !!body.push);
      await log(db, user, `Clockify sync: ${r.pulled} brought in, ${r.matched} matched, ${r.updated} updated, ${r.removed} removed, ${r.sent} sent`);
      return r;
    }
  }
  if (name === "notify") { // Slack and email notifications; see notify.mts
    needAdmin(user);
    if (route === "GET notify") {
      const last = (await db.one("select value from settings where key='backup_last'"))?.value;
      return { ...(await notify.status(db)), jobs: await jobs.jobsStatus(db), backup: last ? JSON.parse(last) : null,
        backup_to: (await db.rows("select name from users where active=1 and role<>'member' and can_rates=1 order by name")).map((u) => u.name) };
    }
    if (route === "POST notify" && body.backup) { // "Email a backup now": the nightly job, run by hand
      if (!user.can_rates) throw new Fail(403, "Only admins with rate access can send a backup.");
      const r = await backup.emailBackup(db);
      await log(db, user, "Emailed a backup");
      return r;
    }
    if (route === "PUT notify") {
      await notify.save(db, body);
      await log(db, user, "Changed notification settings");
      return {};
    }
    if (route === "POST notify") return body.run ? notify.run(db) : notify.test(db, user);
  }
  if (name === "hubspot") { // hours go out to HubSpot Service records; see hubspot.mts
    needAdmin(user);
    if (route === "GET hubspot") return hub.status(db);
    if (route === "PUT hubspot" && ident) return hub.link(db, ident, body.service_id);
    if (route === "PUT hubspot" && has(body, "key")) {
      await hub.saveKey(db, body.key);
      await log(db, user, body.key ? "Saved a HubSpot access token" : "Removed the HubSpot access token");
      return {};
    }
    if (route === "POST hubspot") {
      const result = await hub.sync(db);
      await log(db, user, `Sent hours to HubSpot for ${result.services} services`);
      return result;
    }
  }
  if (route === "POST projects") return saveProject(db, user, null, body);
  if (route === "PUT projects" && ident) return saveProject(db, user, ident, body);
  if (route === "POST users" || (route === "PUT users" && ident)) return saveUser(db, user, method, ident, body);
  if ((route === "PUT rates" || route === "DELETE rates") && ident) {
    if (!user.can_rates) throw new Fail(403, "You do not have access to rates.");
    if (!(await db.one("select 1 from users where id=?", ident))) throw new Fail(404, "Person not found.");
    // `from`: the first day the rate applies ("all" = all time, replacing every earlier rate). Default: today,
    // or all time when the person has no rate yet, so past amounts never change by surprise.
    const any = await db.one("select 1 from rate_history where user_id=?", ident);
    const raw = String(body.from ?? (route === "DELETE rates" ? "" : any ? localDay(now(), int(body.tz ?? 0)) : "all"));
    const from = raw === "all" ? "2000-01-01" : raw;
    try { validDay(from); } catch { throw new Fail(400, "Choose the date the rate starts."); }
    if (route === "DELETE rates") {
      await db.run("delete from rate_history where user_id=? and from_day=?", ident, from);
      await log(db, user, `Removed a rate that started ${from}`, ident);
    } else {
      if (raw === "all") await db.run("delete from rate_history where user_id=?", ident);
      await db.run(`insert into rate_history(user_id,from_day,billable,cost) values(?,?,?,?)
        on conflict(user_id,from_day) do update set billable=excluded.billable, cost=excluded.cost`,
        ident, from, number(body.billable), number(body.cost));
      await log(db, user, raw === "all" ? "Changed rates: for all time" : `Changed rates: from ${from}`, ident); // never the amounts
    }
    // `rates` keeps the rate in use today, for the Team screen.
    const current = await db.one("select * from rate_history where user_id=? and from_day<=? order by from_day desc limit 1", ident, localDay(now(), 0))
      ?? await db.one("select * from rate_history where user_id=? order by from_day limit 1", ident);
    if (current) {
      await db.run(`insert into rates(user_id,billable,cost) values(?,?,?)
        on conflict(user_id) do update set billable=excluded.billable, cost=excluded.cost`, ident, current.billable, current.cost);
    } else await db.run("delete from rates where user_id=?", ident);
    return {};
  }
  throw new Fail(404, "Not found.");
}

const SAFE = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const json = (status: number, payload: any) => Response.json(payload, { status, headers: SAFE });

/** Answer one /api request. `email` is the verified address of whoever is signed in, or null.
 *  Every change in a request is one transaction: all of it saves, or none of it. */
export async function handleRequest(pool: any, req: Request, email: string | null): Promise<Response> {
  let client: any = null;
  try {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) throw new Fail(404, "Not found.");
    const parts = url.pathname.slice(5).split("/");
    const q = Object.fromEntries(url.searchParams);
    let body: any = {};
    if (req.method !== "GET") {
      // Browsers will not let another website send this header, so a request carrying it came from our own pages.
      if (req.headers.get("x-app") !== "1") throw new Fail(403, "Missing app header.");
      const text = await req.text();
      const limit = parts[0] === "import" ? 5_000_000 : parts[0] === "export.xlsx" ? 1_000_000 : parts[0] === "logos" ? 450_000 : 100_000;
      if (new TextEncoder().encode(text).length > limit) throw new Fail(413, "Too large.");
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        throw bad();
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Fail(400, "Bad request.");
    }
    if (!email) throw new Fail(401, "Sign in first.");
    client = await pool.connect();
    await client.query("begin");
    const db = new Db(client);
    const user = await db.one("select * from users where lower(email)=? and active=1", email.toLowerCase());
    if (!user) throw new Fail(403, "This Google account is not on the team. Ask an admin to add you.", "not_member");
    if (!user.last_seen || user.last_seen < now() - 3600) await db.run("update users set last_seen=? where id=?", now(), user.id); // for the switch-over checklist

    const span = ["from", "to"].map((k) => String(q[k] ?? "").replace(/[^\d-]/g, "").slice(0, 10)).join("_");
    let response: Response;
    let keep = true;
    if (parts[0] === "export.xlsx" && parts.length === 1 && req.method === "POST") {
      response = new Response(await excelExport(db, user, q, body), { headers: { ...SAFE,
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="Time_Report_${span}.xlsx"` } });
    } else if (parts[0] === "invoice.csv" && parts.length === 1 && req.method === "GET") {
      // month-end lines ready for invoicing: money, so only for people with rate access
      if (!user.can_rates) throw new Fail(403, "You do not have access to rates.");
      const lines = await planning.invoiceLines(db, String(q.month ?? ""));
      const head = ["Client", "Project", "Type", "Hours", "Billable hours", "Billable amount", "Monthly allocation", "Hours over allocation",
        "Amount over allocation", "Client ID", "Project ID"];
      response = new Response(csvText(head, lines.map((l) => [l.client, l.project, l.type, l.hours, l.billable_hours, l.amount,
        l.allocation ?? "", l.over_hours, l.over_amount, String(l.client_id), String(l.project_id)])), { headers: { ...SAFE,
        "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="Invoice_lines_${String(q.month).replace(/[^\d-]/g, "")}.csv"` } });
    } else if (parts[0] === "backup.json.gz" && parts.length === 1 && req.method === "GET") {
      // everything, rates included, so only admins with rate access
      if (user.role === "member" || !user.can_rates) throw new Fail(403, "Only admins with rate access can download a backup.");
      const file = backup.pack(await backup.dump(db));
      await log(db, user, "Downloaded a backup");
      response = new Response(file, { headers: { ...SAFE, "Content-Type": "application/gzip",
        "Content-Disposition": `attachment; filename="amplify-time-backup-${new Date().toISOString().slice(0, 10)}.json.gz"` } });
    } else if (parts[0] === "export.csv" && parts.length === 1 && req.method === "GET") {
      const [head, lines] = await exportRows(db, await fetchEntries(db, user, q), !!user.can_rates);
      response = new Response(csvText(head, lines), { headers: { ...SAFE, "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="Time_Report_Detailed_${span}.csv"` } });
    } else {
      const result = await api(db, user, req.method, parts, q, body);
      keep = !(parts[0] === "import" && !result.committed); // an import preview saves nothing
      response = json(200, result);
    }
    await client.query(keep ? "commit" : "rollback");
    return response;
  } catch (e: any) {
    if (client) await client.query("rollback").catch(() => {});
    if (e instanceof Fail) return json(e.status, { error: e.message, ...(e.code ? { code: e.code } : {}) });
    const code = String(e?.code ?? "");
    if (e?.constraint === "entries_one_running") return json(409, { error: "A timer is already running." });
    if (code.startsWith("23")) return json(409, { error: "That already exists, or refers to something that does not." });
    if (code.startsWith("22")) return json(400, { error: "Some details are missing or invalid." });
    console.error(e);
    return json(500, { error: "Something went wrong. Nothing was saved." });
  } finally {
    if (client) client.release();
  }
}
