// Keeps Amplify Time and Clockify in step while the team uses both, and handles the move off Clockify.
//   Until the switch (see "moving off Clockify" at the end), Clockify is the master:
//   Pull: Clockify is the master. Its finished entries are copied here, and its edits and deletions are repeated here,
//         so the two match one for one. A change made here to an entry that came from Clockify is overwritten.
//   Push: new finished entries made here are copied to Clockify (only when an admin switches that on).
// Each entry remembers its unique Clockify id, so nothing is ever copied twice.
// The key is pasted in on the Clockify screen and kept in the database (or set as CLOCKIFY_API_KEY on Netlify).
// It is never sent back to the browser: the screen only learns its last four characters.
import { addDays, bulk, Fail, localDay, reminders, weekOf, type Db } from "./core.mts";
import { weekDecided } from "./notify.mts";

const PUSH_LIMIT = 40; // per run, so one run always finishes in time; the next run sends the rest
// Tests swap these for a pretend Clockify.
let saved = { key: "", workspace: "" }; // read from the database at the start of each request that needs it
export const clockify = {
  key: () => saved.key || process.env.CLOCKIFY_API_KEY || "",
  workspace: () => saved.workspace || process.env.CLOCKIFY_WORKSPACE_ID || "",
  fetch: (url: string, init: RequestInit) => fetch(url, init),
};

