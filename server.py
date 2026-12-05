"""AmplifyOps time tracker: local test build. Standard library only.

Run: py server.py   then open http://localhost:8765
Sign-in here is a TEST picker with no password, so the server only listens on this computer.
"""
import csv, io, json, math, os, re, secrets, sqlite3, time, zipfile
from datetime import date, datetime, timedelta, timezone
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse
from xml.sax.saxutils import escape

import seed

HERE = os.path.dirname(os.path.abspath(__file__))
LOCK_DAYS = 10
ROUND_SECONDS = 15 * 60
SESSIONS = {}  # token -> user id

SCHEMA = """
create table if not exists users(id integer primary key, name text not null, email text not null unique,
  role text not null check(role in('owner','admin','member')), can_rates int not null default 0,
  active int not null default 1);
create table if not exists rates(user_id int primary key references users, billable real, cost real);
create table if not exists clients(id integer primary key, name text not null unique);
create table if not exists projects(id integer primary key, name text not null unique, client_id int not null references clients,
  color text not null, private int not null default 0, estimate_hours real, estimate_monthly int not null default 0,
  custom_fields int not null default 0, active int not null default 1);
create table if not exists project_members(project_id int references projects, user_id int references users,
  primary key(project_id,user_id));
create table if not exists tasks(id integer primary key, project_id int not null references projects, name text not null);
create table if not exists tags(id integer primary key, name text not null unique);
create table if not exists entries(id integer primary key, user_id int not null references users,
  description text not null default '', project_id int references projects, task_id int references tasks,
  billable int not null default 1, start int not null, end int, tz int not null default 0, day text not null,
  requester text not null default '', area text not null default '');
create table if not exists entry_tags(entry_id int references entries on delete cascade, tag_id int references tags,
  primary key(entry_id,tag_id));
create table if not exists weeks(user_id int references users, week text, status text not null, decided_by int,
  primary key(user_id,week));
create table if not exists project_managers(project_id int references projects, user_id int references users,
  primary key(project_id,user_id));
create table if not exists team_managers(manager_id int references users, user_id int references users,
  primary key(manager_id,user_id));
create table if not exists groups_(id integer primary key, name text not null unique);
create table if not exists group_members(group_id int references groups_, user_id int references users,
  primary key(group_id,user_id));
create table if not exists field_options(field text check(field in('requester','area')), name text,
  primary key(field,name));
create table if not exists archived(kind text, id int, primary key(kind,id));
create table if not exists saved_reports(id integer primary key, user_id int not null references users, name text not null,
  settings text not null, shared int not null default 0, unique(user_id,name));
create table if not exists audit(id integer primary key, at int not null, user_id int not null references users,
  about_id int references users, what text not null);
"""


