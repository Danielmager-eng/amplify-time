// Permission and rule checks for the Netlify build: the same checks as test_server.py. Run: npm test
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { NetlifyDB } from "@netlify/database-dev";
import { unzipSync, strFromU8 } from "fflate";
import pg from "pg";
import { handleRequest, localDay, weekOf } from "../src/core.mts";

const [CALEB, DANIEL, AVI, RUTH, JAMES] = ["Caleb Phillips", "Daniel", "Avi", "Ruth Bord", "James Traynelis"];
const database = new NetlifyDB({ logger: () => {} });
let pool, ids, emails, project, tag;

before(async () => {
  pool = new pg.Pool({ connectionString: await database.start(), max: 2 });
});
after(async () => {
  await pool.end();
  await database.stop();
});
beforeEach(async () => {
  await database.reset();
  await database.applyMigrations("netlify/database/migrations");
  const people = (await pool.query("select id,name,email from users")).rows;
  ids = Object.fromEntries(people.map((u) => [u.name, u.id]));
  emails = Object.fromEntries(people.map((u) => [u.name, u.email]));
  const boot = (await call(RUTH, "GET", "bootstrap"))[1];
  project = boot.projects[0].id;
  tag = boot.tags[0].id;
});

/** One request as that person (null = nobody signed in). Returns [status, body, response]. */
async function call(name, method, path, body, headers = { "x-app": "1" }) {
  const req = new Request(`http://app.test/api/${path}`, { method, headers,
    body: method === "GET" || body === undefined ? undefined : JSON.stringify(body) });
  const res = await handleRequest(pool, req, name ? emails[name] ?? name : null);
  const kind = res.headers.get("content-type") || "";
  const out = kind.includes("json") ? await res.json() : kind.includes("csv") ? await res.text() : new Uint8Array(await res.arrayBuffer());
  return [res.status, out, res];
}
function entry(daysAgo = 0, change = {}) {
  const start = Math.floor(Date.now() / 1000) - daysAgo * 86400 - 3600;
  return { description: "work", project_id: project, tag_ids: [tag], start, end: start + 60 * 20, tz: 0, ...change };
}
const status = async (...args) => (await call(...args))[0];
const addDaysUtc = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);

test("members never receive rates", async () => {
  assert.equal(await status(CALEB, "PUT", `rates/${ids[RUTH]}`, { billable: 150, cost: 60 }), 200);
  await call(RUTH, "POST", "entries", entry());
  for (const name of [RUTH, AVI]) { // a member, and an admin without rate access
    const boot = (await call(name, "GET", "bootstrap"))[1];
    assert.ok(!("rates" in boot));
    const found = (await call(name, "GET", "entries"))[1];
    assert.ok(found.length);
    assert.ok(!("amount" in found[0]) && !("cost" in found[0]) && !("billable_rate" in found[0]));
    assert.ok(!(await call(name, "GET", "export.csv"))[1].includes("Cost"));
    assert.equal(await status(name, "PUT", `rates/${ids[RUTH]}`, { billable: 1 }), 403);
  }
  const found = (await call(DANIEL, "GET", "entries?round=1"))[1];
  assert.deepEqual([found[0].amount, found[0].cost], [75, 30]); // 20 min rounds up to 30
});

test("rates change from a date, and past time keeps the old rate", async () => {
  const day = (n) => new Date(Date.now() - n * 86400e3).toISOString().slice(0, 10);
  await call(CALEB, "PUT", `rates/${ids[RUTH]}`, { billable: 100, cost: 40 }); // first rate: all time
  await call(RUTH, "POST", "entries", entry(10, { end: entry(10).start + 3600 }));
  await call(RUTH, "POST", "entries", entry(0, { end: entry(0).start + 3600 }));
  const amounts = async () => (await call(DANIEL, "GET", `entries?user=${ids[RUTH]}`))[1].map((e) => [e.amount, e.cost]);
  assert.deepEqual(await amounts(), [[100, 40], [100, 40]]);
  assert.equal(await status(CALEB, "PUT", `rates/${ids[RUTH]}`, { billable: 150, cost: 60, from: day(3) }), 200);
  assert.deepEqual(await amounts(), [[150, 60], [100, 40]]); // newest first: only time from that day on changes
  const boot = (await call(DANIEL, "GET", "bootstrap"))[1];
  assert.deepEqual(boot.rates.find((r) => r.user_id === ids[RUTH]).billable, 150); // today's rate
  assert.deepEqual(boot.rate_history.filter((r) => r.user_id === ids[RUTH]).map((r) => r.from_day), [day(3), "2000-01-01"]);
  assert.equal(await status(CALEB, "PUT", `rates/${ids[RUTH]}`, { billable: 1, from: "soon" }), 400);
  assert.equal(await status(RUTH, "DELETE", `rates/${ids[RUTH]}`, { from: day(3) }), 403);
  assert.equal(await status(CALEB, "DELETE", `rates/${ids[RUTH]}`, { from: day(3) }), 200);
  assert.deepEqual(await amounts(), [[100, 40], [100, 40]]);
  await call(CALEB, "PUT", `rates/${ids[RUTH]}`, { billable: 200, cost: 80, from: "all" }); // replaces every earlier rate
  assert.deepEqual(await amounts(), [[200, 80], [200, 80]]);
  assert.equal((await call(DANIEL, "GET", "bootstrap"))[1].rate_history.filter((r) => r.user_id === ids[RUTH]).length, 1);
});

test("members only see and change their own time", async () => {
  const ident = (await call(RUTH, "POST", "entries", entry()))[1].id;
  assert.deepEqual((await call(JAMES, "GET", `entries?user=${ids[RUTH]}`))[1], []);
  assert.equal(await status(JAMES, "PUT", `entries/${ident}`, entry()), 404);
  assert.equal(await status(JAMES, "DELETE", `entries/${ident}`), 404);
  assert.equal((await call(AVI, "GET", "entries"))[1].length, 1);
});

test("required fields, timer and lock", async () => {
  for (const missing of [{ description: " " }, { project_id: null }, { tag_ids: [] }]) {
    assert.equal(await status(RUTH, "POST", "entries", entry(0, missing)), 400);
  }
  assert.equal(await status(RUTH, "POST", "entries", entry(14)), 409);
  assert.equal(await status(AVI, "POST", "entries", entry(14)), 200);
  const running = entry(0, { end: null, description: "", project_id: null, tag_ids: [] });
  const ident = (await call(RUTH, "POST", "entries", running))[1].id;
  assert.equal(await status(RUTH, "POST", "entries", running), 409);
  assert.equal(await status(RUTH, "PUT", `entries/${ident}`, { ...running, end: running.start + 60 }), 400);
  assert.equal(await status(RUTH, "PUT", `entries/${ident}`, entry()), 200);
});

test("approval locks the week", async () => {
  const body = entry();
  const ident = (await call(RUTH, "POST", "entries", body))[1].id;
  const week = weekOf(localDay(body.start, 0));
  assert.equal(await status(RUTH, "POST", "weeks", { week, action: "submit" }), 200);
  assert.equal(await status(RUTH, "DELETE", `entries/${ident}`), 409);
  const approve = { week, action: "approve", user_id: ids[RUTH] };
  assert.equal(await status(RUTH, "POST", "weeks", approve), 403);
  assert.equal(await status(AVI, "POST", "weeks", approve), 200);
  assert.equal(await status(RUTH, "POST", "weeks", { week, action: "withdraw" }), 409);
  assert.equal(await status(AVI, "PUT", `entries/${ident}`, body), 409);
});

test("private projects", async () => {
  const hidden = (await call(AVI, "GET", "bootstrap"))[1].projects.find((p) => p.private);
  assert.ok(!(await call(RUTH, "GET", "bootstrap"))[1].projects.some((p) => p.id === hidden.id));
  assert.equal(await status(RUTH, "POST", "entries", entry(0, { project_id: hidden.id })), 403);
});

test("role limits", async () => {
  for (const path of ["users", "projects", "clients", "tags"]) {
    assert.equal(await status(RUTH, "POST", path, { name: "x", email: "x@y.z", client_id: 1 }), 403);
  }
  const me = `users/${ids[AVI]}`;
  assert.equal(await status(AVI, "PUT", me, { can_rates: true }), 403);
  assert.equal(await status(DANIEL, "PUT", `users/${ids[CALEB]}`, { active: false }), 403); // nobody changes the owner
  assert.equal(await status(DANIEL, "PUT", `users/${ids[CALEB]}`, { role: "admin" }), 403);
  assert.equal(await status(AVI, "PUT", me, { role: "member" }), 400); // nor themselves
  assert.equal(await status(AVI, "PUT", me, { active: false }), 400);
  assert.equal(await status(RUTH, "PUT", `users/${ids[JAMES]}`, { role: "admin" }), 403); // members manage nobody
  // as in Clockify, any admin manages roles and other admins
  assert.equal(await status(AVI, "PUT", `users/${ids[RUTH]}`, { role: "admin" }), 200);
  assert.equal(await status(AVI, "PUT", `users/${ids[DANIEL]}`, { active: false }), 200);
  assert.equal(await status(AVI, "PUT", `users/${ids[DANIEL]}`, { can_rates: false }), 403); // rate access stays with the owner
  assert.equal(await status(AVI, "POST", "users", { name: "n", email: "n@x.io", role: "admin" }), 200);
  assert.equal(await status(CALEB, "PUT", me, { can_rates: true }), 200);
  assert.ok("rates" in (await call(AVI, "GET", "bootstrap"))[1]);
});

test("only signed-in, active team members get in", async () => {
  assert.equal(await status(null, "GET", "bootstrap"), 401); // nobody signed in
  const [code, body] = await call("stranger@gmail.com", "GET", "bootstrap"); // a Google account that is not on the team
  assert.deepEqual([code, body.code], [403, "not_member"]);
  assert.equal(await status("RUTH@AmplifyOps.io", "GET", "bootstrap"), 200); // capitals in the address do not matter
  assert.equal(await status(AVI, "PUT", `users/${ids[RUTH]}`, { active: false }), 200);
  assert.equal(await status(RUTH, "GET", "bootstrap"), 403); // deactivated: out on the very next request
});

test("requests from other websites are refused", async () => {
  assert.equal(await status(RUTH, "POST", "entries", entry(), {}), 403); // no app header
  assert.equal((await call(AVI, "GET", "entries"))[1].length, 0);
  assert.equal(await status(RUTH, "POST", "entries", { big: "x".repeat(200_000) }), 413);
});

test("team manager sees and approves only their people", async () => {
  const body = entry();
  await call(RUTH, "POST", "entries", body);
  const week = weekOf(localDay(body.start, 0));
  await call(RUTH, "POST", "weeks", { week, action: "submit" });
  const approve = { week, action: "approve", user_id: ids[RUTH] };
  assert.equal(await status(JAMES, "POST", "weeks", approve), 403);
  assert.equal(await status(JAMES, "PUT", `team/${ids[JAMES]}`, { user_ids: [ids[RUTH]] }), 403);
  assert.equal(await status(AVI, "PUT", `team/${ids[JAMES]}`, { user_ids: [ids[RUTH]] }), 200);
  const found = (await call(JAMES, "GET", "entries"))[1];
  assert.equal(found.length, 1);
  assert.ok(!("amount" in found[0]));
  assert.equal(found[0].email, "");
  assert.equal(await status(JAMES, "PUT", `entries/${found[0].id}`, body), 404);
  assert.ok(!("email" in (await call(JAMES, "GET", "bootstrap"))[1].users.at(-1)));
  assert.equal(await status(JAMES, "POST", "weeks", approve), 200);
});

