// Every night: a backup of every table, emailed to the admins with rate access. See src/backup.mts.
import type { Config } from "@netlify/functions";
import { getConnectionString } from "@netlify/database";
import { emailBackup } from "../../src/backup.mts";
import { runJob } from "../../src/jobs.mts";

export default async () => { await runJob(getConnectionString(), "backup", emailBackup); };

export const config: Config = { schedule: "0 7 * * *" }; // 07:00 UTC: 2am in New York (3am in summer)
