// Sends hours to HubSpot once a day, so Service records stay current without anyone pressing the button.
import type { Config } from "@netlify/functions";
import { getConnectionString } from "@netlify/database";
import { hubspot, load, sync } from "../../src/hubspot.mts";
import { runJob } from "../../src/jobs.mts";

export default async () => {
  await runJob(getConnectionString(), "hubspot", async (db) => {
    await load(db);
    return hubspot.token() ? sync(db) : null; // not connected: nothing to do
  });
};

export const config: Config = { schedule: "0 9 * * *" }; // 09:00 UTC, early morning in the US
