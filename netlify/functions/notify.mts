// Runs the notification check every hour: reminders, retainer alerts and long-running timers.
import type { Config } from "@netlify/functions";
import { getConnectionString } from "@netlify/database";
import { run } from "../../src/notify.mts";
import { runJob } from "../../src/jobs.mts";

// No transaction on purpose: each "sent" mark is saved as it is made, so a run that stops halfway never resends.
export default async () => { await runJob(getConnectionString(), "notify", (db) => run(db), false); };

export const config: Config = { schedule: "5 * * * *" };
