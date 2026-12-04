# Amplify Time (local test build)

Run `py server.py` in this folder, then open http://localhost:8765. Tests: `py -m unittest`.

Sign-in is a **test picker with no password**. Do not put this online until Google sign-in replaces it.

Data is saved in `time.db`. Delete it to start fresh from `seed.py`.

## Not built yet
- Google sign-in and hosting
- Approval and reminder emails
- Renaming or removing tasks and groups
- Importing is untested against a real Clockify export (check the preview before saving).
  Imported times are read in this computer's timezone.