class Fail(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status, self.message = status, message


def connect(path):
    db = sqlite3.connect(path)
    db.row_factory = sqlite3.Row
    db.execute("pragma foreign_keys=on")
    return db


def init(path):
    db = connect(path)
    db.executescript(SCHEMA)
    if not db.execute("select 1 from users").fetchone():
        seed.load(db)
    db.commit()
    db.close()


def rows(db, sql, *args):
    return [dict(r) for r in db.execute(sql, args)]


def is_admin(u):
    return u["role"] in ("owner", "admin")


def need_admin(u):
    if not is_admin(u):
        raise Fail(403, "Only owners and admins can do that.")


def team_of(db, user):
    return {r["user_id"] for r in rows(db, "select user_id from team_managers where manager_id=?", user["id"])}


def managed_projects(db, user):
    return {r["project_id"] for r in rows(db, "select project_id from project_managers where user_id=?", user["id"])}


def local_day(ts, tz):
    return (datetime.fromtimestamp(ts, timezone.utc) + timedelta(minutes=tz)).date()


def week_of(day):
    """Weeks run Sunday to Saturday, as in Clockify."""
    return day - timedelta(days=(day.weekday() + 1) % 7)


def check_open(db, user, owner_id, day):
    """Refuse changes to submitted or approved weeks, and (for members) to old entries."""
    w = db.execute("select status from weeks where user_id=? and week=?",
                   (owner_id, week_of(day).isoformat())).fetchone()
    if w and w["status"] in ("submitted", "approved"):
        raise Fail(409, f"That week is {w['status']}. It has to be withdrawn or rejected before editing.")
    # Server clock minus the widest timezone, so a forged offset cannot buy extra days.
    oldest = (datetime.now(timezone.utc) - timedelta(hours=12)).date() - timedelta(days=LOCK_DAYS)
    if not is_admin(user) and day < oldest:
        raise Fail(409, f"Entries older than {LOCK_DAYS} days are locked. Ask an admin.")


def visible_projects(db, user):
    sql = """select p.*, c.name client from projects p join clients c on c.id=p.client_id
             where (? or p.private=0 or exists(select 1 from project_members m
                    where m.project_id=p.id and m.user_id=?)
                    or exists(select 1 from project_managers g where g.project_id=p.id and g.user_id=?))
             order by c.name, p.name"""
    return rows(db, sql, is_admin(user), user["id"], user["id"])


def seconds(entry, rounding):
    length = max(0, (entry["end"] or int(time.time())) - entry["start"])
    return math.ceil(length / ROUND_SECONDS) * ROUND_SECONDS if rounding else length


def fetch_entries(db, user, q):
    """Entries the signed-in user may see: their own, plus their team's and their managed projects'."""
    where, args = ["e.day>=?", "e.day<=?"], [q.get("from", "0000"), q.get("to", "9999")]
    if not is_admin(user):
        where.append("""(e.user_id=? or e.user_id in (select user_id from team_managers where manager_id=?)
            or e.project_id in (select project_id from project_managers where user_id=?))""")
        args += [user["id"]] * 3
    if q.get("group"):
        where.append("e.user_id in (select user_id from group_members where group_id=?)")
        args.append(q["group"])
    for key, column in (("user", "e.user_id"), ("project", "e.project_id"), ("client", "p.client_id")):
        if q.get(key):
            where.append(f"{column}=?")
            args.append(q[key])
    if q.get("tag"):
        where.append("exists(select 1 from entry_tags t where t.entry_id=e.id and t.tag_id=?)")
        args.append(q["tag"])
    if q.get("billable") in ("yes", "no"):
        where.append("e.billable=?")
        args.append(int(q["billable"] == "yes"))
    if q.get("q"):
        text = q["q"].replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        where.append("e.description like ? escape '\\'")
        args.append(f"%{text}%")
    found = rows(db, f"""select e.*, u.name user, u.email, p.name project, p.color, c.name client, k.name task
        from entries e join users u on u.id=e.user_id left join projects p on p.id=e.project_id
        left join clients c on c.id=p.client_id left join tasks k on k.id=e.task_id
        where {' and '.join(where)} order by e.start desc""", *args)
    rates = {r["user_id"]: r for r in rows(db, "select * from rates")} if user["can_rates"] else {}
    for e in found:
        tags = rows(db, "select t.id,t.name from entry_tags x join tags t on t.id=x.tag_id where entry_id=?", e["id"])
        e["tag_ids"], e["tags"] = [t["id"] for t in tags], [t["name"] for t in tags]
        e["seconds"] = seconds(e, q.get("round") == "1")
        if not is_admin(user) and e["user_id"] != user["id"]:
            e["email"] = ""  # managers see names, not addresses
        if user["can_rates"]:  # money fields do not exist at all for anyone else
            r = rates.get(e["user_id"], {})
            hours = e["seconds"] / 3600
            e["billable_rate"], e["cost_rate"] = r.get("billable") or 0, r.get("cost") or 0
            e["amount"] = round(hours * (r.get("billable") or 0), 2) if e["billable"] else 0
            e["cost"] = round(hours * (r.get("cost") or 0), 2)
    return found


def log(db, user, what, about=None):
    """Audit log: who did what, and whose time or account it touched. Never holds rates or amounts."""
    db.execute("insert into audit(at,user_id,about_id,what) values(?,?,?,?)", (int(time.time()), user["id"], about, what[:500]))


def entry_text(db, e):
    project = db.execute("select name from projects where id=?", (e["project_id"],)).fetchone()
    s = e["end"] - e["start"]
    return (f'{e["day"]} · {project["name"] if project else "no project"} · {s // 3600:02}:{s // 60 % 60:02}:{s % 60:02}'
            f'{"" if e["billable"] else " · non-billable"} · "{e["description"][:80]}"')


def save_entry(db, user, body, entry_id=None):
    old = None
    if entry_id:
        old = db.execute("select * from entries where id=?", (entry_id,)).fetchone()
        if not old or (old["user_id"] != user["id"] and not is_admin(user)):
            raise Fail(404, "Entry not found.")
        check_open(db, user, old["user_id"], date.fromisoformat(old["day"]))
    owner = old["user_id"] if old else user["id"]
    start, end, tz = int(body["start"]), body.get("end"), int(body.get("tz", 0))
    end = None if end is None else int(end)
    if not -720 <= tz <= 840:
        raise Fail(400, "Bad timezone.")
    if end is not None and not 0 < end - start <= 24 * 3600:
        raise Fail(400, "End must be after start, and within 24 hours.")
    if start > time.time() + 86400:
        raise Fail(400, "Start is in the future.")
    day = local_day(start, tz)
    check_open(db, user, owner, day)

    description = str(body.get("description", "")).strip()[:500]
    project_id = int(body["project_id"]) if body.get("project_id") else None
    task_id = int(body["task_id"]) if body.get("task_id") else None
    tag_ids = sorted({int(t) for t in body.get("tag_ids", [])})
    if project_id and project_id not in {p["id"] for p in visible_projects(db, user) if p["active"]}:
        if not (old and old["project_id"] == project_id):  # an existing entry may keep an archived project
            raise Fail(403, "You do not have access to that project.")
    if task_id and not db.execute("select 1 from tasks where id=? and project_id=?", (task_id, project_id)).fetchone():
        raise Fail(400, "That task belongs to another project.")
    if end is None:
        if db.execute("select 1 from entries where user_id=? and end is null and id is not ?", (owner, entry_id)).fetchone():
            raise Fail(409, "A timer is already running.")
    elif not (description and project_id and tag_ids):  # a running timer may be filled in before stopping
        raise Fail(400, "Description, project and at least one tag are required.")

    values = (description, project_id, task_id, int(bool(body.get("billable", True))), start, end, tz,
              day.isoformat(), str(body.get("requester", ""))[:200], str(body.get("area", ""))[:200])
    columns = "description,project_id,task_id,billable,start,end,tz,day,requester,area"
    if entry_id:
        sets = ",".join(f"{c}=?" for c in columns.split(","))
        db.execute(f"update entries set {sets} where id=?", (*values, entry_id))
        db.execute("delete from entry_tags where entry_id=?", (entry_id,))
    else:
        entry_id = db.execute(f"insert into entries({columns},user_id) values({','.join('?' * 11)})",
                              (*values, owner)).lastrowid
    db.executemany("insert into entry_tags values(?,?)", [(entry_id, t) for t in tag_ids])
    if old and old["end"] and end:  # changes to finished time; starting and stopping a timer is not logged
        before, after = (entry_text(db, e) for e in (old, db.execute("select * from entries where id=?", (entry_id,)).fetchone()))
        if before != after:
            log(db, user, f"Edited entry: {before}  →  {after}", owner)
    return {"id": entry_id}


def export_rows(db, found, money):
    """Header and one row per entry, with the same column names and date formats as Clockify's Detailed
    export. Numbers stay numbers. Rate and amount columns exist only for people with rate access."""
    def clock(ts, tz):
        if ts is None:
            return ["", ""]
        when = datetime.fromtimestamp(ts, timezone.utc) + timedelta(minutes=tz)
        return [when.strftime("%m/%d/%Y"), when.strftime("%I:%M:%S %p")]

    groups = {}
    for g in rows(db, "select m.user_id, g.name from group_members m join groups_ g on g.id=m.group_id order by g.name"):
        groups.setdefault(g["user_id"], []).append(g["name"])
    head = (["Project", "Client", "Description", "Task", "User", "Group", "Email", "Tags", "Billable",
             "Start Date", "Start Time", "End Date", "End Time", "Duration (h)", "Duration (decimal)"]
            + (["Billable Rate (USD)", "Billable Amount (USD)", "Cost Rate (USD)", "Cost Amount (USD)"] if money else [])
            + ["ONE | Requester", "ONE | Delivery Area"])
    lines = []
    for e in found:  # newest first, as Clockify does
        s = e["seconds"]
        line = [e["project"], e["client"], e["description"], e["task"], e["user"],
                ", ".join(groups.get(e["user_id"], [])), e["email"], ", ".join(e["tags"]),
                "Yes" if e["billable"] else "No", *clock(e["start"], e["tz"]), *clock(e["end"], e["tz"]),
                f"{s // 3600:02}:{s // 60 % 60:02}:{s % 60:02}", round(s / 3600, 2)]
        cash = [round(float(e[k]), 2) for k in ("billable_rate", "amount", "cost_rate", "cost")] if money else []
        lines.append(line + cash + [e["requester"], e["area"]])
    return head, lines


def csv_export(db, found, money):
    """The Detailed CSV. It can be imported back, and sheets built on Clockify's file keep working."""
    def safe(v):  # stop spreadsheet formulas hiding in typed text
        if isinstance(v, float):
            return f"{v:.2f}"
        v = "" if v is None else str(v)
        return "'" + v if v[:1] in ("=", "+", "-", "@", "\t", "\r") else v

    head, lines = export_rows(db, found, money)
    out = io.StringIO()
    w = csv.writer(out)
    w.writerow(head)
    w.writerows([safe(v) for v in line] for line in lines)
    return "﻿" + out.getvalue()  # the marker makes Excel read accents correctly


XLSX_FIXED = {
    "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="xml" ContentType="application/xml"/>'
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    "{sheets}</Types>",
    "_rels/.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    "</Relationships>",
    # style 1 = bold (header row), style 2 = number with two decimals
    "xl/styles.xml": '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>'
    '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    '<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>'
    '<xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>',
}
XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
MAIN_NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
DOC_RELS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NOT_XML = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f￾￿]")


