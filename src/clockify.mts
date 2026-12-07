// Keeps Amplify Time and Clockify in step while the team uses both.
//   Pull: Clockify is the master. Its finished entries are copied here, and its edits and deletions are repeated here,
//         so the two match one for one. A change made here to an entry that came from Clockify is overwritten.
//   Push: new finished entries made here are copied to Clockify (only when an admin switches that on).
// Each entry remembers its unique Clockify id, so nothing is ever copied twice.
// The key is pasted in on the Clockify screen and kept in the database (or set as CLOCKIFY_API_KEY on Netlify).
// It is never sent back to the browser: the screen only learns its last four characters.
import { addDays, bulk, Fail, localDay, weekOf, type Db } from "./core.mts";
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
    linked: (await db.one("select count(*)::int n from entries where clockify_id is not null")).n, extra: [] };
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

/** One sync. `days` back from today; `push` also sends new entries made here to Clockify. `by` is the admin id for notes. */
export async function sync(db: Db, days: number, push: boolean) {
  await load(db);
  if (!clockify.key()) throw new Fail(400, "Clockify is not connected yet.");
  days = Math.min(Math.max(Math.floor(Number(days)) || 45, 1), 400);
  const ws = await workspaceId();
  const from = new Date(Date.now() - days * 86400e3);
  const fromDay = from.toISOString().slice(0, 10);
  const lower = (s: any) => String(s ?? "").trim().toLowerCase();

  const people = await db.rows("select id,email from users");
  const mine = new Map(people.map((u) => [lower(u.email), u.id]));
  const theirs = (await pages(`/workspaces/${ws}/users`, 200)).filter((u: any) => mine.has(lower(u.email)));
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
  const names = async (table: string) => new Map((await db.rows(`select id,name from ${table}`)).map((r) => [lower(r.name), r.id as number]));
  const projects = await names("projects"), tags = await names("tags"), clients = await names("clients");
  const tasks = new Map((await db.rows("select * from tasks")).map((t) => [`${t.project_id}|${t.name}`, t.id]));
  // What one Clockify entry should look like here. Makes the project, task or tags if they are new.
  const wanted = async (t: any, owner: number, zone: string) => {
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
  const lists = await Promise.all(theirs.map((u: any) =>
    pages(`/workspaces/${ws}/user/${u.id}/time-entries?start=${encodeURIComponent(from.toISOString())}&hydrated=true`, 500, 10)));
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
    const projectIds = new Map((await pages(`/workspaces/${ws}/projects`)).map((p: any) => [lower(p.name), p.id]));
    const tagIds = new Map((await pages(`/workspaces/${ws}/tags`)).map((t: any) => [lower(t.name), t.id]));
    const entryTags = new Map<number, string[]>();
    for (const r of await db.rows("select x.entry_id, t.name from entry_tags x join tags t on t.id=x.tag_id where x.entry_id = any(?::int[])",
      waiting.map((e) => e.id))) {
      entryTags.set(r.entry_id, [...(entryTags.get(r.entry_id) || []), r.name]);
    }
    // Clockify's tasks, for the projects that need one (read once per project)
    const taskIds = new Map<string, string>();
    for (const project of new Set(waiting.filter((e) => e.task && projectIds.has(lower(e.project))).map((e) => lower(e.project)))) {
      for (const t of await pages(`/workspaces/${ws}/projects/${projectIds.get(project)}/tasks`)) taskIds.set(`${project}|${lower(t.name)}`, t.id);
    }
    // Clockify's "… | Requester" and "… | Delivery Area" custom fields (read only when an entry has one to send)
    const fieldIds: { requester?: string; area?: string } = {};
    if (waiting.some((e) => e.requester || e.area)) {
      const fields = await call("GET", `/workspaces/${ws}/custom-fields`);
      fieldIds.requester = fields.find((f: any) => /requester/i.test(String(f?.name ?? "")))?.id;
      fieldIds.area = fields.find((f: any) => /delivery area/i.test(String(f?.name ?? "")))?.id;
    }
    // Anything Clockify cannot hold is not sent: the next pull would copy Clockify's version back and lose it here.
    const ready = waiting.filter((e) => {
      if (!userIds.has(e.user_id)) { skip("person is not in Clockify"); return false; }
      if (e.project && !projectIds.has(lower(e.project))) { skip(`project is not in Clockify: ${e.project}`.slice(0, 120)); return false; }
      if (e.task && !taskIds.has(`${lower(e.project)}|${lower(e.task)}`)) { skip(`task is not in Clockify: ${e.task}`.slice(0, 120)); return false; }
      const missingTag = (entryTags.get(e.id) || []).find((n) => !tagIds.has(lower(n)));
      if (missingTag) { skip(`tag is not in Clockify: ${missingTag}`.slice(0, 120)); return false; }
      if ((e.requester && !fieldIds.requester) || (e.area && !fieldIds.area)) { skip("Requester or Delivery Area field is not in Clockify"); return false; }
      return true;
    }).slice(0, PUSH_LIMIT);
    for (let i = 0; i < ready.length && !error; i += 5) { // five at a time keeps under Clockify's rate limit
      const tried = await Promise.allSettled(ready.slice(i, i + 5).map(async (e) => {
        const made = await call("POST", `/workspaces/${ws}/user/${userIds.get(e.user_id)}/time-entries`, {
          start: new Date(e.start * 1000).toISOString(), end: new Date(e.end * 1000).toISOString(),
          description: e.description, billable: !!e.billable,
          ...(e.project ? { projectId: projectIds.get(lower(e.project)) } : {}),
          ...(e.task ? { taskId: taskIds.get(`${lower(e.project)}|${lower(e.task)}`) } : {}),
          tagIds: (entryTags.get(e.id) || []).map((n) => tagIds.get(lower(n))),
          ...(e.requester || e.area ? { customFields: [
            ...(e.requester ? [{ customFieldId: fieldIds.requester, value: e.requester }] : []),
            ...(e.area ? [{ customFieldId: fieldIds.area, value: e.area }] : [])] } : {}),
        });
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