test("project manager limits", async () => {
  await call(RUTH, "POST", "entries", entry());
  const mine = (await call(AVI, "GET", "bootstrap"))[1].projects.find((p) => p.id === project);
  assert.equal(await status(JAMES, "PUT", `projects/${project}`, mine), 403);
  assert.equal(await status(AVI, "PUT", `projects/${project}`, { ...mine, manager_ids: [ids[JAMES]] }), 200);
  assert.equal((await call(JAMES, "GET", "entries"))[1].length, 1);
  const change = { ...mine, name: "Renamed", client_id: 999, manager_ids: [] };
  assert.equal(await status(JAMES, "PUT", `projects/${project}`, change), 200);
  const boot = (await call(JAMES, "GET", "bootstrap"))[1];
  assert.deepEqual(boot.managed, [project]);
  assert.equal(boot.projects.find((p) => p.id === project).client_id, mine.client_id);
  assert.equal(await status(JAMES, "POST", "projects", change), 403);
});

test("import previews, then saves once", async () => {
  const text = "Project,Client,Description,User,Email,Tags,Billable,Start Date,Start Time,End Date,End Time,"
    + "ONE | Requester\n"
    + 'ONE: 347 (Retainer),ONE,Old call,Ruth,ruth@amplifyops.io,"Sales, New tag",No,'
    + "11/18/2026,09:00:00 AM,11/18/2026,10:30:00 AM,Lori\n"
    + "ONE: 347 (Retainer),ONE,x,Nobody,nobody@x.io,Sales,Yes,11/18/2026,09:00,11/18/2026,10:00,\n";
  assert.equal(await status(RUTH, "POST", "import", { csv: text }), 403);
  const preview = (await call(AVI, "POST", "import", { csv: text }))[1];
  assert.deepEqual([preview.added, preview.seconds, Object.values(preview.skipped)], [1, 5400, [1]]);
  assert.deepEqual((await call(AVI, "GET", "entries"))[1], []);
  assert.equal((await call(AVI, "GET", "bootstrap"))[1].tags.some((t) => t.name === "New tag"), false);
  assert.equal((await call(AVI, "POST", "import", { csv: text, commit: true }))[1].added, 1);
  const again = (await call(AVI, "POST", "import", { csv: text, commit: true }))[1];
  assert.deepEqual([again.added, again.duplicates], [0, 1]);
  const saved = (await call(AVI, "GET", "entries"))[1][0];
  assert.deepEqual([saved.billable, saved.requester, saved.tags], [0, "Lori", ["New tag", "Sales"]]);
});

test("import reads clock times in the importer's timezone, across a clock change", async () => {
  const text = "Project,Description,Email,Start Date,Start Time,End Date,End Time\n"
    + "P,summer,ruth@amplifyops.io,07/15/2026,09:00:00 AM,07/15/2026,10:00:00 AM\n"
    + "P,winter,ruth@amplifyops.io,11/18/2026,11:30:00 PM,11/19/2026,12:30:00 AM\n";
  await call(AVI, "POST", "import", { csv: text, commit: true, zone: "America/New_York" });
  const [winter, summer] = (await call(AVI, "GET", "entries"))[1];
  assert.deepEqual([summer.start, summer.tz, summer.day], [Date.UTC(2026, 6, 15, 13) / 1000, -240, "2026-07-15"]);
  assert.deepEqual([winter.start, winter.tz, winter.day], [Date.UTC(2026, 10, 19, 4, 30) / 1000, -300, "2026-11-18"]);
  assert.equal(await status(AVI, "POST", "import", { csv: text, zone: "Mars/Olympus" }), 400);
});

test("import keeps unlisted projects, identical rows and approval", async () => {
  const row = "Old: 1,Gone Co,same,ruth@amplifyops.io,,11/18/2026,09:00:00 AM,11/18/2026,10:00:00 AM,Approved\n";
  const blank = ",,none,ruth@amplifyops.io,,11/19/2026,09:00:00 AM,11/19/2026,10:00:00 AM,Approved\n";
  const text = "Project,Client,Description,Email,Tags,Start Date,Start Time,End Date,End Time,Approval status\n" + row + row + blank;
  const out = (await call(AVI, "POST", "import", { csv: text, commit: true }))[1];
  assert.deepEqual([out.added, out.new_projects, out.approved_weeks], [3, ["Old: 1"], 1]);
  assert.equal((await call(AVI, "POST", "import", { csv: text, commit: true }))[1].duplicates, 3);
});

test("export matches the Clockify layout and imports back", async () => {
  await call(RUTH, "POST", "entries", entry(0, { description: "50%_done", billable: false }));
  await call(RUTH, "POST", "entries", entry(0, { description: "other" }));
  const text = (await call(AVI, "GET", "export.csv"))[1].replace(/^﻿/, "");
  assert.ok(text.split("\r\n")[0].startsWith("Project,Client,Description,Task,User,Group,Email,Tags,Billable,Start Date,"
    + "Start Time,End Date,End Time,Duration (h),Duration (decimal),ONE | Requester"));
  assert.ok(text.includes("00:20:00,0.33"));
  assert.ok((await call(DANIEL, "GET", "export.csv"))[1].includes("Billable Rate (USD)"));
  assert.equal((await call(AVI, "GET", "entries?billable=no"))[1].length, 1);
  assert.equal((await call(AVI, "GET", "entries?q=50%25_"))[1].length, 1);
  assert.equal((await call(AVI, "GET", "entries?q=%25"))[1].length, 1);
  const again = (await call(AVI, "POST", "import", { csv: text }))[1];
  assert.deepEqual([again.added, again.duplicates, again.skipped], [0, 2, {}]);
});

test("CSV formulas are neutralised", async () => {
  await call(RUTH, "POST", "entries", entry(0, { description: "=1+1" }));
  assert.ok((await call(RUTH, "GET", "export.csv"))[1].includes("'=1+1"));
});

test("exports carry every permanent ID, after Clockify's columns", async () => {
  const made = (await call(RUTH, "POST", "entries", entry()))[1].id;
  const [head, row] = (await call(RUTH, "GET", "export.csv"))[1].replace(/^\uFEFF/, "").trim().split(/\r?\n/).map((l) => l.split(","));
  assert.deepEqual(head.slice(-7), ["Entry ID", "Clockify ID", "User ID", "Project ID", "Client ID", "Task ID", "Tag IDs"]);
  assert.equal(head[0], "Project"); // Clockify's layout still starts the same way
  const boot = (await call(RUTH, "GET", "bootstrap"))[1];
  const p = boot.projects.find((x) => x.id === project);
  assert.deepEqual(row.slice(-7), [String(made), "", String(ids[RUTH]), String(project), String(p.client_id), "", String(tag)]);
});