def xlsx(sheets):
    """An Excel workbook from [(sheet name, rows)]. The first row of each sheet is a bold, frozen header.
    Text is stored as text, so nothing typed into an entry can run as a formula."""
    def letters(col):  # 0 -> A, 26 -> AA
        out = ""
        col += 1
        while col:
            col, rest = divmod(col - 1, 26)
            out = chr(65 + rest) + out
        return out

    def cell(col, row, v):
        at = f'{letters(col)}{row}'
        if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v):
            return f'<c r="{at}" s="2"><v>{v}</v></c>'
        text = escape(NOT_XML.sub("", "" if v is None else str(v))[:32000])
        style = ' s="1"' if row == 1 else ""
        return f'<c r="{at}" t="inlineStr"{style}><is><t xml:space="preserve">{text}</t></is></c>'

    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        names, links, types = [], [], []
        for n, (name, lines) in enumerate(sheets, 1):
            name = re.sub(r"[\[\]:*?/\\]", " ", name)[:31]
            names.append(f'<sheet name="{escape(name, {chr(34): "&quot;"})}" sheetId="{n}" r:id="rId{n}"/>')
            links.append(f'<Relationship Id="rId{n}" Type="{DOC_RELS}/worksheet" Target="worksheets/sheet{n}.xml"/>')
            types.append(f'<Override PartName="/xl/worksheets/sheet{n}.xml" ContentType='
                         '"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>')
            wide = {}
            for line in lines:
                for c, v in enumerate(line):
                    wide[c] = min(60, max(wide.get(c, 8), len(str(v)) + 2))
            cols = "".join(f'<col min="{c + 1}" max="{c + 1}" width="{w}" customWidth="1"/>' for c, w in sorted(wide.items()))
            body = "".join(f'<row r="{r}">' + "".join(cell(c, r, v) for c, v in enumerate(line)) + "</row>"
                           for r, line in enumerate(lines, 1))
            z.writestr(f"xl/worksheets/sheet{n}.xml", XML_HEAD + f'<worksheet {MAIN_NS}><sheetViews><sheetView workbookViewId="0">'
                       '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
                       + (f"<cols>{cols}</cols>" if cols else "") + f"<sheetData>{body}</sheetData></worksheet>")
        z.writestr("xl/workbook.xml", XML_HEAD + f'<workbook {MAIN_NS} xmlns:r="{DOC_RELS}"><sheets>{"".join(names)}</sheets></workbook>')
        z.writestr("xl/_rels/workbook.xml.rels", XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   + "".join(links) + f'<Relationship Id="rId{len(sheets) + 1}" Type="{DOC_RELS}/styles" Target="styles.xml"/></Relationships>')
        for path, text in XLSX_FIXED.items():
            z.writestr(path, XML_HEAD + text.replace("{sheets}", "".join(types)))
    return out.getvalue()


