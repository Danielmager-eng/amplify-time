// Sends tracked hours to HubSpot Service records. A project is linked to one Service on the HubSpot screen;
// each sync writes that project's hours onto the Service. Nothing is read back into time entries.
// The key is pasted in on the HubSpot screen and kept in the database (or set as HUBSPOT_TOKEN on Netlify).
// It is never sent back to the browser: the screen only learns its last four characters.
import { Fail, type Db } from "./core.mts";

const SERVICES = "0-162"; // HubSpot's own id for the Services object
export const FIELDS: [string, string, string][] = [
  ["amplify_hours_total", "Amplify Time: hours tracked", "number"],
  ["amplify_hours_billable", "Amplify Time: billable hours", "number"],
  ["amplify_hours_this_month", "Amplify Time: hours this month", "number"],
  ["amplify_hours_synced", "Amplify Time: last updated", "datetime"],
];
// Tests swap these for a pretend HubSpot.
let saved = ""; // read from the database at the start of each request that needs it
export const hubspot = {
  token: () => saved || process.env.HUBSPOT_TOKEN || "",
  fetch: (url: string, init: RequestInit) => fetch(url, init),
};

async function call(method: string, path: string, body?: any): Promise<any> {
  let res: Response;
  try {
    res = await hubspot.fetch(`https://api.hubapi.com${path}`, {
      method,
      headers: { Authorization: `Bearer ${hubspot.token()}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Fail(502, "Could not reach HubSpot. Try again in a minute.");
  }
  if (res.ok) return res.status === 204 ? {} : res.json();
  const said = String((await res.json().catch(() => ({})))?.message ?? "").slice(0, 300);
  if (res.status === 401) throw new Fail(502, "HubSpot did not accept the key. Check it and paste it in again.");
  if (res.status === 403) throw new Fail(502, `The HubSpot key is missing a permission (scope). HubSpot said: ${said}`);
  throw new Fail(502, `HubSpot refused (${res.status}): ${said}`);
}

/** Every Service in HubSpot as { id, name }, by name. Stops at 5000. */
export async function listServices(): Promise<{ id: string; name: string }[]> {
  const found: { id: string; name: string }[] = [];
  let after = "";
  do {
    const page = await call("GET", `/crm/v3/objects/${SERVICES}?limit=100&properties=hs_name${after && `&after=${encodeURIComponent(after)}`}`);
    for (const s of page.results ?? []) found.push({ id: String(s.id), name: s.properties?.hs_name || `Service ${s.id}` });
    after = page.paging?.next?.after ?? "";
  } while (after && found.length < 5000);
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

export async function load(db: Db) {
  saved = (await db.one("select value from settings where key='hubspot_token'"))?.value ?? "";
}
/** Saves the key an admin pasted in, after checking HubSpot accepts it for Services. An empty key disconnects. */
export async function saveKey(db: Db, key: any) {
  key = String(key ?? "").trim();
  if (key.length > 300 || /\s/.test(key)) throw new Fail(400, "That does not look like a HubSpot access token.");
  const before = saved;
  saved = key;
  try {
    if (key) await call("GET", `/crm/v3/objects/${SERVICES}?limit=1`); // refuses a wrong key before it is saved
  } catch (e) {
    saved = before;
    throw e;
  }
  await db.run("insert into settings(key,value) values('hubspot_token',?) on conflict(key) do update set value=excluded.value", key);
  return {};
}

/** What the HubSpot screen shows: whether a key is set, the Services to choose from, and the last sync. */
export async function status(db: Db) {
  await load(db);
  const last = (await db.one("select value from settings where key='hubspot_sync'"))?.value;
  const out: any = { connected: !!hubspot.token(), hint: hubspot.token().slice(-4), from_app: !!saved, last: last ? JSON.parse(last) : null, services: [], error: "" };
  if (out.connected) {
    try {
      out.services = await listServices();
    } catch (e: any) {
      if (!(e instanceof Fail)) throw e;
      out.error = e.message;
    }
  }
  return out;
}

export async function link(db: Db, projectId: number, serviceId: any) {
  const id = String(serviceId ?? "").trim();
  if (id && !/^\d{1,20}$/.test(id)) throw new Fail(400, "That is not a HubSpot Service.");
  const done = await db.run("update projects set hubspot_service_id=? where id=?", id || null, projectId);
  if (!done.rowCount) throw new Fail(404, "Project not found.");
  return {};
}

// Adds the four "Amplify Time" fields to the Services object the first time, next to its built-in name field.
async function ensureFields() {
  const have = (await call("GET", `/crm/v3/properties/${SERVICES}`)).results ?? [];
  const names = new Set(have.map((p: any) => p.name));
  const group = have.find((p: any) => p.name === "hs_name")?.groupName ?? have[0]?.groupName;
  for (const [name, label, type] of FIELDS) {
    if (names.has(name)) continue;
    await call("POST", `/crm/v3/properties/${SERVICES}`, {
      name, label, type, fieldType: type === "number" ? "number" : "date", groupName: group,
      description: "Written by Amplify Time. Changes made in HubSpot are overwritten at the next sync.",
    });
  }
}

/** Writes each linked project's hours onto its Service. Two projects on one Service are added together. */
export async function sync(db: Db) {
  await load(db);
  if (!hubspot.token()) throw new Fail(400, "HubSpot is not connected yet.");
  const month = `${new Date().toISOString().slice(0, 7)}-01`;
  const rows = await db.rows(
    `select p.hubspot_service_id service,
       coalesce(sum(e."end"-e.start),0)::float8 total_s,
       coalesce(sum(case when e.billable=1 then e."end"-e.start else 0 end),0)::float8 billable_s,
       coalesce(sum(case when e.day>=? then e."end"-e.start else 0 end),0)::float8 this_month
     from projects p left join entries e on e.project_id=p.id and e."end" is not null
     where p.hubspot_service_id is not null group by p.hubspot_service_id`, month);
  const hours = (seconds: number) => Math.round(seconds / 36) / 100;
  const at = Date.now();
  if (rows.length) {
    await ensureFields();
    for (let i = 0; i < rows.length; i += 100) {
      await call("POST", `/crm/v3/objects/${SERVICES}/batch/update`, { inputs: rows.slice(i, i + 100).map((r) => ({
        id: r.service,
        properties: { amplify_hours_total: hours(r.total_s), amplify_hours_billable: hours(r.billable_s),
          amplify_hours_this_month: hours(r.this_month), amplify_hours_synced: at },
      })) });
    }
  }
  const result = { at: Math.floor(at / 1000), services: rows.length, hours: hours(rows.reduce((n, r) => n + r.total_s, 0)) };
  await db.run(`insert into settings(key,value) values('hubspot_sync',?) on conflict(key) do update set value=excluded.value`,
    JSON.stringify(result));
  return result;
}