test("Excel export", async () => {
  await call(CALEB, "PUT", `rates/${ids[RUTH]}`, { billable: 150, cost: 60 });
  await call(RUTH, "POST", "entries", entry(0, { description: "=1+1 <b> & \x01" }));
  const [code, bytes, res] = await call(AVI, "POST", "export.xlsx", { summary: [["User", "Hours"], ["Ruth", 0.33]], allocation: null });
  assert.equal(code, 200);
  assert.ok(res.headers.get("content-disposition").endsWith('.xlsx"'));
  const book = Object.fromEntries(Object.entries(unzipSync(bytes)).map(([k, v]) => [k, strFromU8(v)]));
  assert.deepEqual([...book["xl/workbook.xml"].matchAll(/<sheet name="([^"]+)"/g)].map((m) => m[1]), ["Summary", "Detailed"]);
  assert.ok(book["xl/worksheets/sheet1.xml"].includes('<c r="B2" s="2"><v>0.33</v></c>')); // a number, not text
  const detailed = book["xl/worksheets/sheet2.xml"];
  // typed text stays text, so it cannot be a formula
  assert.ok(detailed.includes('<c r="C2" t="inlineStr"><is><t xml:space="preserve">=1+1 &lt;b&gt; &amp; </t></is></c>'));
  assert.ok(!detailed.includes("Cost Rate (USD)")); // an admin without rate access
  const rich = strFromU8(unzipSync((await call(DANIEL, "POST", "export.xlsx", {}))[1])["xl/worksheets/sheet1.xml"]);
  assert.ok(rich.includes("Cost Rate (USD)"));
  assert.equal(await status(RUTH, "POST", "export.xlsx", { summary: [[{ a: 1 }]] }), 400);
});

test("audit log", async () => {
  const ident = (await call(RUTH, "POST", "entries", entry()))[1].id;
  const timer = (await call(JAMES, "POST", "entries", entry(0, { end: null })))[1].id;
  await call(JAMES, "PUT", `entries/${timer}`, entry()); // stopping a timer is not an edit
  await call(RUTH, "PUT", `entries/${ident}`, entry()); // saved again with nothing changed
  assert.deepEqual((await call(AVI, "GET", "audit"))[1], []);
  const change = entry(0, { description: "longer" });
  change.end += 600;
  await call(AVI, "PUT", `entries/${ident}`, change);
  await call(CALEB, "PUT", `rates/${ids[RUTH]}`, { billable: 987, cost: 654 });
  await call(CALEB, "PUT", `users/${ids[JAMES]}`, { active: false });
  await call(AVI, "DELETE", `entries/${ident}`);
  const found = (await call(AVI, "GET", "audit"))[1];
  assert.deepEqual(found.map((a) => [a.who, a.about, a.what.split(":")[0]]), [
    [AVI, RUTH, "Deleted entry"], [CALEB, JAMES, "Changed person"], [CALEB, RUTH, "Changed rates"], [AVI, RUTH, "Edited entry"]]);
  assert.ok(found[3].what.includes('00:20:00 · "work"  →  '), found[3].what);
  assert.ok(found[3].what.includes('00:30:00 · "longer"'));
  assert.ok(!/987|654/.test(JSON.stringify(found))); // no rates in the log
  assert.equal(await status(RUTH, "GET", "audit"), 403);
});

test("saved reports", async () => {
  const view = { project: "3", group1: "client", range: "This month" };
  assert.equal(await status(RUTH, "POST", "reports", { name: "Mine", settings: view, shared: true }), 200);
  let mine = (await call(RUTH, "GET", "bootstrap"))[1].reports;
  assert.deepEqual(mine.map((r) => [r.name, r.settings, r.shared, r.mine]), [["Mine", view, 0, true]]);
  assert.deepEqual((await call(JAMES, "GET", "bootstrap"))[1].reports, []); // a member cannot share
  await call(RUTH, "POST", "reports", { name: "Mine", settings: { tag: "1" } }); // same name replaces
  mine = (await call(RUTH, "GET", "bootstrap"))[1].reports;
  assert.deepEqual(mine.map((r) => r.settings), [{ tag: "1" }]);
  const team = (await call(AVI, "POST", "reports", { name: "Team", settings: view, shared: true }))[1].id;
  const seen = (await call(JAMES, "GET", "bootstrap"))[1].reports;
  assert.deepEqual(seen.map((r) => [r.name, r.mine]), [["Team", false]]);
  assert.equal(await status(JAMES, "DELETE", `reports/${team}`), 404);
  assert.equal(await status(AVI, "DELETE", `reports/${mine[0].id}`), 404); // private to Ruth
  assert.equal(await status(DANIEL, "DELETE", `reports/${team}`), 200); // any admin may remove a shared one
  assert.equal(await status(RUTH, "POST", "reports", { name: "Big", settings: { q: "x".repeat(3000) } }), 400);
});

test("bad input is refused, not saved", async () => {
  assert.equal(await status(RUTH, "POST", "entries", { ...entry(), start: "soon" }), 400);
  assert.equal(await status(AVI, "GET", "entries?user=abc"), 400);
  assert.equal(await status(AVI, "POST", "clients", { name: "ONE" }), 409); // already exists
  assert.equal(await status(AVI, "POST", "weeks", { week: "not-a-day", action: "submit" }), 400);
  assert.equal(await status(AVI, "GET", "nothing"), 404);
});

test("hours go to linked HubSpot services, for admins only", async () => {
  const { hubspot } = await import("../src/hubspot.mts");
  const real = { ...hubspot };
  const sent = [];
  let fields = [{ name: "hs_name", groupName: "service_information" }];
  try {
    hubspot.token = () => "";
    assert.equal((await call(AVI, "GET", "hubspot"))[1].connected, false);
    assert.equal(await status(AVI, "POST", "hubspot", {}), 400); // nothing to send to yet
    hubspot.token = () => "test-key";
    hubspot.fetch = async (url, init) => {
      assert.equal(init.headers.Authorization, "Bearer test-key");
      const path = url.replace("https://api.hubapi.com", "");
      const body = init.body ? JSON.parse(init.body) : null;
      if (path.startsWith("/crm/v3/objects/0-162?")) {
        return Response.json({ results: [{ id: "501", properties: { hs_name: "Retainer" } }, { id: "502", properties: { hs_name: "Audit" } }] });
      }
      if (path === "/crm/v3/properties/0-162" && init.method === "GET") return Response.json({ results: fields });
      if (path === "/crm/v3/properties/0-162") { fields.push(body); return Response.json(body, { status: 201 }); }
      if (path === "/crm/v3/objects/0-162/batch/update") { sent.push(...body.inputs); return Response.json({ results: [] }); }
      return Response.json({ message: "unexpected" }, { status: 404 });
    };
    assert.equal(await status(RUTH, "GET", "hubspot"), 403);
    assert.equal(await status(RUTH, "POST", "hubspot", {}), 403);
    const seen = (await call(AVI, "GET", "hubspot"))[1];
    assert.deepEqual(seen.services.map((s) => s.name), ["Audit", "Retainer"]);
    assert.equal(await status(AVI, "PUT", `hubspot/${project}`, { service_id: "drop table" }), 400);
    assert.equal(await status(AVI, "PUT", `hubspot/${project}`, { service_id: "501" }), 200);
    await call(RUTH, "POST", "entries", entry(0, { billable: true }));  // 20 minutes
    await call(RUTH, "POST", "entries", entry(0, { billable: false, start: entry().start - 7200, end: entry().start - 7200 + 2400 })); // 40
    const [code, result] = await call(AVI, "POST", "hubspot", {});
    assert.deepEqual([code, result.services, result.hours], [200, 1, 1]);
    assert.equal(fields.length, 5); // the four Amplify Time fields were added once
    assert.equal(sent.length, 1);
    assert.equal(sent[0].id, "501");
    assert.equal(sent[0].properties.amplify_hours_total, 1);
    assert.equal(sent[0].properties.amplify_hours_billable, 0.33);
    await call(AVI, "POST", "hubspot", {});
    assert.equal(fields.length, 5);
    assert.equal((await call(AVI, "GET", "hubspot"))[1].last.services, 1);
    assert.equal(await status(AVI, "PUT", `hubspot/${project}`, { service_id: "" }), 200); // unlink
    hubspot.fetch = async () => Response.json({ message: "needs crm.objects.services.read" }, { status: 403 });
    assert.match((await call(AVI, "GET", "hubspot"))[1].error, /missing a permission/);
  } finally {
    Object.assign(hubspot, real);
  }
});

test("Clockify sync brings entries in once, matches imported ones, and sends new ones only when asked", async () => {
  const { clockify } = await import("../src/clockify.mts");
  const real = { ...clockify };
  const t0 = Math.floor(Date.now() / 1000) - 86400 - 3600;
  const iso = (s) => new Date(s * 1000).toISOString();
  const theirs = [ // what Clockify holds for Ruth
    { id: "c1", description: "from clockify", billable: true, timeInterval: { start: iso(t0), end: iso(t0 + 1800) },
      project: { name: "Brand New Project", clientName: "New Client", color: "#123456" }, tags: [{ name: "Fresh tag" }] },
    { id: "c2", description: "already imported by CSV", billable: true, timeInterval: { start: iso(t0 + 4000), end: iso(t0 + 5000) } },
    { id: "c3", description: "still running", billable: true, timeInterval: { start: iso(t0 + 9000), end: null } },
  ];
  const created = [];
  try {
    clockify.key = () => "";
    assert.equal((await call(AVI, "GET", "clockify"))[1].connected, false);
    clockify.key = () => "k";
    clockify.workspace = () => "";
    clockify.fetch = async (url, init) => {
      assert.equal(init.headers["X-Api-Key"], "k");
      const path = url.replace("https://api.clockify.me/api/v1", "");
      if (path === "/workspaces") return Response.json([{ id: "w1", name: "AmplifyOps" }]);
      if (path.startsWith("/workspaces/w1/users")) return Response.json([{ id: "u-ruth", email: emails[RUTH].toUpperCase(), settings: { timeZone: "America/New_York" } }, { id: "u-x", email: "stranger@x.io" }]);
      if (path.startsWith("/workspaces/w1/user/u-ruth/time-entries") && init.method === "GET") return Response.json([...theirs, ...created]);
      if (path.startsWith("/workspaces/w1/time-entries/")) { // one entry by its id
        const one = [...theirs, ...created].find((t) => path.startsWith(`/workspaces/w1/time-entries/${t.id}`));
        return one ? Response.json({ ...one, userId: "u-ruth" }) : Response.json({ message: "gone" }, { status: 404 });
      }
      if (path.startsWith("/workspaces/w1/projects")) return Response.json([{ id: "p9", name: "brand new project" }]);
      if (path.startsWith("/workspaces/w1/tags")) return Response.json([{ id: "t9", name: "Fresh tag" }]);
      if (path === "/workspaces/w1/user/u-ruth/time-entries" && init.method === "POST") {
        const b = JSON.parse(init.body);
        const made = { id: `new${created.length}`, description: b.description, billable: b.billable, timeInterval: { start: b.start, end: b.end }, sentProject: b.projectId, sentTags: b.tagIds };
        created.push(made);
        return Response.json(made, { status: 201 });
      }
      return Response.json({ message: `unexpected ${path}` }, { status: 404 });
    };
    assert.equal(await status(RUTH, "POST", "clockify", {}), 403);
    await call(RUTH, "POST", "entries", { description: "already imported by CSV", project_id: project, tag_ids: [tag], start: t0 + 4000, end: t0 + 5000, tz: 0 });
    let [code, r] = await call(AVI, "POST", "clockify", { days: 7, push: false });
    assert.deepEqual([code, r.pulled, r.matched, r.sent], [200, 1, 1, 0]);
    const mine = (await call(RUTH, "GET", "entries"))[1];
    assert.equal(mine.length, 2); // the running one waits; the imported one was matched, not copied
    const got = mine.find((e) => e.description === "from clockify");
    assert.deepEqual([got.project, got.seconds, got.tags.map((t) => t.name ?? t)[0]], ["Brand New Project", 1800, "Fresh tag"]);
    [code, r] = await call(AVI, "POST", "clockify", { days: 7 });
    assert.deepEqual([r.pulled, r.matched, r.sent, r.waiting], [0, 0, 0, 0]); // nothing twice
    // a new entry made here goes to Clockify only when asked, and only once
    const boot = (await call(AVI, "GET", "bootstrap"))[1];
    const fresh = boot.projects.find((p) => p.name === "Brand New Project").id;
    await call(RUTH, "POST", "entries", { description: "made here", project_id: fresh, tag_ids: [boot.tags.find((t) => t.name === "Fresh tag").id], start: t0 + 20000, end: t0 + 20600, tz: 0 });
    await call(RUTH, "POST", "entries", { description: "project unknown to clockify", project_id: project, tag_ids: [tag], start: t0 + 30000, end: t0 + 30600, tz: 0 });
    [code, r] = await call(AVI, "POST", "clockify", { days: 7 });
    assert.deepEqual([r.sent, r.waiting, created.length], [0, 2, 0]);
    [code, r] = await call(AVI, "POST", "clockify", { days: 7, push: true });
    assert.deepEqual([r.sent, r.waiting, created.length], [1, 1, 1]);
    assert.deepEqual([created[0].description, created[0].sentProject, created[0].sentTags], ["made here", "p9", ["t9"]]);
    [code, r] = await call(AVI, "POST", "clockify", { days: 7, push: true });
    assert.deepEqual([r.pulled, r.sent, created.length], [0, 0, 1]);
    assert.equal((await call(RUTH, "GET", "entries"))[1].length, 4);
    // Clockify is the master: an edit there is repeated here, and so is a deletion
    theirs[0].description = "edited in clockify";
    theirs[0].timeInterval.end = iso(t0 + 2400);
    theirs[0].tags = [];
    [code, r] = await call(AVI, "POST", "clockify", { days: 7 });
    assert.deepEqual([r.pulled, r.updated, r.removed], [0, 1, 0]);
    let edited = (await call(RUTH, "GET", "entries"))[1].find((e) => e.description === "edited in clockify");
    assert.deepEqual([edited.seconds, edited.tags.length], [2400, 0]);
    assert.deepEqual((await call(AVI, "POST", "clockify", { days: 7 }))[1].updated, 0); // already in line
    theirs.shift(); // deleted in Clockify
    [code, r] = await call(AVI, "POST", "clockify", { days: 7 });
    assert.deepEqual([r.updated, r.removed], [0, 1]);
    const left = (await call(RUTH, "GET", "entries"))[1];
    assert.deepEqual([left.length, left.some((e) => e.description === "edited in clockify")], [3, false]);
    assert.equal((await call(AVI, "POST", "clockify", { days: 7 }))[1].removed, 0);
    // while Clockify is the master, its entries cannot be changed here (the next sync would undo it); others can
    const fromClockify = (await call(RUTH, "GET", "entries"))[1].find((e) => e.clockify_id && e.description === "already imported by CSV");
    assert.equal((await call(RUTH, "GET", "bootstrap"))[1].clockify_master, true);
    assert.equal(await status(RUTH, "PUT", `entries/${fromClockify.id}`, { ...fromClockify, description: "changed here" }), 409);
    assert.equal(await status(RUTH, "DELETE", `entries/${fromClockify.id}`), 409);
    assert.equal(await status(AVI, "PUT", "clockify", { push: true }), 200);
    assert.equal((await call(AVI, "GET", "clockify"))[1].push, true);
    assert.equal(await status(AVI, "PUT", "clockify", { push: false }), 200);

    // A CSV copy whose times were changed in Clockify later is matched by person, day and description, not copied again
    await call(AVI, "PUT", "clockify", { push: false });
    const count = async () => (await call(RUTH, "GET", "entries"))[1].length;
    const before = await count();
    await call(RUTH, "POST", "entries", { description: "Moved later in Clockify", project_id: project, tag_ids: [tag], start: t0 + 40000, end: t0 + 43600, tz: 0 });
    theirs.push({ id: "c4", description: "Moved later in Clockify", billable: true, timeInterval: { start: iso(t0 + 40600), end: iso(t0 + 42400) },
      customFieldValues: [{ name: "ONE | Requester", value: "ONS" }, { name: "ONE | Delivery Area", value: "Marketing Operations" }] });
    [code, r] = await call(AVI, "POST", "clockify", { days: 7 });
    assert.deepEqual([r.pulled, r.matched, r.updated], [0, 1, 1]);
    assert.equal(await count(), before + 1);
    const moved = (await call(RUTH, "GET", "entries"))[1].find((e) => e.description === "Moved later in Clockify");
    assert.deepEqual([moved.seconds, moved.requester, moved.area], [1800, "ONS", "Marketing Operations"]); // custom fields come across too
    // A leftover exact copy of an entry that is already linked is removed
    theirs.push({ id: "c5", description: "Weekly sync", billable: true, timeInterval: { start: iso(t0 + 50000), end: iso(t0 + 51800) } });
    await call(AVI, "POST", "clockify", { days: 7 });
    await call(RUTH, "POST", "entries", { description: "Weekly sync", project_id: project, tag_ids: [tag], start: t0 + 50300, end: t0 + 52100, tz: 0 });
    const withCopy = await count();
    [code, r] = await call(AVI, "POST", "clockify", { days: 7 });
    assert.deepEqual([r.pulled, r.matched, r.removed], [0, 0, 1]);
    assert.equal(await count(), withCopy - 1);
    // Anything else here that Clockify does not have is listed for an admin, and removed only when asked
    const listed = (await call(AVI, "GET", "clockify"))[1].extra;
    assert.deepEqual(listed.map((e) => e.description), ["project unknown to clockify"]);
    assert.equal(await status(RUTH, "POST", "clockify", { remove_extra: true }), 403);
    assert.deepEqual((await call(AVI, "POST", "clockify", { remove_extra: true }))[1], { removed: 1 });
    assert.equal((await call(AVI, "GET", "clockify"))[1].extra.length, 0);
    // the match check compares each person's weekly hours here and in Clockify
    const check = (await call(AVI, "POST", "clockify", { days: 30 }))[1].compare;
    assert.ok(check.length >= 1);
    for (const w of check) assert.deepEqual([w.here, w.off.length], [w.theirs, 0]); // everything matches after a sync
    await call(RUTH, "POST", "entries", { description: "only here", project_id: project, tag_ids: [tag], start: t0 + 60000, end: t0 + 63600, tz: 0 });
    const off = (await call(AVI, "POST", "clockify", { days: 30 }))[1].compare.flatMap((w) => w.off);
    assert.deepEqual(off.map((p) => [p.name, p.diff]), [[RUTH, 3600]]);
  } finally {
    Object.assign(clockify, real);
  }
});

test("Clockify approvals set each week's status here, and approving here waits while Clockify is the master", async () => {
  const { clockify } = await import("../src/clockify.mts");
  const real = { ...clockify };
  const req = (state, start, updatedAt, user = "u-ruth") => ({ approvalRequest: { owner: { userId: user, timeZone: "America/New_York" },
    dateRange: { start, end: start }, status: { state, updatedAt } } });
  const { outbox } = await import("../src/notify.mts");
  const realOut = outbox.fetch, mail = [];
  outbox.gap = 0;
  outbox.fetch = async (url, init) => { if (url.includes("resend")) mail.push(JSON.parse(init.body)); return Response.json({}); };
  // the "week decided" notice is on, by email
  await pool.query(`insert into settings(key,value) values('notify_resend','re_test'),
    ('notify', '{"from":"time@example.com","kinds":{"decided":{"email":true}}}')`);
  const asked = [];
  // Clockify's week starts on the Monday, at midnight New York time (05:00 UTC in winter); here it is the Sunday before
  const lastWeek = addDaysUtc(weekOf(new Date().toISOString().slice(0, 10)), -7), weekBefore = addDaysUtc(lastWeek, -7);
  const monday = (week) => `${addDaysUtc(week, 1)}T05:00:00Z`;
  const answers = {
    PENDING: [req("PENDING", monday(weekBefore), "2026-01-01T10:00:00Z"), req("PENDING", monday(lastWeek), "2026-01-02T10:00:00Z"),
      req("PENDING", monday(weekBefore), "2026-01-01T10:00:00Z", "u-stranger"),
      req("PENDING", "2025-03-03T05:00:00Z", "2025-03-08T10:00:00Z")], // long before the sync window: left alone
    APPROVED: [req("APPROVED", monday(lastWeek), "2026-01-03T09:00:00Z")], // the same week, decided later: the newest wins
    WITHDRAWN_APPROVAL: [], WITHDRAWN_SUBMISSION: [],
  };
  try {
    clockify.key = () => "k";
    clockify.workspace = () => "w1";
    clockify.fetch = async (url) => {
      const path = url.replace("https://api.clockify.me/api/v1", "");
      if (path.startsWith("/workspaces/w1/users")) return Response.json([{ id: "u-ruth", email: emails[RUTH], settings: { timeZone: "America/New_York" } }]);
      if (path.startsWith("/workspaces/w1/user/")) return Response.json([]);
      if (path.startsWith("/workspaces/w1/approval-requests")) {
        const state = new URL(url).searchParams.get("status");
        asked.push(state);
        if (state === "REJECTED") return Response.json({ message: "unknown status" }, { status: 400 }); // skipped, not fatal
        return Response.json(answers[state] ?? []);
      }
      return Response.json([]);
    };
    let r = (await call(AVI, "POST", "clockify", { days: 30 }))[1].approvals;
    assert.deepEqual(r, { pending: 1, approved: 1, rejected: 0, changed: 2, error: "" });
    assert.ok(asked.includes("APPROVED") && asked.includes("REJECTED"));
    const weeks = (await call(AVI, "GET", "bootstrap"))[1].weeks.filter((w) => w.user_id === ids[RUTH]);
    assert.deepEqual(weeks.map((w) => [w.week, w.status]).sort(), [[weekBefore, "submitted"], [lastWeek, "approved"]]);
    // Ruth is told her week was approved, once
    assert.deepEqual(mail.map((m) => [m.to[0], m.subject]), [[emails[RUTH], `Week of ${lastWeek} approved`]]);
    assert.equal((await call(AVI, "POST", "clockify", { days: 30 }))[1].approvals.changed, 0); // already in line
    assert.equal(mail.length, 1);
    // approving here is refused while Clockify is the master
    assert.equal(await status(AVI, "POST", "weeks", { week: weekBefore, user_id: ids[RUTH], action: "approve" }), 409);
    // a Clockify that fails on approvals does not stop the entry sync
    answers.PENDING = null;
    clockify.fetch = async (url) => url.includes("approval-requests") ? Response.json({ message: "down" }, { status: 500 })
      : url.includes("/users") ? Response.json([]) : Response.json([]);
    const out = (await call(AVI, "POST", "clockify", { days: 30 }))[1];
    assert.match(out.approvals.error, /500/);
    assert.equal(out.error, "");
  } finally {
    Object.assign(clockify, real);
    outbox.fetch = realOut;
  }
});

test("Clockify sync never removes real entries: different times, blank descriptions, or a mass 'not found'", async () => {
  const { clockify } = await import("../src/clockify.mts");
  const real = { ...clockify };
  const t0 = Math.floor(Date.now() / 1000) - 2 * 86400;
  const iso = (s) => new Date(s * 1000).toISOString();
  const theirs = [
    { id: "k1", description: "Client call", billable: true, timeInterval: { start: iso(t0), end: iso(t0 + 3600) } },
    { id: "k2", description: "", billable: true, timeInterval: { start: iso(t0 + 7200), end: iso(t0 + 9000) } },
  ];
  try {
    clockify.key = () => "k";
    clockify.workspace = () => "w1";
    clockify.fetch = async (url) => {
      const path = url.replace("https://api.clockify.me/api/v1", "");
      if (path.startsWith("/workspaces/w1/users")) return Response.json([{ id: "u-ruth", email: emails[RUTH], settings: { timeZone: "UTC" } }]);
      if (path.startsWith("/workspaces/w1/user/u-ruth/time-entries")) return Response.json(theirs);
      if (path.startsWith("/workspaces/w1/time-entries/")) return Response.json({ message: "not found" }, { status: 404 });
      return Response.json([]);
    };
    await call(AVI, "POST", "clockify", { days: 7 }); // brings k1 and k2 in
    // Ruth's own entries here: another "Client call" of the same length five hours later, and a different one
    const mine = async (description, start, end) => (await call(RUTH, "POST", "entries", { description, project_id: project, tag_ids: [tag], start, end, tz: 0 }))[1].id;
    const later = await mine("Client call", t0 + 5 * 3600, t0 + 6 * 3600);
    const other = await mine("Design review", t0 + 7200, t0 + 9000);
    let [, r] = await call(AVI, "POST", "clockify", { days: 7 });
    assert.deepEqual([r.removed, r.matched], [0, 0]); // neither is a leftover copy, and neither is taken over
    const here = (await call(RUTH, "GET", "entries"))[1].map((e) => e.id);
    assert.ok(here.includes(later) && here.includes(other));
    // Many linked entries "gone" at once (another workspace or key): nothing is removed, and it says so
    for (let i = 0; i < 25; i++) {
      await pool.query(`insert into entries(user_id,description,project_id,billable,start,"end",tz,day,clockify_id)
        values($1,'old',$2,1,$3,$4,0,$5,$6)`, [ids[RUTH], project, t0 - 3600 * (i + 2), t0 - 3600 * (i + 1), new Date((t0 - 3600 * (i + 2)) * 1000).toISOString().slice(0, 10), `gone${i}`]);
    }
    [, r] = await call(AVI, "POST", "clockify", { days: 7 });
    assert.equal(r.removed, 0);
    assert.match(r.error, /25 linked entries no longer exist, so none were removed/);
    assert.equal((await pool.query("select count(*)::int n from entries where clockify_id like 'gone%'")).rows[0].n, 25);
  } finally {
    Object.assign(clockify, real);
  }
});

test("a forgotten timer can still be stopped or deleted, and only one timer runs at a time", async () => {
  const started = Math.floor(Date.now() / 1000) - 15 * 86400; // two weeks ago, past the 10-day lock
  const { rows: [row] } = await pool.query(`insert into entries(user_id,description,project_id,billable,start,"end",tz,day)
    values($1,'forgot this',$2,1,$3,null,0,$4) returning id`, [ids[RUTH], project, started, new Date(started * 1000).toISOString().slice(0, 10)]);
  const running = { description: "forgot this", project_id: project, tag_ids: [tag], tz: 0 };
  // a new timer is refused while it runs, by the code and by the database itself
  assert.equal(await status(RUTH, "POST", "entries", { ...running, start: Math.floor(Date.now() / 1000), end: null }), 409);
  await assert.rejects(pool.query(`insert into entries(user_id,start,"end",tz,day) values($1,1,null,0,'2026-01-01')`, [ids[RUTH]]));
  // stopping it now would be two weeks long: the message says what to do
  const [code, body] = await call(RUTH, "PUT", `entries/${row.id}`, { ...running, start: started, end: Math.floor(Date.now() / 1000) });
  assert.equal(code, 400);
  assert.match(body.error, /more than 24 hours/);
  // moving its start later is not allowed for old time in general, but it is allowed to rescue a running timer
  const fixed = started + 3600;
  assert.equal(await status(RUTH, "PUT", `entries/${row.id}`, { ...running, start: fixed, end: fixed + 1800 }), 200);
  // once stopped it is ordinary old time again, locked for a member
  assert.equal(await status(RUTH, "DELETE", `entries/${row.id}`), 409);
  // a forgotten timer can also just be deleted
  const { rows: [again] } = await pool.query(`insert into entries(user_id,description,project_id,billable,start,"end",tz,day)
    values($1,'forgot again',$2,1,$3,null,0,$4) returning id`, [ids[RUTH], project, started, new Date(started * 1000).toISOString().slice(0, 10)]);
  assert.equal(await status(RUTH, "DELETE", `entries/${again.id}`), 200);
});

test("rate start dates must be real days", async () => {
  assert.equal(await status(CALEB, "PUT", `rates/${ids[RUTH]}`, { billable: 100, cost: 50, from: "2026-02-30" }), 400);
  assert.equal(await status(CALEB, "PUT", `rates/${ids[RUTH]}`, { billable: 100, cost: 50, from: "2026-02-28" }), 200);
});

test("API keys pasted into the app are checked, stored, and never sent back", async () => {
  const { clockify } = await import("../src/clockify.mts");
  const { hubspot } = await import("../src/hubspot.mts");
  const real = [clockify.fetch, hubspot.fetch];
  try {
    clockify.fetch = async (url, init) => init.headers["X-Api-Key"] === "good-clockify-key-1234"
      ? Response.json([{ id: "aa11", name: "One" }, { id: "bb22", name: "Two" }]) : Response.json({ message: "no" }, { status: 401 });
    hubspot.fetch = async (url, init) => init.headers.Authorization === "Bearer good-hubspot-token-9876"
      ? Response.json({ results: [] }) : Response.json({ message: "no" }, { status: 401 });
    assert.equal(await status(RUTH, "PUT", "clockify", { key: "good-clockify-key-1234" }), 403); // members cannot
    assert.equal(await status(AVI, "PUT", "clockify", { key: "wrong" }), 502); // refused by Clockify: not saved
    assert.equal((await call(AVI, "GET", "clockify"))[1].connected, false);
    assert.equal(await status(AVI, "PUT", "clockify", { key: "has a space" }), 400);
    assert.equal(await status(AVI, "PUT", "clockify", { key: " good-clockify-key-1234 " }), 200);
    let seen = (await call(AVI, "GET", "clockify"))[1];
    assert.deepEqual([seen.connected, seen.hint, seen.from_app, seen.workspaces.length, seen.workspace], [true, "1234", true, 2, ""]);
    assert.ok(!JSON.stringify(seen).includes("good-clockify"));
    assert.equal(await status(AVI, "POST", "clockify", {}), 400); // two workspaces: has to choose first
    assert.equal(await status(AVI, "PUT", "clockify", { workspace: "bb22" }), 200);
    assert.equal((await call(AVI, "GET", "clockify"))[1].workspace, "bb22");
    assert.equal(await status(AVI, "PUT", "hubspot", { key: "nope" }), 502);
    assert.equal(await status(AVI, "PUT", "hubspot", { key: "good-hubspot-token-9876" }), 200);
    seen = (await call(AVI, "GET", "hubspot"))[1];
    assert.deepEqual([seen.connected, seen.hint, seen.from_app], [true, "9876", true]);
    for (const who of [AVI, RUTH]) { // nobody's start-up data or log carries a key
      const all = JSON.stringify((await call(who, "GET", "bootstrap"))[1]) + JSON.stringify((await call(AVI, "GET", "audit"))[1]);
      assert.ok(!all.includes("good-clockify") && !all.includes("good-hubspot"));
    }
    assert.equal(await status(AVI, "PUT", "clockify", { key: "" }), 200); // disconnect
    assert.equal((await call(AVI, "GET", "clockify"))[1].connected, false);
    assert.equal(await status(AVI, "PUT", "hubspot", { key: "" }), 200);
    assert.equal((await call(AVI, "GET", "hubspot"))[1].connected, false);
  } finally {
    [clockify.fetch, hubspot.fetch] = real;
  }
});

test("notifications go where the settings say, once, and never leak the keys", async () => {
  const { outbox, run } = await import("../src/notify.mts");
  const { Db } = await import("../src/core.mts");
  const real = outbox.fetch; outbox.gap = 0;
  const slack = [], mail = [];
  const db = new Db(pool);
  try {
    outbox.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      if (url === "https://hooks.slack.com/services/T0/B0/abcd") slack.push(body.text);
      else if (url === "https://api.resend.com/emails" && init.headers.Authorization === "Bearer re_test_9999") mail.push(body);
      else return new Response("no", { status: 401 });
      return Response.json({});
    };
    assert.equal(await status(RUTH, "GET", "notify"), 403);
    assert.equal(await status(AVI, "POST", "notify", {}), 400); // nothing set up yet
    assert.equal(await status(AVI, "PUT", "notify", { slack: "https://evil.example/x" }), 400);
    assert.equal(await status(AVI, "PUT", "notify", { slack: "https://hooks.slack.com/services/T0/B0/abcd", resend: "re_test_9999" }), 200);
    const kinds = { log: { slack: true, email: true, day: 5, hour: 15, hours: 30 }, submit: { slack: true, email: false, day: 1, hour: 9 },
      decided: { slack: false, email: true }, retainer: { slack: true, email: false, levels: "100, 50,abc" }, timer: { slack: true, email: true, hours: 10 } };
    assert.equal(await status(AVI, "PUT", "notify", { config: { zone: "Mars/Nowhere", from: "t@x.io", kinds } }), 400);
    assert.equal(await status(AVI, "PUT", "notify", { config: { zone: "UTC", from: "Amplify Time <time@amplifyops.io>", kinds } }), 200);
    const seen = (await call(AVI, "GET", "notify"))[1];
    assert.deepEqual([seen.slack, seen.slack_hint, seen.resend_hint, seen.config.kinds.retainer.levels], [true, "abcd", "9999", "50,100"]);
    assert.ok(!JSON.stringify(seen).includes("re_test") && !JSON.stringify(seen).includes("hooks.slack"));
    // test message: Slack and one email to the admin who asked
    assert.deepEqual((await call(AVI, "POST", "notify", {}))[1].problems, []);
    assert.deepEqual([slack.length, mail.length, mail[0].to[0], mail[0].from], [1, 1, emails[AVI], "Amplify Time <time@amplifyops.io>"]);
    // approve a week: only that person is emailed
    const body = entry(8);
    await call(RUTH, "POST", "entries", body);
    const week = weekOf(localDay(body.start, 0));
    await call(RUTH, "POST", "weeks", { week, action: "submit" });
    await call(AVI, "POST", "weeks", { week, action: "approve", user_id: ids[RUTH] });
    assert.deepEqual([mail.length, mail[1].to[0], slack.length], [2, emails[RUTH], 1]);
    assert.match(mail[1].subject, /approved/);
    // Friday 16:00 UTC: everyone under 30 hours gets one email, Slack gets one list; an hour later nothing more
    const friday = Date.UTC(2031, 0, 3, 16);
    let r = await run(db, friday);
    const active = (await pool.query("select count(*)::int n from users where active=1")).rows[0].n;
    assert.equal(r.sent.log, active);
    assert.deepEqual([mail.length, slack.length], [2 + active, 2]);
    r = await run(db, friday + 3600e3);
    assert.deepEqual([r.sent.log, mail.length, slack.length], [undefined, 2 + active, 2]);
    // a retainer passing 50% alerts Slack once
    await pool.query("update projects set estimate_hours=1, estimate_monthly=1 where id=$1", [project]);
    const now = Date.now();
    await call(RUTH, "POST", "entries", entry(0, { start: Math.floor(now / 1000) - 2400, end: Math.floor(now / 1000) - 300 })); // 35 minutes
    r = await run(db, now);
    assert.equal(r.sent.retainer, 1);
    assert.match(slack.at(-1), /58% of its retainer/);
    assert.equal((await run(db, now)).sent.retainer, undefined);
    // a timer left running for 11 hours
    await call(JAMES, "POST", "entries", { ...entry(), start: Math.floor(now / 1000) - 11 * 3600, end: null });
    r = await run(db, now);
    assert.equal(r.sent.timer, 1);
    assert.equal(mail.at(-1).to[0], emails[JAMES]);
    assert.equal((await run(db, now)).sent.timer, undefined);
    // a broken Slack address is reported, and approving a week still works
    outbox.fetch = async () => new Response("gone", { status: 404 });
    assert.match((await call(AVI, "POST", "notify", {}))[1].problems.join(" "), /Slack refused \(404\)/);
    assert.equal(await status(AVI, "POST", "weeks", { week, action: "reject", user_id: ids[RUTH] }), 200);
    const all = JSON.stringify((await call(RUTH, "GET", "bootstrap"))[1]) + JSON.stringify((await call(AVI, "GET", "audit"))[1]);
    assert.ok(!all.includes("re_test") && !all.includes("hooks.slack"));
  } finally {
    outbox.fetch = real;
  }
});