def sheet_rows(value):
    """Rows the browser worked out (summary, allocation) for the workbook: plain text and numbers only."""
    if not isinstance(value, list) or len(value) > 5000:
        raise Fail(400, "Too many rows to export.")
    for line in value:
        if not isinstance(line, list) or len(line) > 20 or not all(isinstance(v, (str, int, float)) for v in line):
            raise Fail(400, "Some details are missing or invalid.")
    return value


def excel_export(db, user, q, body):
    """Summary (as grouped on screen), allocation when shown, and every entry, in one workbook."""
    sheets = [(name, sheet_rows(body[key])) for name, key in (("Summary", "summary"), ("Allocation", "allocation")) if body.get(key)]
    head, lines = export_rows(db, fetch_entries(db, user, q), user["can_rates"])
    return xlsx(sheets + [("Detailed", [head] + lines)])


def number(v):
    if v in (None, ""):
        return None
    n = float(v)
    if not (math.isfinite(n) and n >= 0):
        raise Fail(400, "Enter a number of zero or more.")
    return n


def required_name(body):
    name = str(body.get("name", "")).strip()[:200]
    if not name:
        raise Fail(400, "Name is required.")
    return name


def change_week(db, user, body):
    action = body["action"]
    start = week_of(date.fromisoformat(body["week"]))
    week = start.isoformat()
    target = int(body.get("user_id") or user["id"])
    current = db.execute("select status from weeks where user_id=? and week=?", (target, week)).fetchone()
    status = current["status"] if current else "open"
    if action in ("submit", "withdraw"):
        if target != user["id"]:
            raise Fail(403, "You can only submit or withdraw your own week.")
        allowed = ("open", "rejected") if action == "submit" else ("submitted",)
        if status not in allowed:
            raise Fail(409, f"This week is {status}.")
        if action == "submit":
            span = "from entries where user_id=? and day between ? and ?"
            args = (target, week, (start + timedelta(days=6)).isoformat())
            if not db.execute(f"select 1 {span}", args).fetchone():
                raise Fail(400, "There is no time in that week.")
            if db.execute(f"select 1 {span} and end is null", args).fetchone():
                raise Fail(409, "Stop the running timer first.")
        new = "submitted" if action == "submit" else "open"
    elif action in ("approve", "reject"):
        if not is_admin(user) and target not in team_of(db, user) - {user["id"]}:
            raise Fail(403, "Only admins and that person's team manager can do that.")
        if status != "submitted" and not (action == "reject" and status == "approved"):
            raise Fail(409, f"This week is {status}.")
        new = "approved" if action == "approve" else "rejected"
    else:
        raise Fail(400, "Unknown action.")
    db.execute("insert or replace into weeks values(?,?,?,?)", (target, week, new, user["id"]))
    log(db, user, f"Week of {week}: {action} (now {new})", target)
    return {"status": new}