async function call(method: string, path: string, body?: any): Promise<any> {
  let res: Response;
  try {
    res = await clockify.fetch(`https://api.clockify.me/api/v1${path}`, {
      method,
      headers: { "X-Api-Key": clockify.key(), "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Fail(502, "Could not reach Clockify. Try again in a minute.");
  }
  if (res.ok) return res.json();
  const said = String((await res.json().catch(() => ({})))?.message ?? "").slice(0, 300);
  if (res.status === 401) throw new Fail(502, "Clockify did not accept the key. Check it and paste it in again.");
  if (res.status === 403) throw new Fail(502, `The Clockify key is not allowed to do this. It must belong to a workspace admin. ${said}`);
  throw new Fail(502, `Clockify refused (${res.status}): ${said}`);
}
async function pages(path: string, size = 500, most = 20): Promise<any[]> {
  const all: any[] = [];
  for (let page = 1; page <= most; page++) {
    const part = await call("GET", `${path}${path.includes("?") ? "&" : "?"}page-size=${size}&page=${page}`);
    all.push(...part);
    if (part.length < size) break;
  }
  return all;
}
async function workspaceId(): Promise<string> {
  if (clockify.workspace()) return clockify.workspace();
  const all = await call("GET", "/workspaces");
  if (all.length === 1) return all[0].id;
  throw new Fail(400, all.length ? `This Clockify key can see ${all.length} workspaces (${all.map((w: any) => w.name).join(", ").slice(0, 200)}). `
    + "Choose one on the Clockify screen." : "This Clockify key cannot see any workspace.");
}
// Minutes east of UTC in a named timezone at that moment (0 when the zone is unknown).
function offsetAt(zone: string, ms: number): number {
  try {
    const p: any = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric",
      month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
    return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ms) / 60000;
  } catch {
    return 0;
  }
}
const lower = (s: any) => String(s ?? "").trim().toLowerCase();
const setting = async (db: Db, key: string) => (await db.one("select value from settings where key=?", key))?.value;
const save = (db: Db, key: string, value: string) =>
  db.run("insert into settings(key,value) values(?,?) on conflict(key) do update set value=excluded.value", key, value);

export async function load(db: Db) {
  saved = { key: (await setting(db, "clockify_key")) ?? "", workspace: (await setting(db, "clockify_workspace")) ?? "" };
}
/** Saves the key an admin pasted in, after checking Clockify accepts it. An empty key disconnects. */
export async function saveKey(db: Db, key: any, workspace: any) {
  const before = saved;
  if (key !== undefined) {
    key = String(key ?? "").trim();
    if (key.length > 200 || /\s/.test(key)) throw new Fail(400, "That does not look like a Clockify API key.");
    saved = { key, workspace: "" };
    try {
      if (key) await call("GET", "/workspaces"); // refuses a wrong key before it is saved
    } catch (e) {
      saved = before;
      throw e;
    }
    await save(db, "clockify_key", key);
    await save(db, "clockify_workspace", "");
  }
  if (workspace !== undefined) {
    workspace = String(workspace ?? "").trim();
    if (!/^[0-9a-f]{0,40}$/i.test(workspace)) throw new Fail(400, "That is not a Clockify workspace.");
    saved = { ...saved, workspace };
    await save(db, "clockify_workspace", workspace);
  }
  return {};
}

/** What the Clockify screen shows. */
export async function status(db: Db) {
  await load(db);
  const last = await setting(db, "clockify_sync");
  const out: any = { connected: !!clockify.key(), hint: clockify.key().slice(-4), from_app: !!saved.key,
    push: (await setting(db, "clockify_push")) === "on", last: last ? JSON.parse(last) : null, workspaces: [], workspace: clockify.workspace(), error: "",
    linked: (await db.one("select count(*)::int n from entries where clockify_id is not null")).n, extra: [],
    mode: await mode(db), switched_at: Number((await setting(db, "clockify_switched_at")) ?? 0) || null,
    check: JSON.parse((await setting(db, "clockify_check")) ?? "null"), checklist: await checklist(db) };
  const ids = out.last?.extra ?? [];
  if (ids.length) {
    out.extra = await db.rows(`select e.id,e.day,e.start,e."end",e.description,u.name person,p.name project
      from entries e join users u on u.id=e.user_id left join projects p on p.id=e.project_id
      where e.id = any(?::int[]) and e.clockify_id is null order by e.start desc`, ids);
  }
  if (out.connected) {
    try {
      out.workspaces = (await call("GET", "/workspaces")).map((w: any) => ({ id: w.id, name: w.name }));
    } catch (e: any) {
      if (!(e instanceof Fail)) throw e;
      out.error = e.message;
    }
  }
  return out;
}
export async function setPush(db: Db, on: any) {
  await save(db, "clockify_push", on ? "on" : "off");
  return {};
}

/** Deletes the entries the last sync found here but nowhere in Clockify (still unlinked). Returns how many. */
export async function removeExtra(db: Db) {
  const last = await setting(db, "clockify_sync");
  const result = last ? JSON.parse(last) : null;
  const ids: number[] = result?.extra ?? [];
  if (!ids.length) return 0;
  const gone = await db.rows(`delete from entries where id = any(?::int[]) and clockify_id is null returning id`, ids);
  await save(db, "clockify_sync", JSON.stringify({ ...result, extra: [] }));
  return gone.length;
}

// ---------- shared by the sync (Clockify the master) and the copy (Amplify Time the master) ----------
/** The people here and their Clockify accounts, matched by email. */
async function peopleIn(db: Db, ws: string) {
  const mine = new Map((await db.rows("select id,email from users")).map((u) => [lower(u.email), u.id as number]));
  const theirs = (await pages(`/workspaces/${ws}/users`, 200)).filter((u: any) => mine.has(lower(u.email)));
  return { mine, theirs };
}
/** Each matched person's Clockify entries starting from `from`, with project, task and tag names. */
function entriesOf(ws: string, theirs: any[], from: Date): Promise<any[][]> {
  return Promise.all(theirs.map((u: any) =>
    pages(`/workspaces/${ws}/user/${u.id}/time-entries?start=${encodeURIComponent(from.toISOString())}&hydrated=true`, 500, 10)));
}
async function tagsOfEntries(db: Db, ids: number[]) {
  const out = new Map<number, string[]>();
  if (!ids.length) return out;
  for (const r of await db.rows("select x.entry_id, t.name from entry_tags x join tags t on t.id=x.tag_id where x.entry_id = any(?::int[])", ids)) {
    out.set(r.entry_id, [...(out.get(r.entry_id) || []), r.name]);
  }
  return out;
}
/** Clockify's ids for the projects, tasks, tags and custom fields these entries (with project and task names) use. */
async function remoteIds(ws: string, list: any[], tagsOf: Map<number, string[]>) {
  const projectIds = new Map((await pages(`/workspaces/${ws}/projects`)).map((p: any) => [lower(p.name), p.id]));
  const tagIds = new Map((await pages(`/workspaces/${ws}/tags`)).map((t: any) => [lower(t.name), t.id]));
  // Clockify's tasks, for the projects that need one (read once per project)
  const taskIds = new Map<string, string>();
  for (const project of new Set(list.filter((e) => e.task && projectIds.has(lower(e.project))).map((e) => lower(e.project)))) {
    for (const t of await pages(`/workspaces/${ws}/projects/${projectIds.get(project)}/tasks`)) taskIds.set(`${project}|${lower(t.name)}`, t.id);
  }
  // Clockify's "… | Requester" and "… | Delivery Area" custom fields (read only when an entry has one to send)
  const fieldIds: { requester?: string; area?: string } = {};
  if (list.some((e) => e.requester || e.area)) {
    const fields = await call("GET", `/workspaces/${ws}/custom-fields`);
    fieldIds.requester = fields.find((f: any) => /requester/i.test(String(f?.name ?? "")))?.id;
    fieldIds.area = fields.find((f: any) => /delivery area/i.test(String(f?.name ?? "")))?.id;
  }
  return { projectIds, tagIds, taskIds, fieldIds, tagsOf };
}
type Remote = Awaited<ReturnType<typeof remoteIds>>;
/** Why Clockify cannot hold this entry as it is here; "" when it can. */
function cannotSend(e: any, r: Remote, userIds: Map<number, string>) {
  if (!userIds.has(e.user_id)) return "person is not in Clockify";
  if (e.project && !r.projectIds.has(lower(e.project))) return `project is not in Clockify: ${e.project}`.slice(0, 120);
  if (e.task && !r.taskIds.has(`${lower(e.project)}|${lower(e.task)}`)) return `task is not in Clockify: ${e.task}`.slice(0, 120);
  const missingTag = (r.tagsOf.get(e.id) || []).find((n) => !r.tagIds.has(lower(n)));
  if (missingTag) return `tag is not in Clockify: ${missingTag}`.slice(0, 120);
  if ((e.requester && !r.fieldIds.requester) || (e.area && !r.fieldIds.area)) return "Requester or Delivery Area field is not in Clockify";
  return "";
}
/** An entry here as Clockify's time entry body (for creating or updating). */
function remoteBody(e: any, r: Remote) {
  return {
    start: new Date(e.start * 1000).toISOString(), end: new Date(e.end * 1000).toISOString(),
    description: e.description, billable: !!e.billable,
    ...(e.project ? { projectId: r.projectIds.get(lower(e.project)) } : {}),
    ...(e.task ? { taskId: r.taskIds.get(`${lower(e.project)}|${lower(e.task)}`) } : {}),
    tagIds: (r.tagsOf.get(e.id) || []).map((n) => r.tagIds.get(lower(n))),
    ...(e.requester || e.area ? { customFields: [
      ...(e.requester ? [{ customFieldId: r.fieldIds.requester, value: e.requester }] : []),
      ...(e.area ? [{ customFieldId: r.fieldIds.area, value: e.area }] : [])] } : {}),
  };
}

/** What one Clockify entry should look like here. Makes the project, task or tags if they are new. */
async function wantedFor(db: Db) {
  const names = async (table: string) => new Map((await db.rows(`select id,name from ${table}`)).map((r) => [lower(r.name), r.id as number]));
  const projects = await names("projects"), tags = await names("tags"), clients = await names("clients");
  const tasks = new Map((await db.rows("select * from tasks")).map((t) => [`${t.project_id}|${t.name}`, t.id]));
  return async (t: any, owner: number, zone: string) => {
    const start = Math.floor(Date.parse(t.timeInterval.start) / 1000), end = Math.floor(Date.parse(t.timeInterval.end) / 1000);
    let project: number | null = null, task: number | null = null;
    const name = String(t.project?.name ?? "").trim();
    if (name) {
      if (!projects.has(lower(name))) {
        const clientName = String(t.project?.clientName || "(no client)").trim();
        if (!clients.has(lower(clientName))) clients.set(lower(clientName), await db.insert("insert into clients(name) values(?)", clientName));
        projects.set(lower(name), await db.insert("insert into projects(name,client_id,color) values(?,?,?)",
          name, clients.get(lower(clientName)), /^#[0-9a-f]{6}$/i.test(t.project?.color ?? "") ? t.project.color : "#90a4ae"));
      }
      project = projects.get(lower(name))!;
      const taskName = String(t.task?.name ?? "").trim();
      if (taskName) {
        if (!tasks.has(`${project}|${taskName}`)) tasks.set(`${project}|${taskName}`, await db.insert("insert into tasks(project_id,name) values(?,?)", project, taskName));
        task = tasks.get(`${project}|${taskName}`);
      }
    }
    const tagIds: number[] = [];
    for (const tag of t.tags ?? []) {
      const tagName = String(tag?.name ?? "").trim();
      if (!tagName) continue;
      if (!tags.has(lower(tagName))) tags.set(lower(tagName), await db.insert("insert into tags(name) values(?)", tagName));
      tagIds.push(tags.get(lower(tagName))!);
    }
    const tz = offsetAt(zone, start * 1000);
    // Clockify custom fields "… | Requester" and "… | Delivery Area". Left as they are when Clockify sends no custom fields.
    const custom = (re: RegExp) => {
      const field = Array.isArray(t.customFieldValues) ? t.customFieldValues.find((c: any) => re.test(String(c?.name ?? ""))) : undefined;
      if (!field) return undefined; // Clockify did not send this field: keep what is here
      const v = field.value;
      return (Array.isArray(v) ? v.join(", ") : String(v ?? "")).trim().slice(0, 200);
    };
    return { owner, start, end, description: String(t.description ?? "").slice(0, 500), project, task, billable: t.billable ? 1 : 0,
      requester: custom(/requester/i), area: custom(/delivery area/i),
      tz, day: localDay(start, tz), tagIds: [...new Set(tagIds)].sort((x, y) => x - y) };
  };
}

/** One sync. `days` back from today; `push` also sends new entries made here to Clockify. `by` is the admin id for notes. */
export async function sync(db: Db, days: number, push: boolean) {
  await load(db);
  if (!clockify.key()) throw new Fail(400, "Clockify is not connected yet.");
  days = Math.min(Math.max(Math.floor(Number(days)) || 45, 1), 400);
  const ws = await workspaceId();
  const from = new Date(Date.now() - days * 86400e3);
  const fromDay = from.toISOString().slice(0, 10);

  const { mine, theirs } = await peopleIn(db, ws);
  const skipped: Record<string, number> = {};
  const skip = (why: string) => { skipped[why] = (skipped[why] || 0) + 1; };

  // ---- pull: Clockify -> here. Clockify is the master: what it holds is what ends up here, one for one. ----
  const since = Math.floor(from.getTime() / 1000);
  const local = await db.rows(
    `select e.id,e.user_id,e.start,e."end",e.description,e.project_id,e.task_id,e.billable,e.clockify_id,e.day,e.requester,e.area,
       coalesce((select string_agg(x.tag_id::text, ',' order by x.tag_id) from entry_tags x where x.entry_id=e.id),'') tags
     from entries e where e."end" is not null and e.start>=?`, since - 86400);
  const linked = new Map(local.filter((e) => e.clockify_id).map((e) => [e.clockify_id, e]));
  const unlinked = new Map<string, any[]>(); // same person, same start and end: the same entry, e.g. from a CSV import
  for (const e of local) {
    if (e.clockify_id) continue;
    const key = `${e.user_id}|${e.start}|${e.end}`;
    unlinked.set(key, [...(unlinked.get(key) || []), e]);
  }
  const wanted = await wantedFor(db);
  // Brings one entry here into line with Clockify. Returns true when something had to change.
  const align = async (row: any, w: any) => {
    const same = row.user_id === w.owner && row.start === w.start && row.end === w.end && row.description === w.description
      && row.project_id === w.project && row.task_id === w.task && row.billable === w.billable && row.tags === w.tagIds.join(",")
      && (w.requester === undefined || (row.requester ?? "") === w.requester) && (w.area === undefined || (row.area ?? "") === w.area);
    if (same) return false;
    await db.run(`update entries set user_id=?,start=?,"end"=?,description=?,project_id=?,task_id=?,billable=?,tz=?,day=?,
      requester=coalesce(?,requester),area=coalesce(?,area) where id=?`,
      w.owner, w.start, w.end, w.description, w.project, w.task, w.billable, w.tz, w.day, w.requester ?? null, w.area ?? null, row.id);
    await db.run("delete from entry_tags where entry_id=?", row.id);
    await bulk(db, "insert into entry_tags", w.tagIds.map((tag: number) => [row.id, tag]), "on conflict do nothing");
    return true;
  };
  const adopt: any[][] = [], fresh: any[][] = [], freshTags: number[][] = [];
  const taken = new Set<number>(), later: any[] = [], theirList: any[] = [];
  const seen = new Set<string>(), matched = new Set(theirs.map((u: any) => mine.get(lower(u.email))));
  let updated = 0, removed = 0;
  const lists = await entriesOf(ws, theirs, from);
  // Linked entries too old to be in what was read above (their start moved in Clockify), fetched in one query
  const unseen = lists.flat().map((t: any) => String(t.id)).filter((id) => !linked.has(id));
  if (unseen.length) {
    for (const e of await db.rows(`select e.id,e.user_id,e.start,e."end",e.description,e.project_id,e.task_id,e.billable,e.requester,e.area,e.clockify_id,
        coalesce((select string_agg(x.tag_id::text, ',' order by x.tag_id) from entry_tags x where x.entry_id=e.id),'') tags
        from entries e where e.clockify_id = any(?::text[])`, unseen)) linked.set(e.clockify_id, e);
  }
  const lengthOf = (t: any) => (Date.parse(t.timeInterval.end) - Date.parse(t.timeInterval.start)) / 1000;
  for (let i = 0; i < theirs.length; i++) {
    const owner = mine.get(lower(theirs[i].email))!;
    const zone = theirs[i].settings?.timeZone || "UTC";
    for (const t of lists[i]) {
      if (!t.timeInterval?.end || seen.has(t.id)) continue; // still running: it comes across once it is stopped
      seen.add(t.id); // even when skipped below, so a linked one is not looked up again as if deleted
      // checked before anything is made for it, so a skipped entry creates no projects, tasks or tags
      if (!(lengthOf(t) > 0 && lengthOf(t) <= 24 * 3600)) { skip("length is zero or over 24 hours"); continue; }
      const w = await wanted(t, owner, zone);
      let row = linked.get(t.id);
      theirList.push(w);
      if (!row) {
        row = unlinked.get(`${owner}|${w.start}|${w.end}`)?.shift();
        if (row) { adopt.push([row.id, t.id]); taken.add(row.id); }
      }
      if (row) { if (await align(row, w)) updated++; continue; }
      later.push([t, w]);
    }
  }
  // Second chance for entries with no exact match, e.g. a CSV-imported entry whose times were changed in Clockify
  // afterwards: same person, same description and a start within 3 hours is the same entry (the closest start wins).
  // A blank description never matches: too many unrelated entries share it.
  const spare = local.filter((e) => !e.clockify_id && !taken.has(e.id));
  const close = (a: number, b: number) => Math.abs(a - b) <= 3 * 3600;
  for (const [t, w] of later) {
    const options = !lower(w.description) ? [] : spare.filter((e) => !taken.has(e.id) && e.user_id === w.owner && close(e.start, w.start)
      && lower(e.description) === lower(w.description));
    const row = options.sort((a, b) => Math.abs(a.start - w.start) - Math.abs(b.start - w.start))[0];
    if (row) {
      taken.add(row.id); adopt.push([row.id, t.id]);
      if (await align(row, w)) updated++;
      continue;
    }
    fresh.push([w.owner, w.description, w.project, w.task, w.billable, w.start, w.end, w.tz, w.day, t.id, w.requester ?? "", w.area ?? ""]);
    freshTags.push(w.tagIds);
  }
  for (let i = 0; i < adopt.length; i += 500) {
    const part = adopt.slice(i, i + 500);
    await db.run(`update entries e set clockify_id=v.cid from (values ${part.map(() => "(?::int,?)").join(",")}) v(id,cid) where e.id=v.id`, ...part.flat());
  }
  const ids = await bulk(db, `insert into entries(user_id,description,project_id,task_id,billable,start,"end",tz,day,clockify_id,requester,area)`, fresh, "returning id");
  await bulk(db, "insert into entry_tags", freshTags.flatMap((list, i) => list.map((tag) => [ids[i], tag])), "on conflict do nothing");
  // Entries here, for people in Clockify, that match nothing in Clockify. An exact copy of a Clockify entry (same person,
  // description and length, starting within an hour of it) is a leftover duplicate and is removed; the rest are listed
  // on the Clockify screen. A blank description is never treated as a copy.
  const extra: number[] = [], copied = new Set<any>();
  for (const e of spare) {
    if (taken.has(e.id) || e.start < since || !matched.has(e.user_id)) continue;
    const twin = lower(e.description) && theirList.find((w) => !copied.has(w) && w.owner === e.user_id && Math.abs(w.start - e.start) <= 3600
      && w.end - w.start === e.end - e.start && lower(w.description) === lower(e.description));
    if (twin) { copied.add(twin); await db.run("delete from entries where id=? and clockify_id is null", e.id); removed++; }
    else extra.push(e.id);
  }
  // Linked entries Clockify no longer lists: each is asked for by its id first, so only a truly deleted one is removed here.
  // Asked five at a time. If Clockify says many are gone at once (a changed workspace or key, or a Clockify fault),
  // nothing is removed: that is far more likely a problem than a mass deletion, and it is reported instead.
  const missing = local.filter((e) => e.clockify_id && e.start >= since && matched.has(e.user_id) && !seen.has(e.clockify_id)).slice(0, 60);
  const answers: any[] = [];
  for (let i = 0; i < missing.length; i += 5) {
    answers.push(...await Promise.all(missing.slice(i, i + 5).map(async (e) => {
      try {
        return await call("GET", `/workspaces/${ws}/time-entries/${e.clockify_id}?hydrated=true`);
      } catch (err: any) {
        if (err instanceof Fail && /\((400|404)\)/.test(err.message)) return null; // gone
        throw err;
      }
    })));
  }
  const gone = missing.filter((_, i) => !answers[i]);
  let held = "";
  if (gone.length > 20) held = `Clockify says ${gone.length} linked entries no longer exist, so none were removed. Check the workspace and key on this screen.`;
  else for (const e of gone) { await db.run("delete from entries where id=?", e.id); removed++; }
  for (let i = 0; i < missing.length; i++) {
    const still = answers[i];
    if (!still?.timeInterval?.end || !(lengthOf(still) > 0 && lengthOf(still) <= 24 * 3600)) continue;
    const who = theirs.find((u: any) => u.id === still.userId);
    if (who && await align(missing[i], await wanted(still, mine.get(lower(who.email))!, who.settings?.timeZone || "UTC"))) updated++;
  }

  // ---- push: here -> Clockify ----
  const waiting = await db.rows(
    `select e.*, p.name project, t.name task from entries e left join projects p on p.id=e.project_id left join tasks t on t.id=e.task_id
     where e.clockify_id is null and e."end" is not null and e.day>=? order by e.start`, fromDay);
  let sent = 0, left = waiting.length, error = "";
  if (push && waiting.length) {
    const userIds = new Map(theirs.map((u: any) => [mine.get(lower(u.email)), u.id]));
    const tagsOf = await tagsOfEntries(db, waiting.map((e) => e.id));
    const r = await remoteIds(ws, waiting, tagsOf);
    // Anything Clockify cannot hold is not sent: the next pull would copy Clockify's version back and lose it here.
    const ready = waiting.filter((e) => { const why = cannotSend(e, r, userIds); if (why) skip(why); return !why; }).slice(0, PUSH_LIMIT);
    for (let i = 0; i < ready.length && !error; i += 5) { // five at a time keeps under Clockify's rate limit
      const tried = await Promise.allSettled(ready.slice(i, i + 5).map(async (e) => {
        const made = await call("POST", `/workspaces/${ws}/user/${userIds.get(e.user_id)}/time-entries`, remoteBody(e, r));
        return [String(made.id), e.id];
      }));
      for (const t of tried) {
        if (t.status === "fulfilled") { await db.run("update entries set clockify_id=? where id=?", ...t.value); sent++; }
        else error = String(t.reason?.message ?? t.reason).slice(0, 300);
      }
      // Saved straight away: an entry that reached Clockify must never be forgotten here, or it would be sent again.
      await db.run("commit");
      await db.run("begin");
    }
    left = (await db.one(`select count(*)::int n from entries where clockify_id is null and "end" is not null and day>=?`, fromDay)).n;
  }
  // ---- approvals: Clockify's weekly approval requests set each week's status here (Clockify is the master) ----
  const approvals = await syncApprovals(db, ws, new Map(theirs.map((u: any) => [u.id, mine.get(lower(u.email))])), from.getTime() - 7 * 86400e3);
  // ---- match check: hours per person per week, here and in Clockify, for whole weeks the sync looked at ----
  const firstWeek = (() => { const w = weekOf(fromDay); return w < fromDay ? new Date(Date.parse(w + "T12:00:00Z") + 7 * 86400e3).toISOString().slice(0, 10) : w; })();
  const tally = new Map<string, { week: string; user_id: number; here: number; theirs: number }>();
  const add = (user_id: number, day: string, secs: number, side: "here" | "theirs") => {
    const week = weekOf(day);
    if (week < firstWeek) return;
    const k = `${week}|${user_id}`;
    if (!tally.has(k)) tally.set(k, { week, user_id, here: 0, theirs: 0 });
    tally.get(k)![side] += secs;
  };
  for (const w of theirList) add(w.owner, w.day, w.end - w.start, "theirs");
  for (const r of await db.rows(`select user_id, day, sum("end"-start)::bigint secs from entries where "end" is not null and day>=? group by user_id, day`, firstWeek)) {
    if (matched.has(r.user_id)) add(r.user_id, r.day, Number(r.secs), "here");
  }
  const nameOf = new Map((await db.rows("select id,name from users")).map((u) => [u.id, u.name]));
  const compare = [...new Set([...tally.values()].map((t) => t.week))].sort().reverse().map((week) => {
    const people = [...tally.values()].filter((t) => t.week === week)
      .map((t) => ({ ...t, name: nameOf.get(t.user_id) || "", diff: t.here - t.theirs })).sort((a, b) => a.name.localeCompare(b.name));
    return { week, here: people.reduce((n, p) => n + p.here, 0), theirs: people.reduce((n, p) => n + p.theirs, 0),
      off: people.filter((p) => Math.abs(p.diff) >= 60) }; // under a minute is rounding, not a difference
  });
  const result = { at: Math.floor(Date.now() / 1000), compare, days, pulled: fresh.length, matched: adopt.length, updated, removed, sent, waiting: left, pushed: push, skipped, error: error || held, extra: extra.slice(0, 300), approvals };
  await save(db, "clockify_sync", JSON.stringify(result));
  return result;
}

// Clockify's approval states, as week statuses here. A withdrawn submission is open again.
const STATES: Record<string, string> = { PENDING: "submitted", APPROVED: "approved", WITHDRAWN_APPROVAL: "rejected", REJECTED: "rejected", WITHDRAWN_SUBMISSION: "open" };
/** Copies Clockify's approval requests for weeks starting on or after `since` to the matching person's week here.
 *  Never throws: problems are reported. */
async function syncApprovals(db: Db, ws: string, people: Map<string, number>, since: number) {
  const out = { pending: 0, approved: 0, rejected: 0, changed: 0, error: "" };
  const startOf = (item: any) => Date.parse((item?.approvalRequest ?? item)?.dateRange?.start ?? (item?.approvalRequest ?? item)?.start ?? "");
  try {
    const latest = new Map<string, { user_id: number; week: string; status: string; at: string }>();
    for (const state of Object.keys(STATES)) {
      const list: any[] = [];
      try { // newest first, so paging stops at the first page that reaches back past the window
        for (let page = 1; page <= 40; page++) {
          const part = await call("GET", `/workspaces/${ws}/approval-requests?status=${state}&sort-column=START&sort-order=DESCENDING&page-size=50&page=${page}`);
          list.push(...part);
          if (part.length < 50 || part.some((x: any) => startOf(x) < since)) break;
        }
      } catch (e: any) {
        if (e instanceof Fail && /\(400\)/.test(e.message)) continue; // a state this Clockify does not filter by
        throw e;
      }
      for (const item of list) {
        const r = item?.approvalRequest ?? item;
        const user = people.get(r?.owner?.userId ?? r?.ownerId ?? r?.userId);
        const start = r?.dateRange?.start ?? r?.start;
        if (!user || !start) continue;
        const ms = Date.parse(start);
        if (Number.isNaN(ms) || ms < since) continue;
        // the week's first day in the person's own timezone (Clockify stores it as a moment in time)
        const day = new Date(ms + offsetAt(r?.owner?.timeZone || "UTC", ms) * 60000 + 3600e3).toISOString().slice(0, 10);
        const week = weekOf(day);
        const status = STATES[r?.status?.state ?? item?.status?.state ?? state] ?? STATES[state];
        const at = String(r?.status?.updatedAt ?? r?.updatedAt ?? "");
        const key = `${user}|${week}`, was = latest.get(key);
        if (!was || at > was.at) latest.set(key, { user_id: user, week, status, at }); // a resubmitted week: the newest request wins
      }
    }
    const here = new Map((await db.rows("select user_id, week, status from weeks")).map((w) => [`${w.user_id}|${w.week}`, w.status]));
    for (const [key, w] of latest) {
      if (w.status === "submitted") out.pending++;
      if (w.status === "approved") out.approved++;
      if (w.status === "rejected") out.rejected++;
      if ((here.get(key) ?? "open") === w.status) continue;
      await db.run(`insert into weeks(user_id,week,status,decided_by) values(?,?,?,null)
        on conflict(user_id,week) do update set status=excluded.status`, w.user_id, w.week, w.status);
      out.changed++;
      // the "week approved / rejected" notice, as when deciding here; only for recent weeks, so a first sync never
      // sends a notice for every old week
      if ((w.status === "approved" || w.status === "rejected") && w.week >= addDays(new Date().toISOString().slice(0, 10), -21)) {
        await weekDecided(db, w.user_id, w.week, w.status, { name: "a manager in Clockify" });
      }
    }
  } catch (e: any) {
    out.error = e instanceof Fail ? e.message : "Could not read approvals from Clockify.";
  }
  return out;
}

// ---------- moving off Clockify ----------
// Until the switch, Clockify is the master (sync above). After it, Amplify Time is the master and Clockify is kept as a
// copy for a few weeks (mirror below): entries made, changed or deleted here are made, changed or deleted there.
// Going back is one switch too. When the copy is no longer needed, removing the key ends it.
export async function mode(db: Db): Promise<"clockify" | "app"> {
  return (await setting(db, "clockify_mode")) === "app" ? "app" : "clockify";
}
/** Clockify is the master while it is connected and the switch has not been made. */
export async function clockifyIsMaster(db: Db) {
  await load(db);
  return !!clockify.key() && (await mode(db)) === "clockify";
}
/** Remembers an entry deleted here, so the copy deletes it in Clockify too. */
export async function forget(db: Db, clockifyId: string | null) {
  if (!clockifyId || (await mode(db)) !== "app") return;
  await db.run("insert into clockify_deleted(clockify_id, at) values(?,?) on conflict do nothing", clockifyId, Math.floor(Date.now() / 1000));
}
/** The hourly job: whichever direction is in force. */
export async function scheduled(db: Db) {
  await load(db);
  if (!clockify.key()) return null;
  if ((await mode(db)) === "app") return mirror(db, 60);
  return sync(db, 60, (await setting(db, "clockify_push")) === "on");
}

/** Makes Amplify Time the master ("app"), or goes back to Clockify ("clockify"). Going back first sends Clockify
 *  everything made, changed or deleted here, and refuses (unless forced) if any of it could not be sent. */
export async function setMode(db: Db, want: any, force = false) {
  await load(db);
  if (!clockify.key()) throw new Fail(400, "Clockify is not connected.");
  if (want === "app") {
    if ((await mode(db)) === "app") return { mode: "app" };
    // Only entries made from now on are sent: older ones here that Clockify lacks (e.g. leftovers of the CSV import) stay put.
    const last = (await db.one("select coalesce(max(id),0)::int n from entries")).n;
    await save(db, "clockify_switch_id", String(last));
    await save(db, "clockify_switched_at", String(Math.floor(Date.now() / 1000)));
    await save(db, "clockify_mode", "app");
    return { mode: "app" };
  }
  if (want !== "clockify") throw new Fail(400, "Choose who is the master.");
  if ((await mode(db)) === "clockify") return { mode: "clockify" };
  const last = await mirror(db, 60);
  const behind = last.waiting + last.deleting;
  if (!force && (last.error || behind)) {
    throw new Fail(409, `${behind ? `${behind} change${behind === 1 ? "" : "s"} made here could not be sent to Clockify yet` : last.error}. `
      + "Going back now would lose them. Fix what the Clockify screen lists and try again, or go back anyway.");
  }
  await save(db, "clockify_mode", "clockify");
  return { mode: "clockify", sent: last.sent };
}

// The fields compared between an entry here (with project and task names) and Clockify's copy of it.
function differences(e: any, tags: string[], t: any): string[] {
  const out: string[] = [];
  const secs = (v: any) => Math.floor(Date.parse(v) / 1000);
  if (secs(t.timeInterval.start) !== e.start || secs(t.timeInterval.end) !== e.end) out.push("time");
  if (String(t.description ?? "") !== String(e.description ?? "")) out.push("description");
  if (lower(t.project?.name) !== lower(e.project)) out.push("project");
  if (lower(t.task?.name) !== lower(e.task)) out.push("task");
  if (!!t.billable !== !!e.billable) out.push("billable");
  const theirTags = (t.tags ?? []).map((x: any) => lower(x?.name)).filter(Boolean).sort().join("|");
  if (theirTags !== tags.map(lower).sort().join("|")) out.push("tags");
  if (Array.isArray(t.customFieldValues)) {
    const field = (re: RegExp) => { const f = t.customFieldValues.find((c: any) => re.test(String(c?.name ?? ""))); return f ? String(Array.isArray(f.value) ? f.value.join(", ") : f.value ?? "").trim() : undefined; };
    const req = field(/requester/i), area = field(/delivery area/i);
    if ((req !== undefined && req !== String(e.requester ?? "")) || (area !== undefined && area !== String(e.area ?? ""))) out.push("custom fields");
  }
  return out;
}
const localEntries = (db: Db, where: string, ...args: any[]) => db.rows(
  `select e.*, p.name project, t.name task from entries e left join projects p on p.id=e.project_id left join tasks t on t.id=e.task_id
   where e."end" is not null and ${where} order by e.start`, ...args);
const finished = (t: any) => {
  if (!t.timeInterval?.end) return false;
  const len = (Date.parse(t.timeInterval.end) - Date.parse(t.timeInterval.start)) / 1000;
  return len > 0 && len <= 24 * 3600;
};

/** One run of the copy to Clockify while Amplify Time is the master:
 *  1. entries deleted here are deleted in Clockify; 2. entries changed here are updated there; 3. entries made here
 *  since the switch are created there; 4. anything still added in Clockify by someone is brought in here. */
export async function mirror(db: Db, days: number) {
  await load(db);
  if (!clockify.key()) throw new Fail(400, "Clockify is not connected yet.");
  days = Math.min(Math.max(Math.floor(Number(days)) || 60, 1), 400);
  const ws = await workspaceId();
  const from = new Date(Date.now() - days * 86400e3), fromDay = from.toISOString().slice(0, 10);
  const switchId = Number((await setting(db, "clockify_switch_id")) ?? 0);
  const skipped: Record<string, number> = {};
  const skip = (why: string) => { skipped[why] = (skipped[why] || 0) + 1; };
  let sent = 0, updated = 0, removed = 0, pulled = 0, error = "";
  const flush = async () => { await db.run("commit"); await db.run("begin"); }; // what reached Clockify is never redone
  const gone = (e: any) => e instanceof Fail && /\((400|404)\)/.test(e.message);

  // 1. deletions made here
  const deleting = (await db.rows("select clockify_id from clockify_deleted order by at limit ?", PUSH_LIMIT)).map((r) => r.clockify_id);
  for (let i = 0; i < deleting.length && !error; i += 5) {
    const tried = await Promise.allSettled(deleting.slice(i, i + 5).map(async (id) => {
      try { await call("DELETE", `/workspaces/${ws}/time-entries/${id}`); } catch (e) { if (!gone(e)) throw e; }
      return id;
    }));
    for (const t of tried) {
      if (t.status === "fulfilled") { await db.run("delete from clockify_deleted where clockify_id=?", t.value); removed++; }
      else error = String(t.reason?.message ?? t.reason).slice(0, 300);
    }
    await flush();
  }

  // 2 and 4: read Clockify and compare with what is here
  const { mine, theirs } = await peopleIn(db, ws);
  const userIds = new Map(theirs.map((u: any) => [mine.get(lower(u.email))!, u.id as string]));
  const lists = await entriesOf(ws, theirs, from);
  const local = await localEntries(db, "e.day>=?", fromDay);
  const byCid = new Map(local.filter((e) => e.clockify_id).map((e) => [e.clockify_id, e]));
  const outside = lists.flat().map((t: any) => String(t.id)).filter((id) => !byCid.has(id));
  if (outside.length) for (const e of await localEntries(db, "e.clockify_id = any(?::text[])", outside)) byCid.set(e.clockify_id, e);
  const tagsOf = await tagsOfEntries(db, [...new Set([...local, ...byCid.values()].map((e) => e.id))]);
  const stillDeleting = new Set((await db.rows("select clockify_id from clockify_deleted")).map((r) => r.clockify_id));
  const changed: any[] = [], madeThere: [any, number, string][] = [];
  const seen = new Set<string>();
  for (let i = 0; i < theirs.length; i++) {
    const owner = mine.get(lower(theirs[i].email))!;
    for (const t of lists[i]) {
      if (!finished(t) || seen.has(t.id)) continue;
      seen.add(t.id);
      const here = byCid.get(String(t.id));
      if (!here) { if (!stillDeleting.has(String(t.id))) madeThere.push([t, owner, theirs[i].settings?.timeZone || "UTC"]); continue; }
      if (differences(here, tagsOf.get(here.id) || [], t).length) changed.push(here);
    }
  }
  // 4. someone still used Clockify: bring it in, so no time is lost
  if (madeThere.length) {
    const wanted = await wantedFor(db);
    for (const [t, owner, zone] of madeThere) {
      const w = await wanted(t, owner, zone);
      const id = await db.insert(`insert into entries(user_id,description,project_id,task_id,billable,start,"end",tz,day,clockify_id,requester,area)
        values(?,?,?,?,?,?,?,?,?,?,?,?)`, w.owner, w.description, w.project, w.task, w.billable, w.start, w.end, w.tz, w.day, String(t.id), w.requester ?? "", w.area ?? "");
      await bulk(db, "insert into entry_tags", w.tagIds.map((tag: number) => [id, tag]), "on conflict do nothing");
      pulled++;
    }
    await flush();
  }
  // 2 and 3: send changes and new entries made here (since the switch)
  const fresh = local.filter((e) => !e.clockify_id && e.id > switchId);
  if ((changed.length || fresh.length) && !error) {
    const r = await remoteIds(ws, [...changed, ...fresh], tagsOf);
    const okay = (e: any) => { const why = cannotSend(e, r, userIds); if (why) skip(why); return !why; };
    const jobs = [...changed.filter(okay).map((e) => ["update", e]), ...fresh.filter(okay).map((e) => ["create", e])].slice(0, PUSH_LIMIT);
    for (let i = 0; i < jobs.length && !error; i += 5) {
      const tried = await Promise.allSettled(jobs.slice(i, i + 5).map(async ([how, e]) => {
        if (how === "update") {
          try {
            await call("PUT", `/workspaces/${ws}/time-entries/${e.clockify_id}`, remoteBody(e, r));
            return ["update", e];
          } catch (err) {
            if (!gone(err)) throw err; // deleted in Clockify meanwhile: make it again
          }
        }
        const made = await call("POST", `/workspaces/${ws}/user/${userIds.get(e.user_id)}/time-entries`, remoteBody(e, r));
        return ["create", e, String(made.id)];
      }));
      for (const t of tried) {
        if (t.status === "rejected") { error = String(t.reason?.message ?? t.reason).slice(0, 300); continue; }
        const [how, e, id] = t.value as any[];
        if (how === "update") updated++;
        else { await db.run("update entries set clockify_id=? where id=?", id, e.id); sent++; }
      }
      await flush();
    }
  }
  const waiting = (await db.one(`select count(*)::int n from entries where clockify_id is null and "end" is not null and day>=? and id>?`, fromDay, switchId)).n;
  const left = (await db.one("select count(*)::int n from clockify_deleted")).n;
  const result = { at: Math.floor(Date.now() / 1000), mode: "app", days, sent, updated, removed, pulled, waiting, deleting: left, skipped, error,
    compare: [], extra: [], matched: 0 };
  await save(db, "clockify_sync", JSON.stringify(result));
  return result;
}

/** The side-by-side check: the last `days` days, entry by entry, here and in Clockify. Changes nothing. */
export async function compareCheck(db: Db, days: number) {
  await load(db);
  if (!clockify.key()) throw new Fail(400, "Clockify is not connected yet.");
  days = Math.min(Math.max(Math.floor(Number(days)) || 30, 1), 120);
  const ws = await workspaceId();
  const fromDay = new Date(Date.now() - days * 86400e3).toISOString().slice(0, 10);
  const { mine, theirs } = await peopleIn(db, ws);
  const lists = await entriesOf(ws, theirs, new Date(Date.parse(fromDay + "T00:00:00Z") - 86400e3)); // a day early for timezones
  const matched = new Set(theirs.map((u: any) => mine.get(lower(u.email))!));
  const local = (await localEntries(db, "e.day>=?", fromDay)).filter((e) => matched.has(e.user_id));
  const byCid = new Map(local.filter((e) => e.clockify_id).map((e) => [e.clockify_id, e]));
  const outside = lists.flat().map((t: any) => String(t.id)).filter((id) => !byCid.has(id));
  if (outside.length) for (const e of await localEntries(db, "e.clockify_id = any(?::text[])", outside)) byCid.set(e.clockify_id, e);
  const tagsOf = await tagsOfEntries(db, [...new Set([...local, ...byCid.values()].map((e) => e.id))]);
  const names = new Map((await db.rows("select id,name from users")).map((u) => [u.id, u.name]));
  const people = new Map<number, { name: string; here: number; theirs: number }>();
  const projects = new Map<string, { name: string; here: number; theirs: number }>();
  const add = (map: Map<any, any>, key: any, name: string, side: "here" | "theirs", secs: number) => {
    if (!map.has(key)) map.set(key, { name, here: 0, theirs: 0 });
    map.get(key)[side] += secs;
  };
  const show = (e: any) => ({ id: e.id, person: names.get(e.user_id) || "", day: e.day, start: e.start, end: e.end, description: e.description, project: e.project || "" });
  let same = 0;
  const different: any[] = [], onlyThere: any[] = [], seen = new Set<string>();
  for (let i = 0; i < theirs.length; i++) {
    const owner = mine.get(lower(theirs[i].email))!, zone = theirs[i].settings?.timeZone || "UTC";
    for (const t of lists[i]) {
      if (!finished(t) || seen.has(t.id)) continue;
      const start = Math.floor(Date.parse(t.timeInterval.start) / 1000), end = Math.floor(Date.parse(t.timeInterval.end) / 1000);
      const day = localDay(start, offsetAt(zone, start * 1000));
      if (day < fromDay) continue;
      seen.add(t.id);
      add(people, owner, names.get(owner) || "", "theirs", end - start);
      add(projects, lower(t.project?.name) || "(no project)", t.project?.name || "(no project)", "theirs", end - start);
      const here = byCid.get(String(t.id));
      if (!here) { onlyThere.push({ person: names.get(owner) || "", day, start, end, description: t.description ?? "", project: t.project?.name ?? "" }); continue; }
      const what = differences(here, tagsOf.get(here.id) || [], t);
      if (what.length) different.push({ ...show(here), what });
      else same++;
    }
  }
  const onlyHere: any[] = [];
  for (const e of local) {
    add(people, e.user_id, names.get(e.user_id) || "", "here", e.end - e.start);
    add(projects, lower(e.project) || "(no project)", e.project || "(no project)", "here", e.end - e.start);
    if (!e.clockify_id || !seen.has(e.clockify_id)) onlyHere.push(show(e));
  }
  const byName = (a: any, b: any) => a.name.localeCompare(b.name);
  const summary = { at: Math.floor(Date.now() / 1000), days, same, different: different.length, only_there: onlyThere.length, only_here: onlyHere.length };
  await save(db, "clockify_check", JSON.stringify(summary));
  return { ...summary, people: [...people.values()].sort(byName), projects: [...projects.values()].sort(byName),
    list: { different: different.slice(0, 200), only_there: onlyThere.slice(0, 200), only_here: onlyHere.slice(0, 200) } };
}

/** The day-one checklist on the Clockify screen. Each item: ok, what it checks, and what is left to do. */
export async function checklist(db: Db) {
  const reminderRules = await reminders(db);
  const items: { key: string; ok: boolean; text: string; detail: string }[] = [];
  const check = JSON.parse((await setting(db, "clockify_check")) ?? "null");
  const fresh = check && check.at > Date.now() / 1000 - 2 * 86400;
  const off = check ? check.different + check.only_there + check.only_here : 0;
  items.push({ key: "match", ok: !!fresh && !off, text: "Entries match Clockify (side-by-side check in the last 2 days)",
    detail: !check ? "Run the side-by-side check." : !fresh ? "The last check is more than 2 days old: run it again." : off ? `${off} entr${off === 1 ? "y differs" : "ies differ"}: see the check below.` : "" });
  const never = await db.rows("select name from users where active=1 and last_seen is null order by name");
  items.push({ key: "signin", ok: !never.length, text: "Everyone has signed in to Amplify Time",
    detail: never.length ? `Not yet: ${never.map((u) => u.name).join(", ")}.` : "" });
  const slack = !!(await setting(db, "notify_slack")), email = !!(await setting(db, "notify_resend"));
  const live = reminderRules.filter((r) => r.on !== false && ((r.email && email) || (r.slack && slack)));
  items.push({ key: "reminders", ok: !!live.length, text: "Reminders to track time are on",
    detail: live.length ? "" : !slack && !email ? "Set up Slack or email on the Notifications screen, then add a reminder under Team > Reminders." : "Add a reminder under Team > Reminders." });
  const retainers = await db.rows(`select p.name from projects p where p.active=1 and p.name ~* 'retainer'
    and not (p.estimate_monthly=1 and coalesce(p.estimate_hours,0) > 0) order by p.name`);
  items.push({ key: "retainers", ok: !retainers.length, text: "Retainers have their monthly hours set (the invoice export uses them)",
    detail: retainers.length ? `Set a monthly estimate on: ${retainers.map((p) => p.name).join(", ")}.` : "" });
  const noRate = await db.rows(`select u.name from users u where u.active=1 and not exists (select 1 from rate_history h where h.user_id=u.id)
    and exists (select 1 from entries e where e.user_id=u.id and e.billable=1) order by u.name`);
  items.push({ key: "rates", ok: !noRate.length, text: "Everyone who logs billable time has a rate",
    detail: noRate.length ? `No rate yet: ${noRate.map((u) => u.name).join(", ")}.` : "" });
  return items;
}