test("client logos: admins set them, people see only their own clients' logos, and only pictures are taken", async () => {
  const boot = (await call(RUTH, "GET", "bootstrap"))[1];
  const client = boot.projects[0].client_id;
  const png = "data:image/png;base64,iVBORw0KGgo=";
  assert.equal(await status(RUTH, "PUT", `logos/${client}`, { data: png }), 403);
  assert.equal(await status(DANIEL, "PUT", `logos/${client}`, { data: "data:text/html;base64,PHNjcmlwdD4=" }), 400);
  assert.equal(await status(DANIEL, "PUT", `logos/${client}`, { data: "javascript:alert(1)" }), 400);
  assert.equal(await status(DANIEL, "PUT", `logos/${client}`, { data: "data:image/png;base64," + "A".repeat(400_000) }), 400);
  assert.equal(await status(DANIEL, "PUT", `logos/${client}`, { data: "data:image/png;base64," + "A".repeat(300_000) }), 200);
  assert.equal(await status(DANIEL, "PUT", `logos/${client}`, { data: png }), 200);
  assert.deepEqual((await call(RUTH, "GET", "logos"))[1], [{ client_id: client, data: png }]);
  const other = (await call(DANIEL, "POST", "clients", { name: "Hidden client" }))[1].id;
  await call(DANIEL, "PUT", `logos/${other}`, { data: png });
  assert.equal((await call(RUTH, "GET", "logos"))[1].length, 1); // not a client of hers
  assert.equal((await call(DANIEL, "GET", "logos"))[1].length, 2);
  assert.equal(await status(DANIEL, "DELETE", `logos/${client}`), 200);
  assert.equal((await call(DANIEL, "GET", "logos"))[1].length, 1);
});

