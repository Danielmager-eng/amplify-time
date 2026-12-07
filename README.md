# Amplify Time

A time tracker for the team: timer and manual entries, weekly approvals, roles and hidden rates, reports with CSV and
Excel export, Clockify import, and an audit log.

There are two builds of the same app. They share the screens in `static/` and follow the same rules.

| | Netlify build (the one to host) | Python build (local only) |
|---|---|---|
| Back end | `src/core.mts`, run by `netlify/functions/api.mts` | `server.py` |
| Data | Netlify Database (Postgres), tables in `netlify/database/migrations/` | `time.db` file |
| Sign-in | Google, through Netlify Identity | Test picker, no password |
| Tests | `npm test` | `py -m unittest` |

## Hosting on Netlify

Netlify builds from this repository: `npm run build` makes `dist/`, and every `/api` request goes to the function.

One-time setup in the Netlify dashboard:

1. Create a project from this GitHub repository. The build settings come from `netlify.toml`.
2. Turn on **Identity**, and under its external providers turn on **Google**.
3. Deploy. The database is created and the tables and starting people, clients and projects are loaded automatically.

Who gets in: a person must sign in with Google **and** their email must be an active person on the Team screen.
Anyone else sees "not on the team". A Netlify Identity password account also counts, but only for an address that
person has confirmed by email, and only while Identity's email confirmation stays switched on. Owners and admins manage roles and who is active, as in Clockify; only the owner decides who sees rates.
Hours and rates are never stored in this repository: import the Clockify CSV on
the Import screen and enter rates on the Team screen after the first deploy.

## Clockify sync (Netlify build only)

For the time the team uses both. On the Clockify screen an admin can bring in new Clockify entries and, if they choose,
send new entries made here to Clockify. New Clockify entries also come in every hour. Entries are matched by person,
start and end time and remember their unique Clockify id, so nothing is copied twice. For now Clockify is the master:
its edits and deletions are repeated here so the two match one for one. The code is in `src/clockify.mts`.

To connect: generate an API key in Clockify as a workspace admin and paste it in on the Clockify screen.
After each sync the Clockify screen shows a match check: each whole week's hours per person here against Clockify,
with any difference of a minute or more flagged.

Approvals follow Clockify too: each hour the sync copies Clockify's approval requests (pending, approved, rejected,
withdrawn) onto the matching person's week here. While a Clockify key is set, submitting, approving and rejecting
happen in Clockify; the buttons here are hidden and the server refuses them. Reminders still work from here.

Safety: an entry here is only treated as a leftover copy of a Clockify entry when it has the same description and
length and starts within an hour of it (never for a blank description). If Clockify reports more than 20 linked
entries as gone in one run, nothing is removed and the Clockify screen says so.

### Moving off Clockify

The top of the Clockify screen has a checklist and the switch:

1. **Checklist.** Entries match (side-by-side check in the last 2 days), everyone has signed in, reminders are on,
   retainers have monthly hours, everyone with billable time has a rate.
2. **Side-by-side check.** The last 30 days, entry by entry, with totals per person and per project. Changes nothing.
3. **Make Amplify Time the master.** From then on people track, edit and approve here. Every hour, entries made,
   changed or deleted here are copied to Clockify, and anything still added in Clockify is brought in. Entries made
   here before the switch that Clockify never had are not sent (so old CSV leftovers never reach Clockify).
4. **Go back.** One click makes Clockify the master again. Everything made here is sent first; if anything cannot
   be sent (e.g. a tag Clockify lacks), it says so and asks before going back anyway.
5. **Done.** When the copy is no longer needed, remove the Clockify key on that screen.

## Rates, retainers and client reports

- **Rates over time.** On the Team screen a new rate applies from a chosen day; earlier time keeps the rate it had.
  "All past time" rewrites history instead. Each change is in the audit log (without the amounts).
- **Retainers.** Each monthly retainer against its allocation: used, remaining, pace by workdays and a month-end
  forecast, with a breakdown by person, Delivery Area, Requester and tag. Fixed-budget SoWs are listed below.
- **Client report.** One client's month (hours by project against allocation, Delivery Area, Requester, tags and
  an optional entry list), branded, ready for "Print / save as PDF".
- **Monthly client report emails.** On the Client report screen an admin sets each client's email addresses and
  turns the monthly email on. At 9am on the 1st, last month's report goes out through the Resend email set up on the
  Notifications screen: straight to the client, or to the admins to check and forward. Preview, "Email it to me" and
  "Send now" work for any month. Amounts are added or sent only by someone with rate access. Code: `src/reports.mts`.
- **IDs.** Every person, client, project, task, tag, group and entry has a permanent ID. Exports carry the IDs after
  Clockify's columns, and Export > "IDs and names" lists every ID with its name.
