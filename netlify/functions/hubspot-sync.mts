// Sends hours to HubSpot once a day, so Service records stay current without anyone pressing the button.
import type { Config } from "@netlify/functions";
import { getConnectionString } from "@netlify/database";
import pg from "pg";
import { Db } from "../../src/core.mts";
import { hubspot, load, sync } from "../../src/hubspot.mts";

export default async () => {
  const pool = new pg.Pool({ connectionString: getConnectionString(), max: 1 });
  const client = await pool.connect();
  try {
    await client.query("begin");
    const db = new Db(client);
    await load(db);
    if (!hubspot.token()) { console.log("HubSpot sync skipped: no key saved on the HubSpot screen"); return void (await client.query("rollback")); }
    console.log("HubSpot sync", await sync(db));
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    console.error("HubSpot sync failed", e);
  } finally {
    client.release();
    await pool.end();
  }
};

export const config: Config = { schedule: "0 9 * * *" }; // 09:00 UTC, early morning in the US