test("utilization targets: everyone reads them, only admins change them, bad numbers are refused", async () => {
  assert.deepEqual((await call(RUTH, "GET", "bootstrap"))[1].utilization, { target: 75, hours: 40, weekly: {} });
  assert.equal(await status(RUTH, "PUT", "utilization", { target: 50 }), 403);
  for (const target of [-1, 101, "", "abc"]) assert.equal(await status(DANIEL, "PUT", "utilization", { target }), 400);
  assert.equal(await status(DANIEL, "PUT", "utilization", { target: 80, hours: 37.5 }), 200);
  await call(DANIEL, "PUT", "utilization", { user_id: ids[RUTH], weekly: 20 });
  assert.deepEqual((await call(RUTH, "GET", "bootstrap"))[1].utilization, { target: 80, hours: 37.5, weekly: { [ids[RUTH]]: 20 } });
  await call(DANIEL, "PUT", "utilization", { user_id: ids[RUTH], weekly: "" }); // back to the standard week
  assert.deepEqual((await call(DANIEL, "GET", "bootstrap"))[1].utilization.weekly, {});
});

test("a group's team manager sees and approves that group's time; groups can be renamed and deleted", async () => {
  const group = (await call(DANIEL, "POST", "groups", { name: "Delivery" }))[1].id;
  await call(DANIEL, "PUT", `groups/${group}`, { user_ids: [ids[RUTH], ids[JAMES]] });
  const body = entry(1);
  await call(RUTH, "POST", "entries", body);
  assert.equal((await call(JAMES, "GET", `entries?user=${ids[RUTH]}`))[1].length, 0); // not a manager yet
  assert.equal(await status(RUTH, "PUT", `groups/${group}`, { manager_ids: [ids[JAMES]] }), 403);
  assert.equal(await status(DANIEL, "PUT", `groups/${group}`, { manager_ids: [ids[JAMES]] }), 200);
  assert.equal((await call(JAMES, "GET", `entries?user=${ids[RUTH]}`))[1].length, 1);
  assert.ok((await call(JAMES, "GET", "bootstrap"))[1].team.includes(ids[RUTH]));
  assert.ok(!(await call(JAMES, "GET", "bootstrap"))[1].team.includes(ids[JAMES])); // never their own manager
  const week = weekOf(localDay(body.start, 0));
  await call(RUTH, "POST", "weeks", { week, action: "submit" });
  assert.equal(await status(JAMES, "POST", "weeks", { week, action: "approve", user_id: ids[RUTH] }), 200);
  assert.equal(await status(DANIEL, "PUT", `groups/${group}`, { name: "Delivery team" }), 200);
  assert.ok((await call(DANIEL, "GET", "bootstrap"))[1].groups.some((g) => g.name === "Delivery team"));
  assert.equal(await status(DANIEL, "DELETE", `groups/${group}`), 200);
  assert.equal((await call(JAMES, "GET", `entries?user=${ids[RUTH]}`))[1].length, 0);
  assert.equal((await call(RUTH, "GET", "entries"))[1].length, 1); // her time stays
});