- **Client logos.** Add one per client on the Clients screen (PNG, JPG, WebP, GIF or SVG, under 300 KB; pictures
  are shrunk before saving). The logo shows on the Clients list and on that client's report.
- **Utilization.** On the Dashboard: billable hours against available hours for each person, rolled up to a team
  total next to the team target. Admins set the target, the standard week, and anyone's own weekly hours.

- **Team.** Members, Groups and Reminders tabs, as in Clockify. A group's assigned team manager sees and approves
  everyone in the group. Reminders: "if these people track less (or more) than their work capacity (or N hours) on a
  daily, weekly or monthly basis, tell them, their team managers or the admins" by email and/or Slack, checked at 9am.
- **Projects.** Filters, a table you edit in place (name, client, access), bulk changes for ticked rows (client,
  access, colour, estimate, archive, restore), a "Create new project" pop-up that can start from a template, and
  each project's amount for people with rate access.
- **Approvals.** Pending, Unsubmitted and Archive tabs, grouped by week (or by person), with tick boxes for bulk
  approve, reject or withdraw, a click-through to each week's entries, and "Remind to approve" / "Remind to submit".
- **Time off.** Team > Time off: an admin adds days off for a person (vacation, sick, other) or a company holiday for
  everyone, as a range (weekends skipped) and full or part days. It lowers that person's available hours on the
  Dashboard, in Planning and in "track less than capacity" reminders. Days off also show on the Calendar and Timesheet.
- **Planning.** Admins and team managers set each person's planned hours per project for a week, see them against
  available hours (after time off) and tracked hours, and can copy last week's plan forward. A grid view (people by
  projects) fits the whole week on one screen; "By person" shows one card each.
- **My week.** At the top of the Time tracker everyone sees this week's tracked hours against their available hours,
  their own plan per project, and time off coming up in the next 30 days.
- **Invoice export.** Retainers > "Invoice export (CSV)" (rate access only): one line per project for the month with
  hours, billable hours, billable amount, and for monthly retainers the hours and amount over the allocation.
  Code for these three: `src/planning.mts`.

Rates over time, the ID columns in exports, logos, utilization, group managers, reminders, templates, client
report emails, time off, planning and the invoice export are in the Netlify build only.

## Notifications (Netlify build only)

On the Notifications screen an admin pastes a Slack incoming-webhook address and a Resend API key, then chooses which
notices go to Slack, email or both, and when: reminders to log and to submit time, week approved or rejected, retainer
alerts at chosen percentages, and timers left running. They are checked every hour. The code is in `src/notify.mts`.

## Background jobs and backups (Netlify build only)

Four jobs run on their own: the Clockify sync (hourly), notifications (hourly), the HubSpot sync (daily) and the
nightly backup. All of them run through `src/jobs.mts`. If one fails, every admin gets a Slack message and an email
straight away, a reminder each day it keeps failing, and a note when it works again. The Notifications screen shows
each job's last run.

**Backups.** Every night at 07:00 UTC a gzipped JSON file of every table is emailed to the admins with rate access
(it holds rates). API keys and the Slack webhook are never included. Admins with rate access can also download one,
or email one, from the Notifications screen. The code is in `src/backup.mts`.

**Restoring a backup.** Point `DATABASE_URL` at the database to restore into (a fresh one first, if you can):

```
node scripts/restore.mts amplify-time-backup-2026-12-08.json.gz          # shows what the file holds, changes nothing
DATABASE_URL=postgres://... node scripts/restore.mts <file> --yes          # replaces everything in that database
```

The restore runs in one transaction (all or nothing) and keeps any API keys already in that database. Paste the
others in again on their screens. `npm test` restores a backup into a fresh database and checks every table matches.

## HubSpot Services (Netlify build only)

Admins link each project to a HubSpot Service on the HubSpot screen. The app then writes four "Amplify Time" fields onto
that Service (hours tracked, billable hours, hours this month, last updated), on demand and once a day. Nothing is read
back into time entries. The code is in `src/hubspot.mts`.

To connect: create a HubSpot private app with the scopes `crm.objects.services.read`, `crm.objects.services.write`,
`crm.schemas.services.read` and `crm.schemas.services.write`, and paste its access token in on the HubSpot screen.

Keys for both are checked before they are saved, kept in the database (never in this repository), and never sent back
to the browser. The environment variables `CLOCKIFY_API_KEY`, `CLOCKIFY_WORKSPACE_ID` and `HUBSPOT_TOKEN` also work.

## Working on it locally

- `npm install`, then `npm run dev` and open http://localhost:8766. This runs the Netlify build's back end against a
  throwaway local database (`.devdata/`) with a **test sign-in picker**, and only listens on this computer.
- `npm test` runs the permission and rule checks against a local Postgres.
- `py server.py` (http://localhost:8765) still runs the original Python build with its own `time.db`.

## Not built yet
- Renaming or removing tasks and groups
