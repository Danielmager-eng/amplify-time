// Syncs with Clockify every hour while the team uses both. Sends entries to Clockify only if an admin switched that on.
import type { Config } from "@netlify/functions";
import { getConnectionString } from "@netlify/database";
import pg from "pg";
import { Db } from "../../src/core.mts";
import { clockify, load, sync } from "../../src/clockify.mts";

export default async () => {
  const pool = new pg.Pool({ connectionString: getConnectionString(), max: 1 });
  const client = await pool.connect();
  try {
    await client.query("begin");
    const db = new Db(client);
    await load(db);
    if (!clockify.key()) { console.log("Clockify sync skipped: no key saved on the Clockify screen"); return void (await client.query("rollback")); }
    const push = (await db.one("select value from settings where key='clockify_push'"))?.value === "on";
    console.log("Clockify sync", await sync(db, 60, push));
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