test("project templates and amounts: admins only, amounts only with rate access", async () => {
  assert.equal(await status(RUTH, "PUT", "templates", { ids: [project] }), 403);
  assert.equal(await status(DANIEL, "PUT", "templates", { ids: "x" }), 400);
  assert.deepEqual((await call(DANIEL, "PUT", "templates", { ids: [project, project] }))[1], [project]);
  assert.deepEqual((await call(RUTH, "GET", "bootstrap"))[1].project_templates, [project]);
  await call(CALEB, "PUT", `rates/${ids[RUTH]}`, { billable: 120, cost: 50 });
  await call(RUTH, "POST", "entries", entry(0, { billable: true, project_id: project }));
  assert.ok(!("project_amounts" in (await call(RUTH, "GET", "bootstrap"))[1]));
  assert.equal((await call(DANIEL, "GET", "bootstrap"))[1].project_amounts[project], 40); // 20 minutes at $120
});

test("reminders: admins set rules, bad rules are refused, and people under capacity are told once", async () => {
  const { outbox, run } = await import("../src/notify.mts");
  const { Db } = await import("../src/core.mts");
  const real = outbox.fetch, mail = [], slack = []; outbox.gap = 0;
  try {
    outbox.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      (url.includes("resend") ? mail : slack).push(body);
      return Response.json({});
    };
    await call(AVI, "PUT", "notify", { slack: "https://hooks.slack.com/services/T0/B0/abcd", resend: "re_test_9999" });
    await call(AVI, "PUT", "notify", { config: { zone: "UTC", from: "Time <time@amplifyops.io>", kinds: {} } });
    assert.equal(await status(RUTH, "PUT", "reminders", { reminders: [] }), 403);
    for (const bad of [{ compare: "sideways" }, { amount: -1 }, { period: "yearly" }, { to: "everyone" }]) {
      const rule = { everyone: true, compare: "less", amount: "capacity", period: "weekly", to: "them", email: true, ...bad };
      assert.equal(await status(DANIEL, "PUT", "reminders", { reminders: [rule] }), 400);
    }
    const rules = (await call(DANIEL, "PUT", "reminders", { reminders: [
      { users: [ids[RUTH]], compare: "less", amount: "capacity", period: "weekly", to: "them", email: true, slack: true },
      { everyone: true, compare: "more", amount: 1, period: "weekly", to: "admins", email: false, slack: true }] }))[1];
    assert.equal(rules.length, 2);
    assert.deepEqual((await call(DANIEL, "GET", "bootstrap"))[1].reminders, rules);
    assert.ok(!("reminders" in (await call(RUTH, "GET", "bootstrap"))[1]));
    // Ruth logs 2 hours last week; on Monday 9:00 UTC she hears she is under her 40h
    // the Monday of this week at 9:00 UTC, and the Thursday of the week before (recent enough to log)
    const thisWeek = weekOf(new Date().toISOString().slice(0, 10));
    const monday = Date.parse(`${thisWeek}T09:00:00Z`) + 86400_000, tuesday = Date.parse(`${thisWeek}T10:00:00Z`) / 1000 - 3 * 86400; // Thursday of last week
    assert.deepEqual((await call(RUTH, "POST", "entries", entry(0, { start: tuesday, end: tuesday + 7200 })))[0], 200);
    const db = new Db(pool);
    await run(db, monday);
    const toRuth = mail.filter((m) => m.to[0] === emails[RUTH]);
    assert.equal(toRuth.length, 1);
    assert.match(toRuth[0].text, /2\.0h .* under the 40\.0h/);
    assert.equal(slack.length, 2); // one list per rule: Ruth under, and Ruth over 1h
    await run(db, monday + 3600_000); // an hour later: nothing again
    assert.equal(mail.filter((m) => m.to[0] === emails[RUTH]).length, 1);
    assert.equal(slack.length, 2);
  } finally {
    outbox.fetch = real;
  }
});

test("approvals: weekly totals follow who may see them, and reminders go to the right people", async () => {
  const { outbox } = await import("../src/notify.mts");
  const real = outbox.fetch, mail = []; outbox.gap = 0;
  try {
    outbox.fetch = async (url, init) => { if (url.includes("resend")) mail.push(JSON.parse(init.body)); return Response.json({}); };
    const body = entry(1);
    await call(RUTH, "POST", "entries", body);
    const week = weekOf(localDay(body.start, 0));
    const today = new Date().toISOString().slice(0, 10);
    const all = (await call(DANIEL, "GET", `weektotals?from=${week}&to=${today}`))[1];
    assert.deepEqual(all.find((t) => t.user_id === ids[RUTH]), { user_id: ids[RUTH], week, seconds: 1200 });
    assert.ok((await call(JAMES, "GET", `weektotals?from=${week}&to=${today}`))[1].every((t) => t.user_id === ids[JAMES])); // only their own
    assert.equal(await status(DANIEL, "GET", "weektotals?from=bad&to=x"), 400);
    // nothing set up yet, then email set up
    assert.equal(await status(DANIEL, "POST", "remind", { kind: "submit", user_ids: [ids[RUTH]], weeks: [week] }), 400);
    await call(AVI, "PUT", "notify", { resend: "re_test_9999" });
    await call(AVI, "PUT", "notify", { config: { zone: "UTC", from: "Time <time@amplifyops.io>", kinds: {} } });
    assert.equal(await status(JAMES, "POST", "remind", { kind: "submit", user_ids: [ids[RUTH]], weeks: [week] }), 400); // not his team
    assert.equal(await status(DANIEL, "POST", "remind", { kind: "nag", user_ids: [ids[RUTH]], weeks: [week] }), 400);
    assert.equal((await call(DANIEL, "POST", "remind", { kind: "submit", user_ids: [ids[RUTH]], weeks: [week] }))[1].emails, 1);
    assert.deepEqual([mail.length, mail[0].to[0]], [1, emails[RUTH]]);
    // remind to approve: with a group manager, only that manager hears; without one, the admins do
    const group = (await call(DANIEL, "POST", "groups", { name: "Ops" }))[1].id;
    await call(DANIEL, "PUT", `groups/${group}`, { user_ids: [ids[RUTH]], manager_ids: [ids[JAMES]] });
    await call(DANIEL, "POST", "remind", { kind: "approve", user_ids: [ids[RUTH]], weeks: [week] });
    assert.deepEqual(mail.slice(1).map((m) => m.to[0]), [emails[JAMES]]);
  } finally {
    outbox.fetch = real;
  }
});

test("monthly client reports: admins set them up, amounts stay with rate access, and the 1st sends last month once", async () => {
  const { outbox, run } = await import("../src/notify.mts");
  const { Db } = await import("../src/core.mts");
  const real = outbox.fetch, mail = []; outbox.gap = 0;
  outbox.fetch = async (url, init) => { if (url.includes("resend")) mail.push(JSON.parse(init.body)); return Response.json({}); };
  try {
    const boot = (await call(CALEB, "GET", "bootstrap"))[1];
    const client = boot.projects.find((p) => p.id === project).client_id;
    const thisMonth = new Date().toISOString().slice(0, 7);
    const lastMonth = new Date(Date.UTC(+thisMonth.slice(0, 4), +thisMonth.slice(5, 7) - 2, 15)).toISOString().slice(0, 7);
    // two hours of Ruth's time last month, at $100 an hour
    await call(CALEB, "PUT", `rates/${ids[RUTH]}`, { billable: 100, cost: 40, from: "all" });
    const start = Date.parse(`${lastMonth}-10T14:00:00Z`) / 1000;
    const { rows: [e] } = await pool.query(`insert into entries(user_id,description,project_id,billable,start,"end",tz,day,area)
      values($1,'Workflow <cleanup>',$2,1,$3,$4,0,$5,'Marketing Ops') returning id`, [ids[RUTH], project, start, start + 7200, `${lastMonth}-10`]);
    await pool.query("insert into entry_tags values($1,$2)", [e.id, tag]);

    // only admins; addresses are checked; amounts only by someone with rate access
    assert.equal(await status(RUTH, "GET", "reportschedules"), 403);
    assert.equal(await status(AVI, "PUT", `reportschedules/${client}`, { recipients: "not-an-address" }), 400);
    assert.equal(await status(AVI, "PUT", `reportschedules/${client}`, { active: true, review: false, recipients: "" }), 400);
    assert.equal(await status(AVI, "PUT", `reportschedules/${client}`, { active: true, review: false, recipients: "Pat@Client.com, lee@client.com" }), 200);
    assert.equal(await status(AVI, "PUT", `reportschedules/${client}`, { amounts: true }), 403); // Avi has no rate access
    let [, s] = await call(CALEB, "PUT", `reportschedules/${client}`, { amounts: true });
    assert.deepEqual([s.active, s.review, s.amounts, s.recipients], [1, 0, 1, ["pat@client.com", "lee@client.com"]]);

    // the preview: the client's month, text made safe, amounts only for rate access
    let [, p] = await call(CALEB, "GET", `reportpreview/${client}?month=${lastMonth}`);
    assert.match(p.html, /Workflow &lt;cleanup&gt;/);
    assert.match(p.html, /Marketing Ops/);
    assert.match(p.html, /\$200\.00/);
    [, p] = await call(AVI, "GET", `reportpreview/${client}?month=${lastMonth}`);
    assert.doesNotMatch(p.html, /\$200\.00/);
    assert.equal(await status(AVI, "POST", `reportsend/${client}`, { month: lastMonth, to: "me" }), 403); // it has amounts
    assert.equal(await status(CALEB, "GET", `reportpreview/${client}?month=2026-13`), 400);

    // email is not set up yet: the 1st passes without marking anything, so the report still goes once it is
    const db = new Db(pool);
    const first = Date.parse(`${thisMonth}-01T15:00:00Z`); // 10am in New York
    await run(db, first);
    assert.equal(mail.length, 0);
    await pool.query(`insert into settings(key,value) values('notify_resend','re_test'), ('notify','{"from":"time@amplifyops.io"}')`);
    const r = await run(new Db(pool), first);
    assert.equal(r.sent["client report"], 2);
    assert.deepEqual(mail.map((m) => m.to[0]).sort(), ["lee@client.com", "pat@client.com"]);
    assert.match(mail[0].subject, /time report for/);
    assert.match(mail[0].html, /2\.00/);
    await run(new Db(pool), first + 3600e3); // an hour later: not again
    assert.equal(mail.length, 2);

    // review mode: the copy goes to admins with rate access only (amounts are on), marked for review
    mail.length = 0;
    await call(CALEB, "PUT", `reportschedules/${client}`, { review: true });
    const [code, sent] = await call(CALEB, "POST", `reportsend/${client}`, { month: lastMonth });
    assert.equal(code, 200);
    const admins = (await pool.query("select email from users where active=1 and role<>'member' and can_rates=1")).rows.map((u) => u.email).sort();
    assert.deepEqual(sent.to.sort(), admins);
    assert.match(mail[0].subject, /^\[For review\]/);
    assert.match(mail[0].html, /forward this to pat@client\.com, lee@client\.com/);
  } finally {
    outbox.fetch = real;
  }
});

