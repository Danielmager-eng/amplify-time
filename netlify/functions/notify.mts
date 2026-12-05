// Runs the notification check every hour: reminders, retainer alerts and long-running timers.
import type { Config } from "@netlify/functions";
import { getConnectionString } from "@netlify/database";
import pg from "pg";
import { Db } from "../../src/core.mts";
import { run } from "../../src/notify.mts";

export default async () => {
  const pool = new pg.Pool({ connectionString: getConnectionString(), max: 1 });
  const client = await pool.connect();
  try {
    await client.query("begin");
    const result = await run(new Db(client));
    await client.query("commit");
    if (Object.keys(result.sent).length || result.problems.length) console.log("Notifications", result);
  } catch (e) {
    await client.query("rollback").catch(() => {});
    console.error("Notifications failed", e);
  } finally {
    client.release();
    await pool.end();
  }
};

export const config: Config = { schedule: "5 * * * *" };
