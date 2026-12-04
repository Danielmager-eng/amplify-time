"""Starting data copied from the Clockify screenshots (Dec 2026). No time entries, no rates."""

# name, email, role, rate access, active
USERS = [
    ("Avi", "avi@amplifyops.io", "admin", 0, 1),
    ("Caleb Phillips", "caleb@amplifyops.io", "owner", 1, 1),
    ("Christian Schwenk", "christian@amplifyops.io", "member", 0, 1),
    ("Daniel", "daniel@amplifyops.io", "admin", 1, 1),
    ("James Traynelis", "james@amplifyops.io", "member", 0, 1),
    ("Jenny Nauman", "jenny@amplifyops.io", "member", 0, 0),
    ("John", "john@in8logic.nl", "member", 0, 1),
    ("Johnny Stockdill", "johnny@amplifyops.io", "member", 0, 1),
    ("Laura Alonso", "laura@amplifyops.io", "member", 0, 0),
    ("Mich", "mich@amplifyops.io", "admin", 0, 1),
    ("Ruth Bord", "ruth@amplifyops.io", "member", 0, 1),
    ("Tess", "tess@amplifyops.io", "admin", 0, 1),
]
CLIENTS = ["AmplifyOps", "Astral Brands", "Biometrica", "Costa Rica Collection", "ElectricSage", "Expedite Commerce",
           "Hideaway Hull Bay", "HowToRobot", "ONE", "ONS", "Peddle", "PollEverywhere", "SkillWork", "StringRay Media",
           "TalentAux", "TQM", "Virelli", "WiRe Innovation"]
# name, client, color, private, estimate hours, resets monthly, ONE custom fields
PROJECTS = [
    ("AstralBrands: 342", "Astral Brands", "#e91e63"),
    ("Biometrica", "Biometrica", "#ff5722"),
    ("CRC: 339", "Costa Rica Collection", "#e91e63"),
    ("Expedite Commerce", "Expedite Commerce", "#5c6bc0"),
    ("Hideaway Hull Bay: 318", "Hideaway Hull Bay", "#8d6e63"),
    ("HowToRobot #358", "HowToRobot", "#1976d2"),
    ("Internal | Admin & Exec", "AmplifyOps", "#8d6e63", 1),
    ("MarketSmart", "Peddle", "#ff5722"),
    ("ONE: 347 (Retainer)", "ONE", "#039be5", 0, 40, 1, 1),
    ("ONE: Technical Dev", "ONE", "#e91e63", 0, None, 0, 1),
    ("ONS: 328 (B2B Marketing)", "ONS", "#039be5"),
    ("Poll Everywhere: 331", "PollEverywhere", "#ab47bc"),
    ("SkillWork: 315", "SkillWork", "#00897b"),
    ("SoW #359 | Advensus | HubSpot Sales System Rebuild | Electric Sage", "ElectricSage", "#689f38"),
    ("Stingray Media", "ElectricSage", "#5c6bc0"),
    ("Supered Incubator", "AmplifyOps", "#ab47bc"),
    ("TalentAux: 343", "TalentAux", "#1976d2"),
    ("TQM: Retainer", "TQM", "#00897b"),
]
TAGS = ["Coordination", "Marketing", "RevOps", "Sales", "Service", "Technical Dev."]


def load(db):
    db.executemany("insert into users(name,email,role,can_rates,active) values(?,?,?,?,?)", USERS)
    db.executemany("insert into clients(name) values(?)", [(c,) for c in CLIENTS])
    ids = {r["name"]: r["id"] for r in db.execute("select * from clients")}
    defaults = (0, None, 0, 0)  # private, estimate, monthly, custom fields
    for p in PROJECTS:
        name, client, color = p[:3]
        private, estimate, monthly, custom = p[3:] + defaults[len(p) - 3:]
        db.execute("insert into projects(name,client_id,color,private,estimate_hours,estimate_monthly,custom_fields)"
                   " values(?,?,?,?,?,?,?)", (name, ids[client], color, private, estimate, monthly, custom))
    db.executemany("insert into tags(name) values(?)", [(t,) for t in TAGS])