test("time off: admins add it, weekends are skipped, people see their own and holidays, and it lowers available hours", async () => {
  const { offHours } = await import("../src/planning.mts");
  const { Db } = await import("../src/core.mts");
  // Monday 2026-12-14 to Sunday 2026-12-20: five workdays
  assert.equal(await status(RUTH, "POST", "timeoff", { user_id: ids[RUTH], from: "2026-12-14", to: "2026-12-20" }), 403);
  let [code, out] = await call(AVI, "POST", "timeoff", { user_id: ids[RUTH], from: "2026-12-14", to: "2026-12-20", kind: "pto", note: "Ski trip" });
  assert.deepEqual([code, out.days], [200, 5]);
  assert.equal(await status(AVI, "POST", "timeoff", { user_id: ids[RUTH], from: "2026-12-19", to: "2026-12-20" }), 400); // weekend only
  assert.equal(await status(AVI, "POST", "timeoff", { user_id: null, from: "2026-12-25", kind: "pto" }), 400); // everyone = holiday
  assert.equal(await status(AVI, "POST", "timeoff", { user_id: ids[JAMES], from: "2026-12-30", to: "2026-12-29" }), 400);
  assert.equal(await status(AVI, "POST", "timeoff", { user_id: null, from: "2026-12-25", kind: "holiday", note: "Christmas" }), 200);
  assert.equal(await status(AVI, "POST", "timeoff", { user_id: ids[JAMES], from: "2026-12-16", hours: 4, kind: "sick" }), 200);
  // Ruth sees her own and the holiday, not James's sick half-day
  const mine = (await call(RUTH, "GET", "bootstrap"))[1].time_off;
  assert.deepEqual([mine.filter((t) => t.user_id === ids[RUTH]).length, mine.filter((t) => t.user_id === null).length, mine.some((t) => t.user_id === ids[JAMES])], [5, 1, false]);
  // hours off: a full day is the week / 5 (40h standard), the holiday counts for everyone, part days as given
  const off = await offHours(new Db(pool), "2026-12-14", "2026-12-31");
  assert.deepEqual([off.get(ids[RUTH]), off.get(ids[JAMES]), off.get(ids[AVI])], [48, 12, 8]);
  // a range is removed in one go
  assert.equal(await status(RUTH, "DELETE", `timeoff/${out.batch}`), 403);
  assert.equal(await status(AVI, "DELETE", `timeoff/${out.batch}`), 200);
  assert.equal((await offHours(new Db(pool), "2026-12-14", "2026-12-18")).get(ids[RUTH]), undefined);
});

test("planning: admins and team managers plan their people's weeks, against tracked time and time off", async () => {
  const week = weekOf(localDay(Math.floor(Date.now() / 1000), 0));
  const lastWeek = new Date(Date.parse(`${week}T00:00:00Z`) - 7 * 86400e3).toISOString().slice(0, 10);
  await call(RUTH, "POST", "entries", entry());
  assert.equal(await status(RUTH, "PUT", "plans", { week, user_id: ids[RUTH], project_id: project, hours: 10 }), 403);
  assert.equal(await status(AVI, "PUT", "plans", { week, user_id: ids[RUTH], project_id: project, hours: 200 }), 400);
  assert.equal(await status(AVI, "PUT", "plans", { week: lastWeek, user_id: ids[RUTH], project_id: project, hours: 12 }), 200);
  assert.equal(await status(AVI, "PUT", "plans", { week: lastWeek, user_id: ids[JAMES], project_id: project, hours: 6 }), 200);
  // copying last week fills this week, without touching anything already planned
  assert.equal(await status(AVI, "PUT", "plans", { week, user_id: ids[RUTH], project_id: project, hours: 10 }), 200);
  assert.equal((await call(AVI, "POST", "plans", { week }))[1].copied, 1); // only James's row; Ruth's stays 10
  let [, r] = await call(AVI, "GET", `plans?week=${week}`);
  assert.deepEqual(r.plans.map((p) => [p.user_id, p.hours]).sort(), [[ids[RUTH], 10], [ids[JAMES], 6]].sort());
  assert.equal(r.actual.find((a) => a.user_id === ids[RUTH]).seconds, 1200); // tracked this week
  // everyone reads their own plan (the My week panel), and only their own
  assert.deepEqual((await call(RUTH, "GET", `plans?week=${week}`))[1].plans.map((p) => p.user_id), [ids[RUTH]]);
  assert.deepEqual((await call(AVI, "GET", `plans?week=${week}&mine=1`))[1].plans, []);
  // a team manager sees and plans only their people
  await call(AVI, "PUT", `team/${ids[JAMES]}`, { user_ids: [ids[RUTH]] });
  [, r] = await call(JAMES, "GET", `plans?week=${week}`);
  assert.deepEqual([...new Set(r.plans.map((p) => p.user_id))].sort(), [ids[RUTH], ids[JAMES]].sort()); // Ruth and himself
  assert.equal(await status(JAMES, "PUT", "plans", { week, user_id: ids[RUTH], project_id: project, hours: 8 }), 200);
  assert.equal(await status(JAMES, "PUT", "plans", { week, user_id: ids[AVI], project_id: project, hours: 8 }), 403);
  // blank hours removes the row
  assert.equal(await status(AVI, "PUT", "plans", { week, user_id: ids[RUTH], project_id: project, hours: "" }), 200);
  assert.equal((await call(AVI, "GET", `plans?week=${week}`))[1].plans.some((p) => p.user_id === ids[RUTH]), false);
});

test("invoice export: rate access only, billable amount at each person's rate, and retainer overage", async () => {
  const month = "2026-11";
  await call(CALEB, "PUT", `rates/${ids[RUTH]}`, { billable: 100, cost: 40, from: "all" });
  // a 10-hour monthly retainer with 12 billable hours in November
  await pool.query("update projects set estimate_monthly=1, estimate_hours=10 where id=$1", [project]);
  for (let i = 0; i < 4; i++) {
    const start = Date.parse(`${month}-0${i + 2}T14:00:00Z`) / 1000;
    await pool.query(`insert into entries(user_id,description,project_id,billable,start,"end",tz,day) values($1,'work',$2,1,$3,$4,0,$5)`,
      [ids[RUTH], project, start, start + 3 * 3600, `${month}-0${i + 2}`]);
  }
  assert.equal(await status(AVI, "GET", `invoice.csv?month=${month}`), 403);
  assert.equal(await status(CALEB, "GET", "invoice.csv?month=2026-13"), 400);
  const [code, csv] = await call(CALEB, "GET", `invoice.csv?month=${month}`);
  assert.equal(code, 200);
  const lines = csv.trim().split(/\r?\n/);
  assert.match(lines[0], /^Client,Project,Type,Hours,Billable hours,Billable amount,Monthly allocation,Hours over allocation,Amount over allocation/);
  const row = lines.find((l) => l.includes("Monthly retainer"));
  assert.match(row, /,12\.00,12\.00,1200\.00,10\.00,2\.00,200\.00,/);
});

test("moving off Clockify: side-by-side check, the switch, the copy to Clockify, and going back", async () => {
  const { clockify } = await import("../src/clockify.mts");
  const real = { ...clockify };
  const boot0 = (await call(RUTH, "GET", "bootstrap"))[1];
  const projName = boot0.projects[0].name, tagName = boot0.tags[0].name, otherTag = boot0.tags[1].id;
  const t0 = Math.floor(Date.now() / 1000) - 2 * 86400;
  const iso = (s) => new Date(s * 1000).toISOString();
  let next = 1;
  const store = new Map(); // what Clockify holds for Ruth
  const put = (id, start, end, description) => store.set(id, { id, description, billable: true, timeInterval: { start: iso(start), end: iso(end) },
    project: { name: projName }, tags: [{ name: tagName }] });
  put("c1", t0, t0 + 1800, "kept in both");
  put("c2", t0 + 3600, t0 + 5400, "to delete later");
  try {
    clockify.key = () => "k";
    clockify.workspace = () => "w1";
    clockify.fetch = async (url, init) => {
      const path = url.replace("https://api.clockify.me/api/v1", "");
      const m = init.method;
      if (path.startsWith("/workspaces/w1/users")) return Response.json([{ id: "u-ruth", email: emails[RUTH], settings: { timeZone: "UTC" } }]);
      if (path.startsWith("/workspaces/w1/user/u-ruth/time-entries") && m === "GET") return Response.json([...store.values()]);
      if (path.startsWith("/workspaces/w1/projects")) return Response.json([{ id: "p1", name: projName }]);
      if (path.startsWith("/workspaces/w1/tags")) return Response.json([{ id: "t1", name: tagName }]);
      if (path.startsWith("/workspaces/w1/approval-requests")) return Response.json([]);
      const body = init.body ? JSON.parse(init.body) : null;
      const asEntry = (id) => ({ id, description: body.description, billable: body.billable, timeInterval: { start: body.start, end: body.end },
        project: body.projectId === "p1" ? { name: projName } : null, tags: body.tagIds.map((t) => (t === "t1" ? { name: tagName } : { name: "?" })) });
      if (path === "/workspaces/w1/user/u-ruth/time-entries" && m === "POST") { const id = `n${next++}`; store.set(id, asEntry(id)); return Response.json({ id }, { status: 201 }); }
      const one = /^\/workspaces\/w1\/time-entries\/([^?]+)/.exec(path)?.[1];
      if (one && m === "PUT") { if (!store.has(one)) return Response.json({ message: "no" }, { status: 404 }); store.set(one, asEntry(one)); return Response.json({ id: one }); }
      if (one && m === "DELETE") { const had = store.delete(one); return had ? Response.json({}) : Response.json({ message: "no" }, { status: 404 }); }
      if (one) return store.has(one) ? Response.json({ ...store.get(one), userId: "u-ruth" }) : Response.json({ message: "gone" }, { status: 404 });
      return Response.json({ message: `unexpected ${m} ${path}` }, { status: 404 });
    };
    // Clockify is the master: its entries come in, and are locked here
    const leftover = (await call(RUTH, "POST", "entries", { description: "old CSV leftover", project_id: project, tag_ids: [tag], start: t0 + 9000, end: t0 + 9600, tz: 0 }))[1];
    await call(AVI, "POST", "clockify", { days: 7 });
    const linked = async () => (await call(RUTH, "GET", "entries"))[1].filter((e) => e.clockify_id);
    const [c1, c2] = (await linked()).sort((a, b) => a.start - b.start);
    assert.equal((await call(RUTH, "GET", "bootstrap"))[1].clockify_master, true);
    assert.equal(await status(RUTH, "PUT", `entries/${c1.id}`, { ...c1, description: "x" }), 409);

    // the side-by-side check: entry by entry, changes nothing
    assert.equal(await status(RUTH, "POST", "clockify", { check: true }), 403);
    let check = (await call(AVI, "POST", "clockify", { check: true, days: 30 }))[1];
    assert.deepEqual([check.same, check.different, check.only_there, check.only_here], [2, 0, 0, 1]);
    assert.equal(check.list.only_here[0].description, "old CSV leftover");
    assert.deepEqual(check.people.map((p) => [p.name, p.theirs, p.here]), [[RUTH, 3600, 4200]]);
    let list = (await call(AVI, "GET", "clockify"))[1].checklist;
    assert.equal(list.find((i) => i.key === "match").ok, false);
    assert.equal(list.find((i) => i.key === "signin").detail.includes(RUTH), false); // Ruth has used the app
    assert.equal(list.find((i) => i.key === "signin").detail.includes(JAMES), true); // James has not
    await call(RUTH, "DELETE", `entries/${leftover.id}`);
    check = (await call(AVI, "POST", "clockify", { check: true, days: 30 }))[1];
    assert.deepEqual([check.same, check.only_here], [2, 0]);
    assert.equal((await call(AVI, "GET", "clockify"))[1].checklist.find((i) => i.key === "match").ok, true);

    // the switch: only admins; afterwards everything can be changed here, and approvals happen here
    const before = (await call(RUTH, "POST", "entries", { description: "made before the switch", project_id: project, tag_ids: [tag], start: t0 + 20000, end: t0 + 20600, tz: 0 }))[1];
    assert.equal(await status(RUTH, "PUT", "clockify", { mode: "app" }), 403);
    assert.deepEqual((await call(AVI, "PUT", "clockify", { mode: "app" }))[1], { mode: "app" });
    assert.equal((await call(AVI, "GET", "clockify"))[1].mode, "app");
    assert.equal((await call(RUTH, "GET", "bootstrap"))[1].clockify_master, false);
    assert.equal(await status(RUTH, "PUT", `entries/${c1.id}`, { ...c1, description: "edited here", tag_ids: [tag] }), 200);
    assert.equal(await status(RUTH, "DELETE", `entries/${c2.id}`), 200);
    await call(RUTH, "POST", "entries", { description: "made here after", project_id: project, tag_ids: [tag], start: t0 + 30000, end: t0 + 30900, tz: 0 });

    // the copy: the edit, the deletion and the new entry reach Clockify; the entry made before the switch does not
    let r = (await call(AVI, "POST", "clockify", { days: 7 }))[1];
    assert.deepEqual([r.updated, r.removed, r.sent, r.pulled, r.waiting, r.error, r.skipped], [1, 1, 1, 0, 0, "", {}]);
    const there = [...store.values()].map((t) => t.description).sort();
    assert.deepEqual(there, ["edited here", "made here after"]);
    assert.equal((await call(RUTH, "GET", "entries"))[1].find((e) => e.id === before.id).clockify_id, null);
    r = (await call(AVI, "POST", "clockify", { days: 7 }))[1];
    assert.deepEqual([r.updated, r.removed, r.sent, r.pulled], [0, 0, 0, 0]); // nothing twice
    // someone still typed into Clockify: it is brought in, not lost
    put("c9", t0 + 40000, t0 + 40600, "typed in Clockify");
    r = (await call(AVI, "POST", "clockify", { days: 7 }))[1];
    assert.deepEqual([r.pulled, r.sent], [1, 0]);
    assert.ok((await call(RUTH, "GET", "entries"))[1].some((e) => e.description === "typed in Clockify" && e.clockify_id === "c9"));

    // going back: refused while something made here cannot reach Clockify, unless forced
    await call(RUTH, "POST", "entries", { description: "tag Clockify lacks", project_id: project, tag_ids: [otherTag], start: t0 + 50000, end: t0 + 50600, tz: 0 });
    const [code, out] = await call(AVI, "PUT", "clockify", { mode: "clockify" });
    assert.equal(code, 409);
    assert.match(out.error, /1 change made here could not be sent/);
    assert.equal((await call(AVI, "GET", "clockify"))[1].mode, "app");
    assert.deepEqual((await call(AVI, "PUT", "clockify", { mode: "clockify", force: true }))[1].mode, "clockify");
    assert.equal((await call(RUTH, "GET", "bootstrap"))[1].clockify_master, true);
  } finally {
    Object.assign(clockify, real);
  }
});