def save_user(db, user, method, ident, body):
    need_admin(user)
    owner = user["role"] == "owner"
    if method == "POST":
        role = body.get("role", "member")
        if role not in ("admin", "member"):
            raise Fail(400, "New people can be a member or an admin.")
        name, email = required_name(body), str(body.get("email", "")).strip().lower()
        if "@" not in email:
            raise Fail(400, "A valid email is required.")
        ident = db.execute("insert into users(name,email,role) values(?,?,?)", (name, email, role)).lastrowid
        log(db, user, f"Added person as {role}", ident)
        return {"id": ident}
    target = db.execute("select * from users where id=?", (ident,)).fetchone()
    if not target:
        raise Fail(404, "Person not found.")
    role = body.get("role", target["role"])
    active = int(bool(body.get("active", target["active"])))
    can_rates = int(bool(body.get("can_rates", target["can_rates"])))
    # As in Clockify: the owner and admins manage everyone except the owner. Seeing rates is the owner's to give.
    if not owner and target["role"] == "owner":
        raise Fail(403, "Only the owner can change the owner.")
    if not owner and can_rates != target["can_rates"]:
        raise Fail(403, "Only the owner can change rate access.")
    if target["id"] == user["id"] and (role != target["role"] or active != target["active"]):
        raise Fail(400, "You cannot change your own role or deactivate yourself.")
    if role not in ("owner", "admin", "member") or (target["role"] == "owner") != (role == "owner"):
        raise Fail(400, "The owner role cannot be given or removed.")
    if role == "owner" and not (active and can_rates):
        raise Fail(400, "The owner stays active, with rate access.")
    db.execute("update users set role=?,active=?,can_rates=? where id=?", (role, active, can_rates, ident))
    changes = [text for was, now, text in (
        (target["role"], role, f"role {target['role']} → {role}"),
        (target["active"], active, "reactivated" if active else "deactivated"),
        (target["can_rates"], can_rates, "rate access given" if can_rates else "rate access removed")) if was != now]
    if changes:
        log(db, user, "Changed person: " + ", ".join(changes), ident)
    return {}


def save_project(db, user, ident, body):
    if not is_admin(user):
        if ident not in managed_projects(db, user):
            raise Fail(403, "Only admins and this project's manager can change it.")
        current = db.execute("select * from projects where id=?", (ident,)).fetchone()
        # a project manager cannot move the project to another client or change who manages it
        body = {**body, "client_id": current["client_id"]}
        body.pop("manager_ids", None)
    values = (required_name(body), int(body["client_id"]), str(body.get("color", "#03a9f4"))[:7],
              int(bool(body.get("private"))), number(body.get("estimate_hours")),
              int(bool(body.get("estimate_monthly"))), int(bool(body.get("custom_fields"))),
              int(bool(body.get("active", True))))
    columns = "name,client_id,color,private,estimate_hours,estimate_monthly,custom_fields,active"
    log(db, user, f'{"Added" if ident is None else "Changed"} project "{values[0]}"')
    if ident is None:
        ident = db.execute(f"insert into projects({columns}) values({','.join('?' * 8)})", values).lastrowid
    else:
        db.execute(f"update projects set {','.join(c + '=?' for c in columns.split(','))} where id=?", (*values, ident))
    if "member_ids" in body:
        db.execute("delete from project_members where project_id=?", (ident,))
        db.executemany("insert into project_members values(?,?)", [(ident, int(m)) for m in set(body["member_ids"])])
    if "manager_ids" in body:
        replace_links(db, "project_managers", "project_id", "user_id", ident, body["manager_ids"])
    return {"id": ident}


def replace_links(db, table, key, other, ident, values):
    db.execute(f"delete from {table} where {key}=?", (ident,))
    db.executemany(f"insert into {table}({key},{other}) values(?,?)", [(ident, int(v)) for v in set(values)])


def read_when(day, clock, day_first):
    formats = ["%Y-%m-%d", "%d/%m/%Y" if day_first else "%m/%d/%Y", "%d.%m.%Y" if day_first else "%m.%d.%Y"]
    clocks = ["%H:%M:%S", "%H:%M", "%I:%M:%S %p", "%I:%M %p"]
    for f in formats:
        for c in clocks:
            try:
                return datetime.strptime(f"{day.strip()} {clock.strip()}", f"{f} {c}").astimezone()
            except ValueError:
                pass
    raise ValueError("unreadable date or time")


