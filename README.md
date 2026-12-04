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
person has confirmed by email, and only while Identity's email confirmation stays switched on. Hours and rates are never stored in this repository: import the Clockify CSV on
the Import screen and enter rates on the Team screen after the first deploy.

## Working on it locally

- `npm install`, then `npm run dev` and open http://localhost:8766. This runs the Netlify build's back end against a
  throwaway local database (`.devdata/`) with a **test sign-in picker**, and only listens on this computer.
- `npm test` runs the permission and rule checks against a local Postgres.
- `py server.py` (http://localhost:8765) still runs the original Python build with its own `time.db`.

## Not built yet
- Approval, reminder and budget-alert emails; scheduled reports
- Renaming or removing tasks and groups
- Calendar view