test("background jobs: a failure alerts the admins once a day until it works again, then says so", async () => {
  const { runOn, record, jobsStatus } = await import("../src/jobs.mts");
  const { outbox } = await import("../src/notify.mts");
  const realOut = outbox.fetch, posts = [];
  outbox.gap = 0;
  outbox.fetch = async (url, init) => { posts.push({ url, body: JSON.parse(init.body) }); return Response.json({}); };
  await pool.query(`insert into settings(key,value) values('notify_slack','https://hooks.slack.com/services/T/B/x'),('notify_resend','re_test'),
    ('notify', '{"from":"time@example.com"}')`);
  const client = await pool.connect();
  try {
    // nothing to do (not connected): not recorded, no alert
    assert.equal(await runOn(client, "hubspot", async () => null), null);
    // a thrown error rolls the work back, is recorded, and alerts every admin on Slack and by email
    const out = await runOn(client, "hubspot", async (db) => { await db.run("update users set name='changed' where id=?", ids[RUTH]); throw new Error("HubSpot said no"); });
    assert.deepEqual([out.ok, out.note], [false, "HubSpot said no"]);
    assert.equal((await pool.query("select name from users where id=$1", [ids[RUTH]])).rows[0].name, RUTH);
    const slack = posts.filter((p) => p.url.includes("slack")), mail = posts.filter((p) => p.url.includes("resend"));
    assert.equal(slack.length, 1);
    assert.match(slack[0].body.text, /HubSpot sync is failing.*HubSpot said no/s);
    const admins = (await pool.query("select email from users where active=1 and role<>'member'")).rows.map((r) => r.email).sort();
    assert.deepEqual(mail.map((m) => m.body.to[0]).sort(), admins);
    // failing again the same day: no new alert. A result that reports an error is a failure too.
    posts.length = 0;
    await runOn(client, "hubspot", async () => ({ error: "Rate limited" }));
    assert.equal(posts.length, 0);
    const status = (await jobsStatus(new (await import("../src/core.mts")).Db(client))).find((j) => j.job === "hubspot");
    assert.deepEqual([status.ok, status.note], [false, "Rate limited"]);
    // a day later, still failing: a reminder
    const db = new (await import("../src/core.mts")).Db(client);
    await record(db, "hubspot", { ok: false, note: "Still down" }, Math.floor(Date.now() / 1000) + 86400 + 60);
    assert.match(posts.find((p) => p.url.includes("slack")).body.text, /still failing/);
    // works again: one "works again" note, then quiet
    posts.length = 0;
    await runOn(client, "hubspot", async () => ({ services: 3 }));
    assert.match(posts.find((p) => p.url.includes("slack")).body.text, /HubSpot sync works again/);
    posts.length = 0;
    await runOn(client, "hubspot", async () => ({ services: 3 }));
    assert.equal(posts.length, 0);
    // the Notifications screen lists every job
    const jobsShown = (await call(AVI, "GET", "notify"))[1].jobs;
    assert.deepEqual(jobsShown.map((j) => [j.job, j.ok]), [["clockify", null], ["notify", null], ["hubspot", true], ["backup", null]]);
  } finally {
    client.release();
    outbox.fetch = realOut;
  }
});

test("backups: only admins with rate access get one, it holds everything but API keys, and it restores into a fresh database", async () => {
  const { dump, pack, unpack, restore } = await import("../src/backup.mts");
  const { Db } = await import("../src/core.mts");
  // some of everything
  await call(CALEB, "PUT", `rates/${ids[RUTH]}`, { billable: 120, cost: 50, from: "all" });
  for (let i = 0; i < 3; i++) await call(RUTH, "POST", "entries", entry(i + 1, { description: `work ${i}` }));
  await call(AVI, "POST", "timeoff", { user_id: ids[RUTH], from: "2026-12-14", to: "2026-12-18" });
  await call(AVI, "PUT", "plans", { week: "2026-12-13", user_id: ids[RUTH], project_id: project, hours: 12 });
  await pool.query(`insert into settings(key,value) values('clockify_key','ck-secret'),('notify_resend','re_secret'),('hubspot_token','hs'),('notify_slack','https://hooks.slack.com/services/T/B/x')`);

  assert.equal(await status(RUTH, "GET", "backup.json.gz"), 403);
  assert.equal(await status(AVI, "GET", "backup.json.gz"), 403); // an admin without rate access
  const [code, bytes, res] = await call(CALEB, "GET", "backup.json.gz");
  assert.equal(code, 200);
  assert.match(res.headers.get("content-disposition"), /amplify-time-backup-\d{4}-\d{2}-\d{2}\.json\.gz/);
  const data = unpack(bytes);
  assert.equal(data.tables.entries.rows.length, 3);
  assert.equal(data.tables.rate_history.rows.length, 1);
  assert.equal(data.tables.time_off.rows.length, 5);
  const keys = data.tables.settings.rows.map((r) => r[data.tables.settings.columns.indexOf("key")]);
  for (const k of ["clockify_key", "notify_resend", "hubspot_token", "notify_slack"]) assert.equal(keys.includes(k), false);
  assert.equal(JSON.stringify(data).includes("secret"), false);
  assert.throws(() => unpack(new Uint8Array([1, 2, 3])), /not an Amplify Time backup/);

  // restore into a fresh, empty database: everything comes back, and new records carry on after the restored ids
  const before = await dump(new Db(pool));
  await database.reset();
  await database.applyMigrations("netlify/database/migrations");
  await pool.query("insert into settings(key,value) values('clockify_key','kept-key')");
  const client = await pool.connect();
  try {
    await client.query("begin");
    const out = await restore(new Db(client), unpack(pack(data)));
    await client.query("commit");
    assert.deepEqual(out.skipped, []);
  } finally {
    client.release();
  }
  const after = await dump(new Db(pool));
  for (const t of Object.keys(before.tables)) {
    if (t === "audit") continue; // downloading the backup added a line after the snapshot above
    assert.deepEqual(after.tables[t], before.tables[t], `table ${t}`);
  }
  assert.equal((await pool.query("select value from settings where key='clockify_key'")).rows[0].value, "kept-key"); // keys already there stay
  const [made, e] = await call(RUTH, "POST", "entries", entry(0, { description: "after restore" }));
  assert.equal(made, 200);
  assert.ok(e.id > Math.max(...data.tables.entries.rows.map((r) => r[0])));
});

test("the nightly backup is emailed to the admins with rate access", async () => {
  const { outbox } = await import("../src/notify.mts");
  const realOut = outbox.fetch, mail = [];
  outbox.gap = 0;
  outbox.fetch = async (url, init) => { mail.push(JSON.parse(init.body)); return Response.json({}); };
  try {
    await call(RUTH, "POST", "entries", entry(1));
    assert.equal(await status(AVI, "POST", "notify", { backup: true }), 403);
    let r = (await call(CALEB, "POST", "notify", { backup: true }))[1];
    assert.match(r.error, /Resend key/); // email not set up yet: reported, so the job alerts
    await pool.query(`insert into settings(key,value) values('notify_resend','re_test'),('notify', '{"from":"time@example.com"}')`);
    r = (await call(CALEB, "POST", "notify", { backup: true }))[1];
    assert.equal(r.error, "");
    const rated = (await pool.query("select email from users where active=1 and role<>'member' and can_rates=1")).rows.map((u) => u.email);
    assert.deepEqual(mail.map((m) => m.to[0]).sort(), rated.sort());
    assert.match(mail[0].attachments[0].filename, /^amplify-time-backup-.*\.json\.gz$/);
    const { unpack } = await import("../src/backup.mts");
    assert.equal(unpack(Buffer.from(mail[0].attachments[0].content, "base64")).tables.entries.rows.length, 1);
    assert.equal((await call(CALEB, "GET", "notify"))[1].backup.records > 0, true);
  } finally {
    outbox.fetch = realOut;
  }
});
