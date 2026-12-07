// Every hour while Clockify is connected: brings Clockify's entries here while it is the master, or (after the switch)
// copies what is made, changed or deleted here to Clockify.
import type { Config } from "@netlify/functions";
import { getConnectionString } from "@netlify/database";
import pg from "pg";
import { Db } from "../../src/core.mts";
import { scheduled } from "../../src/clockify.mts";

export default async () => {
  const pool = new pg.Pool({ connectionString: getConnectionString(), max: 1 });
  const client = await pool.connect();
  try {
    await client.query("begin");
    const db = new Db(client);
    const result = await scheduled(db);
    if (!result) { console.log("Clockify sync skipped: no key saved on the Clockify screen"); return void (await client.query("rollback")); }
    console.log("Clockify sync", result);
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    console.error("Clockify sync failed", e);
  } finally {
    client.release();
    await pool.end();
  }
};

export const config: Config = { schedule: "15 * * * *" };
