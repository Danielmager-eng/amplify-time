"""Permission and rule checks. Run: py -m unittest -v"""
import json, os, tempfile, threading, time, unittest, urllib.error, urllib.request
from http.server import ThreadingHTTPServer

import server

CALEB, DANIEL, AVI, RUTH, JAMES = "Caleb Phillips", "Daniel", "Avi", "Ruth Bord", "James Traynelis"


class Tests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        path = os.path.join(self.dir.name, "t.db")
        server.init(path)
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.make_handler(path))
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.httpd.server_port}"
        self.ids = {u["name"]: u["id"] for u in self.call(None, "GET", "test-users")[1]}
        self.who = {n: self.login(n) for n in (CALEB, DANIEL, AVI, RUTH, JAMES)}
        boot = self.call(RUTH, "GET", "bootstrap")[1]
        self.project = boot["projects"][0]["id"]
        self.tag = boot["tags"][0]["id"]

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.dir.cleanup()

    def request(self, path, method="GET", body=None, headers=None):
        req = urllib.request.Request(self.base + "/api/" + path, method=method,
                                     data=None if body is None else json.dumps(body).encode(), headers=headers or {})
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, r.read().decode(), r.headers
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode(), e.headers

    def login(self, name):
        _, _, headers = self.request("login", "POST", {"user_id": self.ids[name]}, {"X-App": "1"})
        return headers["Set-Cookie"].split(";")[0]

    def call(self, name, method, path, body=None):
        headers = {"X-App": "1"}
        if name:
            headers["Cookie"] = self.who[name]
        status, text, _ = self.request(path, method, body, headers)
        return status, json.loads(text) if text.startswith(("{", "[")) else text

    def entry(self, days_ago=0, **change):
        start = int(time.time()) - days_ago * 86400 - 3600
        return {"description": "work", "project_id": self.project, "tag_ids": [self.tag], "start": start,
                "end": start + 60 * 20, "tz": 0, **change}

    def test_members_never_receive_rates(self):
        self.assertEqual(self.call(CALEB, "PUT", f"rates/{self.ids[RUTH]}", {"billable": 150, "cost": 60})[0], 200)
        self.call(RUTH, "POST", "entries", self.entry())
        for name in (RUTH, AVI):  # a member, and an admin without rate access
            boot = self.call(name, "GET", "bootstrap")[1]
            self.assertNotIn("rates", boot)
            found = self.call(name, "GET", "entries")[1]
            self.assertTrue(found)
            self.assertFalse({"amount", "cost"} & set(found[0]))
            export = self.call(name, "GET", "export.csv")[1]
            self.assertNotIn("Cost", export)
            self.assertEqual(self.call(name, "PUT", f"rates/{self.ids[RUTH]}", {"billable": 1})[0], 403)
        found = self.call(DANIEL, "GET", "entries?round=1")[1]
        self.assertEqual((found[0]["amount"], found[0]["cost"]), (75.0, 30.0))  # 20 min rounds up to 30

    def test_members_only_see_and_change_their_own_time(self):
        ident = self.call(RUTH, "POST", "entries", self.entry())[1]["id"]
        self.assertEqual(self.call(JAMES, "GET", f"entries?user={self.ids[RUTH]}")[1], [])
        self.assertEqual(self.call(JAMES, "PUT", f"entries/{ident}", self.entry())[0], 404)
        self.assertEqual(self.call(JAMES, "DELETE", f"entries/{ident}")[0], 404)
        self.assertEqual(len(self.call(AVI, "GET", "entries")[1]), 1)

    def test_required_fields_timer_and_lock(self):
        for missing in ({"description": " "}, {"project_id": None}, {"tag_ids": []}):
            self.assertEqual(self.call(RUTH, "POST", "entries", self.entry(**missing))[0], 400)
        self.assertEqual(self.call(RUTH, "POST", "entries", self.entry(days_ago=14))[0], 409)
        self.assertEqual(self.call(AVI, "POST", "entries", self.entry(days_ago=14))[0], 200)
        running = self.entry(end=None, description="", project_id=None, tag_ids=[])
        ident = self.call(RUTH, "POST", "entries", running)[1]["id"]
        self.assertEqual(self.call(RUTH, "POST", "entries", running)[0], 409)
        self.assertEqual(self.call(RUTH, "PUT", f"entries/{ident}", {**running, "end": running["start"] + 60})[0], 400)
        self.assertEqual(self.call(RUTH, "PUT", f"entries/{ident}", self.entry())[0], 200)

    def test_approval_locks_the_week(self):
        body = self.entry()
        ident = self.call(RUTH, "POST", "entries", body)[1]["id"]
        week = server.week_of(server.local_day(body["start"], 0)).isoformat()
        self.assertEqual(self.call(RUTH, "POST", "weeks", {"week": week, "action": "submit"})[0], 200)
        self.assertEqual(self.call(RUTH, "DELETE", f"entries/{ident}")[0], 409)
        approve = {"week": week, "action": "approve", "user_id": self.ids[RUTH]}
        self.assertEqual(self.call(RUTH, "POST", "weeks", approve)[0], 403)
        self.assertEqual(self.call(AVI, "POST", "weeks", approve)[0], 200)
        self.assertEqual(self.call(RUTH, "POST", "weeks", {"week": week, "action": "withdraw"})[0], 409)
        self.assertEqual(self.call(AVI, "PUT", f"entries/{ident}", body)[0], 409)

    def test_private_projects(self):
        everything = self.call(AVI, "GET", "bootstrap")[1]["projects"]
        private = next(p for p in everything if p["private"])
        self.assertNotIn(private["id"], [p["id"] for p in self.call(RUTH, "GET", "bootstrap")[1]["projects"]])
        self.assertEqual(self.call(RUTH, "POST", "entries", self.entry(project_id=private["id"]))[0], 403)

    def test_role_limits(self):
        for path in ("users", "projects", "clients", "tags"):
            self.assertEqual(self.call(RUTH, "POST", path, {"name": "x", "email": "x@y.z", "client_id": 1})[0], 403)
        me = f"users/{self.ids[AVI]}"
        self.assertEqual(self.call(AVI, "PUT", me, {"can_rates": True})[0], 403)
        self.assertEqual(self.call(DANIEL, "PUT", f"users/{self.ids[CALEB]}", {"active": False})[0], 403)  # nobody changes the owner
        self.assertEqual(self.call(DANIEL, "PUT", f"users/{self.ids[CALEB]}", {"role": "admin"})[0], 403)
        self.assertEqual(self.call(AVI, "PUT", me, {"role": "member"})[0], 400)  # nor themselves
        self.assertEqual(self.call(AVI, "PUT", me, {"active": False})[0], 400)
        self.assertEqual(self.call(RUTH, "PUT", f"users/{self.ids[JAMES]}", {"role": "admin"})[0], 403)  # members manage nobody
        # as in Clockify, any admin manages roles and other admins
        self.assertEqual(self.call(AVI, "PUT", f"users/{self.ids[RUTH]}", {"role": "admin"})[0], 200)
        self.assertEqual(self.call(AVI, "PUT", f"users/{self.ids[DANIEL]}", {"active": False})[0], 200)
        self.assertEqual(self.call(AVI, "PUT", f"users/{self.ids[DANIEL]}", {"can_rates": False})[0], 403)  # rate access stays with the owner
        self.assertEqual(self.call(AVI, "POST", "users", {"name": "n", "email": "n@x.io", "role": "admin"})[0], 200)
        self.assertEqual(self.call(CALEB, "PUT", me, {"can_rates": True})[0], 200)
        self.assertIn("rates", self.call(AVI, "GET", "bootstrap")[1])

    def test_deactivated_person_is_signed_out(self):
        self.assertEqual(self.call(AVI, "PUT", f"users/{self.ids[RUTH]}", {"active": False})[0], 200)
        self.assertEqual(self.call(RUTH, "GET", "bootstrap")[0], 401)

    def test_requests_from_elsewhere_are_refused(self):
        self.assertEqual(self.call(None, "GET", "bootstrap")[0], 401)
        self.assertEqual(self.request("entries", "POST", self.entry(), {"Cookie": self.who[RUTH]})[0], 403)
        self.assertEqual(self.request("test-users", headers={"Host": "example.com"})[0], 403)

    def test_team_manager_sees_and_approves_only_their_people(self):
        body = self.entry()
        self.call(RUTH, "POST", "entries", body)
        week = server.week_of(server.local_day(body["start"], 0)).isoformat()
        self.call(RUTH, "POST", "weeks", {"week": week, "action": "submit"})
        approve = {"week": week, "action": "approve", "user_id": self.ids[RUTH]}
        self.assertEqual(self.call(JAMES, "POST", "weeks", approve)[0], 403)
        self.assertEqual(self.call(JAMES, "PUT", f"team/{self.ids[JAMES]}", {"user_ids": [self.ids[RUTH]]})[0], 403)
        self.assertEqual(self.call(AVI, "PUT", f"team/{self.ids[JAMES]}", {"user_ids": [self.ids[RUTH]]})[0], 200)
        found = self.call(JAMES, "GET", "entries")[1]
        self.assertEqual(len(found), 1)
        self.assertNotIn("amount", found[0])
        self.assertEqual(self.call(JAMES, "PUT", f"entries/{found[0]['id']}", body)[0], 404)
        self.assertNotIn("email", self.call(JAMES, "GET", "bootstrap")[1]["users"][-1])
        self.assertEqual(self.call(JAMES, "POST", "weeks", approve)[0], 200)

    def test_project_manager_limits(self):
        self.call(RUTH, "POST", "entries", self.entry())
        mine = next(p for p in self.call(AVI, "GET", "bootstrap")[1]["projects"] if p["id"] == self.project)
        self.assertEqual(self.call(JAMES, "PUT", f"projects/{self.project}", mine)[0], 403)
        self.assertEqual(self.call(AVI, "PUT", f"projects/{self.project}", {**mine, "manager_ids": [self.ids[JAMES]]})[0], 200)
        self.assertEqual(len(self.call(JAMES, "GET", "entries")[1]), 1)
        change = {**mine, "name": "Renamed", "client_id": 999, "manager_ids": []}
        self.assertEqual(self.call(JAMES, "PUT", f"projects/{self.project}", change)[0], 200)
        boot = self.call(JAMES, "GET", "bootstrap")[1]
        self.assertEqual(boot["managed"], [self.project])
        self.assertEqual(next(p for p in boot["projects"] if p["id"] == self.project)["client_id"], mine["client_id"])
        self.assertEqual(self.call(JAMES, "POST", "projects", change)[0], 403)

    def test_import_previews_then_saves_once(self):
        text = ("Project,Client,Description,User,Email,Tags,Billable,Start Date,Start Time,End Date,End Time,"
                "ONE | Requester\n"
                "ONE: 347 (Retainer),ONE,Old call,Ruth,ruth@amplifyops.io,\"Sales, New tag\",No,"
                "11/18/2026,09:00:00 AM,11/18/2026,10:30:00 AM,Lori\n"
                "ONE: 347 (Retainer),ONE,x,Nobody,nobody@x.io,Sales,Yes,11/18/2026,09:00,11/18/2026,10:00,\n")
        self.assertEqual(self.call(RUTH, "POST", "import", {"csv": text})[0], 403)
        preview = self.call(AVI, "POST", "import", {"csv": text})[1]
        self.assertEqual((preview["added"], preview["seconds"], sum(preview["skipped"].values())), (1, 5400, 1))
        self.assertEqual(self.call(AVI, "GET", "entries")[1], [])
        self.assertEqual(self.call(AVI, "POST", "import", {"csv": text, "commit": True})[1]["added"], 1)
        again = self.call(AVI, "POST", "import", {"csv": text, "commit": True})[1]
        self.assertEqual((again["added"], again["duplicates"]), (0, 1))
        saved = self.call(AVI, "GET", "entries")[1][0]
        self.assertEqual((saved["billable"], saved["requester"], sorted(saved["tags"])), (0, "Lori", ["New tag", "Sales"]))

    def test_import_keeps_unlisted_projects_identical_rows_and_approval(self):
        row = "Old: 1,Gone Co,same,ruth@amplifyops.io,,11/18/2026,09:00:00 AM,11/18/2026,10:00:00 AM,Approved\n"
        blank = ",,none,ruth@amplifyops.io,,11/19/2026,09:00:00 AM,11/19/2026,10:00:00 AM,Approved\n"
        text = ("Project,Client,Description,Email,Tags,Start Date,Start Time,End Date,End Time,Approval status\n"
                + row + row + blank)
        out = self.call(AVI, "POST", "import", {"csv": text, "commit": True})[1]
        self.assertEqual((out["added"], out["new_projects"], out["approved_weeks"]), (3, ["Old: 1"], 1))
        self.assertEqual(self.call(AVI, "POST", "import", {"csv": text, "commit": True})[1]["duplicates"], 3)

    def test_export_matches_clockify_layout_and_reimports(self):
        from datetime import datetime
        tz = int(datetime.now().astimezone().utcoffset().total_seconds() // 60)  # as a browser on this computer sends
        self.call(RUTH, "POST", "entries", self.entry(description="50%_done", billable=False, tz=tz))
        self.call(RUTH, "POST", "entries", self.entry(description="other", tz=tz))
        text = self.call(AVI, "GET", "export.csv")[1].lstrip("﻿")
        head = text.splitlines()[0]
        self.assertTrue(head.startswith("Project,Client,Description,Task,User,Group,Email,Tags,Billable,Start Date,"
                                        "Start Time,End Date,End Time,Duration (h),Duration (decimal),ONE | Requester"))
        self.assertIn("00:20:00,0.33", text)
        self.assertIn("Billable Rate (USD)", self.call(DANIEL, "GET", "export.csv")[1])
        self.assertEqual(len(self.call(AVI, "GET", "entries?billable=no")[1]), 1)
        self.assertEqual(len(self.call(AVI, "GET", "entries?q=50%25_")[1]), 1)
        self.assertEqual(len(self.call(AVI, "GET", "entries?q=%25")[1]), 1)
        again = self.call(AVI, "POST", "import", {"csv": text})[1]
        self.assertEqual((again["added"], again["duplicates"], again["skipped"]), (0, 2, {}))

    def test_csv_formulas_are_neutralised(self):
        self.call(RUTH, "POST", "entries", self.entry(description="=1+1"))
        self.assertIn("'=1+1", self.call(RUTH, "GET", "export.csv")[1])

    def workbook(self, name, body):
        import io, zipfile
        from xml.etree import ElementTree
        req = urllib.request.Request(self.base + "/api/export.xlsx", method="POST", data=json.dumps(body).encode(),
                                     headers={"X-App": "1", "Cookie": self.who[name]})
        with urllib.request.urlopen(req) as r, zipfile.ZipFile(io.BytesIO(r.read())) as z:
            return {n: ElementTree.fromstring(z.read(n)) for n in z.namelist()}  # every part must be valid XML

    def test_excel_export(self):
        ns = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
        self.call(CALEB, "PUT", f"rates/{self.ids[RUTH]}", {"billable": 150, "cost": 60})
        self.call(RUTH, "POST", "entries", self.entry(description="=1+1 <b> & \x01"))
        book = self.workbook(AVI, {"summary": [["User", "Hours"], ["Ruth", 0.33]], "allocation": None})
        self.assertEqual([s.get("name") for s in book["xl/workbook.xml"].iter(ns + "sheet")], ["Summary", "Detailed"])
        summary = book["xl/worksheets/sheet1.xml"]
        self.assertEqual([v.text for v in summary.iter(ns + "v")], ["0.33"])  # a number, not text
        detailed = book["xl/worksheets/sheet2.xml"]
        cells = {c.get("r"): c for c in detailed.iter(ns + "c")}
        self.assertEqual(cells["C2"].get("t"), "inlineStr")  # typed text stays text, so it cannot be a formula
        self.assertEqual(cells["C2"].find(f"{ns}is/{ns}t").text, "=1+1 <b> & ")
        texts = [t.text for t in detailed.iter(ns + "t")]
        self.assertNotIn("Cost Rate (USD)", texts)  # an admin without rate access
        rich = self.workbook(DANIEL, {})
        self.assertIn("Cost Rate (USD)", [t.text for t in rich["xl/worksheets/sheet1.xml"].iter(ns + "t")])
        self.assertEqual(self.call(RUTH, "POST", "export.xlsx", {"summary": [[{"a": 1}]]})[0], 400)

    def test_audit_log(self):
        ident = self.call(RUTH, "POST", "entries", self.entry())[1]["id"]
        timer = self.call(JAMES, "POST", "entries", self.entry(end=None))[1]["id"]
        self.call(JAMES, "PUT", f"entries/{timer}", self.entry())  # stopping a timer is not an edit
        self.call(RUTH, "PUT", f"entries/{ident}", self.entry())  # saved again with nothing changed
        self.assertEqual(self.call(AVI, "GET", "audit")[1], [])
        change = self.entry(description="longer")
        change["end"] += 600
        self.call(AVI, "PUT", f"entries/{ident}", change)
        self.call(CALEB, "PUT", f"rates/{self.ids[RUTH]}", {"billable": 987, "cost": 654})
        self.call(CALEB, "PUT", f"users/{self.ids[JAMES]}", {"active": False})
        self.call(AVI, "DELETE", f"entries/{ident}")
        found = self.call(AVI, "GET", "audit")[1]
        self.assertEqual([(a["who"], a["about"], a["what"].split(":")[0]) for a in found], [
            (AVI, RUTH, "Deleted entry"), (CALEB, JAMES, "Changed person"), (CALEB, RUTH, "Changed rates"), (AVI, RUTH, "Edited entry")])
        self.assertIn('00:20:00 · "work"  →  ', found[3]["what"])
        self.assertIn('00:30:00 · "longer"', found[3]["what"])
        self.assertFalse(any(n in json.dumps(found) for n in ("987", "654")))  # no rates in the log
        self.assertEqual(self.call(RUTH, "GET", "audit")[0], 403)

    def test_saved_reports(self):
        view = {"project": "3", "group1": "client", "range": "This month"}
        self.assertEqual(self.call(RUTH, "POST", "reports", {"name": "Mine", "settings": view, "shared": True})[0], 200)
        mine = self.call(RUTH, "GET", "bootstrap")[1]["reports"]
        self.assertEqual([(r["name"], r["settings"], r["shared"], r["mine"]) for r in mine], [("Mine", view, 0, True)])
        self.assertEqual(self.call(JAMES, "GET", "bootstrap")[1]["reports"], [])  # a member cannot share
        self.call(RUTH, "POST", "reports", {"name": "Mine", "settings": {"tag": "1"}})  # same name replaces
        mine = self.call(RUTH, "GET", "bootstrap")[1]["reports"]
        self.assertEqual([r["settings"] for r in mine], [{"tag": "1"}])
        team = self.call(AVI, "POST", "reports", {"name": "Team", "settings": view, "shared": True})[1]["id"]
        seen = self.call(JAMES, "GET", "bootstrap")[1]["reports"]
        self.assertEqual([(r["name"], r["mine"]) for r in seen], [("Team", False)])
        self.assertEqual(self.call(JAMES, "DELETE", f"reports/{team}")[0], 404)
        self.assertEqual(self.call(AVI, "DELETE", f"reports/{mine[0]['id']}")[0], 404)  # private to Ruth
        self.assertEqual(self.call(DANIEL, "DELETE", f"reports/{team}")[0], 200)  # any admin may remove a shared one
        self.assertEqual(self.call(RUTH, "POST", "reports", {"name": "Big", "settings": {"q": "x" * 3000}})[0], 400)


if __name__ == "__main__":
    unittest.main()