def import_csv(db, user, body):
    """Bring in a Clockify Detailed CSV. Nothing is saved unless body['commit'] is true."""
    need_admin(user)
    reader = csv.DictReader(io.StringIO(str(body["csv"]).lstrip("﻿")))
    headers = {h.strip().lower(): h for h in reader.fieldnames or []}
    missing = [h for h in ("project", "description", "start date", "start time", "end date", "end time")
               if h not in headers]
    if missing or not ({"email", "user"} & set(headers)):
        raise Fail(400, "This does not look like a Detailed export. Missing: " + ", ".join(missing or ["user or email"]))

    def column(line, name):
        return (line.get(headers.get(name, "")) or "").strip()

    def custom(line, word):
        return next(((line.get(h) or "").strip()[:200] for key, h in headers.items() if word in key), "")

    people = rows(db, "select * from users")
    by_email = {u["email"].lower(): u["id"] for u in people}
    by_name = {u["name"].lower(): u["id"] for u in people}
    projects = {p["name"].lower(): p["id"] for p in rows(db, "select * from projects")}
    tags = {t["name"].lower(): t["id"] for t in rows(db, "select * from tags")}
    clients = {c["name"].lower(): c["id"] for c in rows(db, "select * from clients")}
    groups = {g["name"].lower(): g["id"] for g in rows(db, "select * from groups_")}
    added, duplicates, seconds_added, skipped = 0, 0, 0, {}
    mine, new_projects, weeks = set(), [], {}

    def find_or_add(known, table, name):
        if name.lower() not in known:
            known[name.lower()] = db.execute(f"insert into {table}(name) values(?)", (name,)).lastrowid
        return known[name.lower()]
    for line in reader:
        try:
            owner = by_email.get(column(line, "email").lower()) or by_name.get(column(line, "user").lower())
            if not owner:
                raise ValueError(f"unknown person: {column(line, 'email') or column(line, 'user')}")
            first = read_when(column(line, "start date"), column(line, "start time"), body.get("day_first"))
            last = read_when(column(line, "end date"), column(line, "end time"), body.get("day_first"))
            start, end = int(first.timestamp()), int(last.timestamp())
            if not 0 < end - start <= 24 * 3600:
                raise ValueError("length is zero or over 24 hours")
            description = column(line, "description")[:500]
            # rows added from this same file do not count, so two identical rows both come across
            same = db.execute("select id from entries where user_id=? and start=? and end=? and description=?",
                              (owner, start, end, description)).fetchall()
            if any(r["id"] not in mine for r in same):
                duplicates += 1
                continue
            day = first.date()
            check_open(db, user, owner, day)
        except (ValueError, OverflowError, OSError, Fail) as e:
            skipped[str(e)] = skipped.get(str(e), 0) + 1
            continue
        requester, area = custom(line, "requester"), custom(line, "delivery area")
        project, task = None, None
        name = column(line, "project")
        if name:
            if name.lower() not in projects:
                client = find_or_add(clients, "clients", column(line, "client") or "(no client)")
                projects[name.lower()] = db.execute(
                    "insert into projects(name,client_id,color,custom_fields) values(?,?,?,?)",
                    (name, client, "#90a4ae", int(bool(requester or area)))).lastrowid
                new_projects.append(name)
            project = projects[name.lower()]
            if column(line, "task"):
                found = db.execute("select id from tasks where project_id=? and name=?",
                                   (project, column(line, "task"))).fetchone()
                task = found["id"] if found else db.execute(
                    "insert into tasks(project_id,name) values(?,?)", (project, column(line, "task"))).lastrowid
        entry = db.execute(
            "insert into entries(user_id,description,project_id,task_id,billable,start,end,tz,day,requester,area)"
            " values(?,?,?,?,?,?,?,?,?,?,?)",
            (owner, description, project, task, int(column(line, "billable").lower() != "no"), start, end,
             int(first.utcoffset().total_seconds() // 60), day.isoformat(), requester, area)).lastrowid
        for field, value in (("requester", requester), ("area", area)):
            if value:
                db.execute("insert or ignore into field_options values(?,?)", (field, value))
        mine.add(entry)
        for tag in {t.strip() for t in column(line, "tags").split(",") if t.strip()}:
            db.execute("insert or ignore into entry_tags values(?,?)", (entry, find_or_add(tags, "tags", tag)))
        for group in (g.strip() for g in column(line, "group").split(",")):
            if group:
                db.execute("insert or ignore into group_members values(?,?)",
                           (find_or_add(groups, "groups_", group), owner))
        key = (owner, week_of(day).isoformat())
        weeks[key] = weeks.get(key, True) and column(line, "approval status").lower() == "approved"
        added += 1
        seconds_added += end - start
    approved = 0
    for (owner, week), all_approved in weeks.items():
        # a week is only marked approved when every entry in it was approved in Clockify
        end = (date.fromisoformat(week) + timedelta(days=6)).isoformat()
        total = db.execute("select count(*) from entries where user_id=? and day between ? and ?",
                           (owner, week, end)).fetchone()[0]
        if all_approved and total == sum(
                1 for r in db.execute("select id from entries where user_id=? and day between ? and ?",
                                      (owner, week, end)) if r["id"] in mine):
            db.execute("insert or replace into weeks values(?,?,'approved',?)", (owner, week, user["id"]))
            approved += 1
    committed = bool(body.get("commit"))
    if not committed:
        db.rollback()
    return {"added": added, "seconds": seconds_added, "duplicates": duplicates, "skipped": skipped,
            "committed": committed, "new_projects": new_projects, "approved_weeks": approved}


def bootstrap(db, user):
    projects = visible_projects(db, user)
    allowed = {p["id"] for p in projects}
    data = {"me": user, "projects": projects,
            "tags": rows(db, "select * from tags order by name"),
            "clients": rows(db, "select * from clients order by name"),
            "tasks": [t for t in rows(db, "select * from tasks order by name") if t["project_id"] in allowed],
            "weeks": rows(db, """select * from weeks where ? or user_id=? or user_id in
                          (select user_id from team_managers where manager_id=?) order by week desc""",
                          is_admin(user), user["id"], user["id"]),
            "users": [user],
            "options": rows(db, "select * from field_options order by name"),
            "archived": rows(db, "select * from archived"),
            "team": sorted(team_of(db, user)),
            "managed": sorted(managed_projects(db, user)),
            "reports": [{**r, "settings": json.loads(r["settings"]), "mine": r["user_id"] == user["id"]} for r in rows(
                db, "select * from saved_reports where user_id=? or shared order by name", user["id"])],
            "groups": []}
    tracked = set(data["managed"])  # projects whose total hours this person may see
    if is_admin(user):
        data["users"] = rows(db, "select id,name,email,role,active,can_rates from users order by name")
        data["groups"] = rows(db, "select * from groups_ order by name")
        data["group_members"] = rows(db, "select * from group_members")
        data["team_managers"] = rows(db, "select * from team_managers")
        data["managers"] = rows(db, "select * from project_managers")
        tracked = allowed
    else:  # members should not learn the whole client list
        mine = {p["client_id"] for p in projects}
        data["clients"] = [c for c in data["clients"] if c["id"] in mine]
        seen = {e["user_id"] for e in fetch_entries(db, user, {})} | set(data["team"])
        # a project manager also needs names to give people access to their project; no emails either way
        data["users"] += [u for u in rows(db, "select id,name,role,active from users order by name")
                          if u["id"] != user["id"] and (u["id"] in seen or (tracked and u["active"]))]
    if tracked:
        data["members"] = [m for m in rows(db, "select * from project_members") if m["project_id"] in tracked]
        month = datetime.now().strftime("%Y-%m")
        hours = {}
        for e in rows(db, "select e.*, p.estimate_monthly from entries e join projects p on p.id=e.project_id"):
            if e["project_id"] in tracked and (not e["estimate_monthly"] or e["day"].startswith(month)):
                hours[e["project_id"]] = hours.get(e["project_id"], 0) + seconds(e, False)
        data["project_seconds"] = hours
    if user["can_rates"]:
        data["rates"] = rows(db, "select * from rates")
    return data


def api(db, user, method, parts, q, body):
    """Route one signed-in request. parts is the path after /api."""
    name = parts[0]
    ident = int(parts[1]) if len(parts) > 1 else None
    route = (method, name)

    if route == ("GET", "bootstrap"):
        return bootstrap(db, user)
    if route == ("GET", "entries"):
        return fetch_entries(db, user, q)
    if route == ("POST", "entries"):
        return save_entry(db, user, body)
    if route == ("PUT", "entries") and ident:
        return save_entry(db, user, body, ident)
    if route == ("DELETE", "entries"):
        e = db.execute("select * from entries where id=?", (ident,)).fetchone()
        if not e or (e["user_id"] != user["id"] and not is_admin(user)):
            raise Fail(404, "Entry not found.")
        check_open(db, user, e["user_id"], date.fromisoformat(e["day"]))
        db.execute("delete from entries where id=?", (ident,))
        if e["end"]:
            log(db, user, f"Deleted entry: {entry_text(db, e)}", e["user_id"])
        return {}
    if route == ("POST", "weeks"):
        return change_week(db, user, body)
    if route in (("POST", "clients"), ("POST", "tags")):
        need_admin(user)
        return {"id": db.execute(f"insert into {name}(name) values(?)", (required_name(body),)).lastrowid}
    if route == ("POST", "tasks"):
        project = int(body["project_id"])
        if not is_admin(user) and project not in managed_projects(db, user):
            need_admin(user)
        return {"id": db.execute("insert into tasks(project_id,name) values(?,?)",
                                 (project, required_name(body))).lastrowid}
    if method == "PUT" and name in ("clients", "tags") and ident:
        need_admin(user)
        if "name" in body:
            db.execute(f"update {name} set name=? where id=?", (required_name(body), ident))
        if "archived" in body:
            sql = "insert or ignore into archived values(?,?)" if body["archived"] else "delete from archived where kind=? and id=?"
            db.execute(sql, (name, ident))
        return {}
    if route == ("POST", "options"):
        need_admin(user)
        db.execute("insert or ignore into field_options values(?,?)", (body["field"], required_name(body)))
        return {}
    if route == ("DELETE", "options"):  # past entries keep their text
        need_admin(user)
        db.execute("delete from field_options where field=? and name=?", (body["field"], body["name"]))
        return {}
    if route == ("POST", "groups"):
        need_admin(user)
        return {"id": db.execute("insert into groups_(name) values(?)", (required_name(body),)).lastrowid}
    if route == ("PUT", "groups") and ident:
        need_admin(user)
        replace_links(db, "group_members", "group_id", "user_id", ident, body["user_ids"])
        return {}
    if route == ("PUT", "team") and ident:
        need_admin(user)
        replace_links(db, "team_managers", "manager_id", "user_id", ident,
                      [v for v in body["user_ids"] if int(v) != ident])
        return {}
    if route == ("POST", "reports"):  # a saved report is only a set of filters; what it shows still follows permissions
        settings = body.get("settings")
        if not isinstance(settings, dict) or len(json.dumps(settings)) > 2000:
            raise Fail(400, "Some details are missing or invalid.")
        shared = int(bool(body.get("shared")) and is_admin(user))
        title = required_name(body)
        db.execute("delete from saved_reports where user_id=? and name=?", (user["id"], title))
        return {"id": db.execute("insert into saved_reports(user_id,name,settings,shared) values(?,?,?,?)",
                                 (user["id"], title, json.dumps(settings), shared)).lastrowid}
    if route == ("DELETE", "reports") and ident:
        if not db.execute("delete from saved_reports where id=? and (user_id=? or (shared and ?))",
                          (ident, user["id"], is_admin(user))).rowcount:
            raise Fail(404, "Saved report not found.")
        return {}
    if route == ("POST", "import"):
        result = import_csv(db, user, body)
        if result["committed"]:
            log(db, user, f'Imported {result["added"]} entries from a CSV file')
        return result
    if route == ("GET", "audit"):
        need_admin(user)
        return rows(db, """select a.id, a.at, a.what, u.name who, o.name about from audit a join users u on u.id=a.user_id
                           left join users o on o.id=a.about_id order by a.id desc limit 1000""")
    if route == ("POST", "projects"):
        return save_project(db, user, None, body)
    if route == ("PUT", "projects") and ident:
        return save_project(db, user, ident, body)
    if route == ("POST", "users") or (route == ("PUT", "users") and ident):
        return save_user(db, user, method, ident, body)
    if route == ("PUT", "rates") and ident:
        if not user["can_rates"]:
            raise Fail(403, "You do not have access to rates.")
        db.execute("insert or replace into rates values(?,?,?)",
                   (ident, number(body.get("billable")), number(body.get("cost"))))
        log(db, user, "Changed rates", ident)  # the amounts themselves are not written down
        return {}
    raise Fail(404, "Not found.")


def make_handler(db_path):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def send(self, status, payload, kind="application/json", headers=()):
            if isinstance(payload, bytes):
                data = payload
            else:
                data = (json.dumps(payload) if kind == "application/json" else payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", kind + "; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            for k, v in headers:
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(data)

        def handle_any(self):
            db = None
            try:
                # Stops another website reaching the test server by pointing its own domain at this computer.
                if self.headers.get("Host", "").split(":")[0] not in ("localhost", "127.0.0.1"):
                    raise Fail(403, "Local access only.")
                url = urlparse(self.path)
                q = {k: v[0] for k, v in parse_qs(url.query).items()}
                if self.command == "GET" and url.path in ("/", "/app.js", "/style.css"):
                    name = "index.html" if url.path == "/" else url.path[1:]
                    kind = {"html": "text/html", "js": "text/javascript", "css": "text/css"}[name.split(".")[-1]]
                    with open(os.path.join(HERE, "static", name), "rb") as f:
                        return self.send(200, f.read(), kind)
                if not url.path.startswith("/api/"):
                    raise Fail(404, "Not found.")
                parts = url.path[5:].split("/")
                body = {}
                if self.command != "GET":
                    if self.headers.get("X-App") != "1":
                        raise Fail(403, "Missing app header.")
                    size = int(self.headers.get("Content-Length") or 0)
                    if not 0 <= size <= (5_000_000 if parts == ["import"] else 1_000_000 if parts == ["export.xlsx"] else 100_000):
                        raise Fail(413, "Too large.")
                    body = json.loads(self.rfile.read(size) or b"{}")
                    if not isinstance(body, dict):
                        raise Fail(400, "Bad request.")
                db = connect(db_path)

                if parts == ["test-users"] and self.command == "GET":
                    return self.send(200, rows(db, "select id,name,role from users where active=1 order by name"))
                if parts == ["login"] and self.command == "POST":
                    if not db.execute("select 1 from users where id=? and active=1", (body.get("user_id"),)).fetchone():
                        raise Fail(403, "That account is not active.")
                    token = secrets.token_urlsafe(32)
                    SESSIONS[token] = int(body["user_id"])
                    return self.send(200, {}, headers=[("Set-Cookie", f"sid={token}; HttpOnly; SameSite=Strict; Path=/")])

                cookie = SimpleCookie(self.headers.get("Cookie", "")).get("sid")
                token = cookie.value if cookie else None
                if parts == ["logout"] and self.command == "POST":
                    SESSIONS.pop(token, None)
                    return self.send(200, {})
                found = db.execute("select * from users where id=? and active=1", (SESSIONS.get(token),)).fetchone()
                if not found:
                    raise Fail(401, "Sign in first.")
                user = dict(found)

                span = "_".join("".join(c for c in q.get(k, "") if c.isdigit() or c == "-")[:10] for k in ("from", "to"))
                if parts == ["export.xlsx"] and self.command == "POST":
                    return self.send(200, excel_export(db, user, q, body),
                                     "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                                     [("Content-Disposition", f'attachment; filename="Time_Report_{span}.xlsx"')])
                if parts == ["export.csv"] and self.command == "GET":
                    return self.send(200, csv_export(db, fetch_entries(db, user, q), user["can_rates"]), "text/csv",
                                     [("Content-Disposition", f'attachment; filename="Time_Report_Detailed_{span}.csv"')])
                with db:  # one transaction: all of a change saves, or none of it
                    result = api(db, user, self.command, parts, q, body)
                self.send(200, result)
            except Fail as e:
                self.send(e.status, {"error": e.message})
            except sqlite3.IntegrityError:
                self.send(409, {"error": "That already exists, or refers to something that does not."})
            except (KeyError, ValueError, TypeError, OverflowError, OSError):
                self.send(400, {"error": "Some details are missing or invalid."})
            finally:
                if db:
                    db.close()

        do_GET = do_POST = do_PUT = do_DELETE = handle_any

    return Handler


if __name__ == "__main__":
    path = os.path.join(HERE, "time.db")
    init(path)
    print("Test build running at http://localhost:8765  (Ctrl+C to stop)")
    ThreadingHTTPServer(("127.0.0.1", 8765), make_handler(path)).serve_forever()
