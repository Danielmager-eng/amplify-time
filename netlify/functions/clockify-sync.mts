// Every hour while Clockify is connected: brings Clockify's entries here while it is the master, or (after the switch)
// copies what is made, changed or deleted here to Clockify. Failures alert the admins (see src/jobs.mts).
import type { Config } from "@netlify/functions";
import { getConnectionString } from "@netlify/database";
import { scheduled } from "../../src/clockify.mts";
import { runJob } from "../../src/jobs.mts";

export default async () => { await runJob(getConnectionString(), "clockify", scheduled); };

export const config: Config = { schedule: "15 * * * *" };
