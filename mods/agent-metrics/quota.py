#!/usr/bin/env python3
"""Account quota for the Metrics QUOTA block. Prints one JSON object:

  {"at": ms, "providers": [{"id", "name", "as_of": ms|null, "error": str|null,
                            "windows": [{"group", "name", "used": 0-100|null, "resets": ms|null, "off": bool}]}]}

  claude       the last rate_limits Claude Code gave its status line (claude_statusline.py saves them)
  antigravity  `agy usage --json` (per model group: weekly and 5-hour limits, as % remaining)
  codex        the last rate limits Codex wrote into a rollout (5-hour and weekly windows)
Read-only, no credentials. Every reading is saved to data/agent-metrics/quota.db (SQLite): the latest per
window, plus a history. A source with nothing to report now (Codex maxed out, no recent session) shows its
last saved reading instead, with its age, so the weekly allotment is never lost.
"""
import glob, json, os, shutil, sqlite3, subprocess, sys, time
from datetime import datetime

HERDR = os.environ.get("HERDR_APP_HOME") or os.path.join(os.path.expanduser("~"), ".config", "herdr-app")
CLAUDE_FILE = os.path.join(HERDR, "data", "agent-metrics", "claude-quota.json")
DB_FILE = os.path.join(HERDR, "data", "agent-metrics", "quota.db")
CODEX_HOME = os.environ.get("CODEX_HOME") or os.path.join(os.path.expanduser("~"), ".codex")
CODEX_DAYS = 8  # rollouts changed in this many days are searched for the last reading
NAMES = {"five_hour": "5H", "seven_day": "7D", "seven_day_opus": "7D OPUS", "seven_day_sonnet": "7D SONNET"}


def to_ms(v):
    """Epoch seconds or ms, or an ISO time, as epoch ms; None when unknown."""
    if isinstance(v, (int, float)):
        return int(v if v > 1e12 else v * 1000)
    if isinstance(v, str) and v.strip():
        try:
            return int(datetime.fromisoformat(v.strip().replace("Z", "+00:00")).timestamp() * 1000)
        except ValueError:
            return None
    return None


def claude():
    p = {"id": "claude", "name": "CLAUDE", "as_of": None, "error": None, "windows": []}
    try:
        with open(CLAUDE_FILE) as f:
            d = json.load(f)
    except FileNotFoundError:
        p["error"] = "no data yet: shows after a Claude Code reply (status line)"
        return p
    except (OSError, ValueError) as e:
        p["error"] = f"unreadable: {e}"
        return p
    p["as_of"] = d.get("at")
    limits = d.get("rate_limits") or {}
    for key, w in limits.items():
        if not isinstance(w, dict):
            continue
        used = w.get("used_percentage", w.get("utilization"))
        p["windows"].append({"group": "", "name": NAMES.get(key, key.replace("_", " ").upper()),
                             "used": float(used) if isinstance(used, (int, float)) else None,
                             "resets": to_ms(w.get("resets_at")), "off": False})
    order = list(NAMES)
    p["windows"].sort(key=lambda w: next((i for i, k in enumerate(order) if NAMES[k] == w["name"]), 99))
    return p


def antigravity():
    p = {"id": "antigravity", "name": "ANTIGRAVITY", "as_of": None, "error": None, "windows": []}
    agy = shutil.which("agy")
    if not agy:
        return None
    try:
        r = subprocess.run([agy, "usage", "--json"], capture_output=True, text=True, timeout=25)
        d = json.loads(r.stdout)
    except subprocess.TimeoutExpired:
        p["error"] = "agy usage timed out"
        return p
    except (OSError, ValueError) as e:
        p["error"] = f"agy usage failed: {e}"
        return p
    if d.get("status") != "SUCCESS":
        p["error"] = str(d.get("error") or d.get("status") or "agy usage failed")
        return p
    p["as_of"] = int(time.time() * 1000)
    for line in str(d.get("response") or "").splitlines():
        cols = line.split("\t")
        if len(cols) < 3:
            continue
        group, label, value = cols[0].strip(), cols[1].strip(), cols[2].strip()
        name = "5H" if "five" in label.lower() else "WEEK" if "week" in label.lower() else label.upper()
        off = value.lower() == "disabled"
        used = None
        if value.endswith("%"):
            try:
                used = 100.0 - float(value[:-1])  # agy reports what is left
            except ValueError:
                pass
        p["windows"].append({"group": group.replace(" models", "").replace(" Models", "").replace(" and ", "+").upper(), "name": name,
                             "used": used, "resets": to_ms(cols[3]) if len(cols) > 3 else None, "off": off})
    return p


def win_name(minutes, fallback):
    if not minutes:
        return fallback
    return f"{round(minutes / 1440)}D" if minutes >= 1440 else f"{round(minutes / 60)}H"


def codex():
    """The newest token_count in Codex's rollouts that carries a real limit. A maxed-out account writes
    rate_limits with primary and secondary null, so those records are skipped."""
    p = {"id": "codex", "name": "CODEX", "as_of": None, "error": None, "windows": []}
    root = os.path.join(CODEX_HOME, "sessions")
    if not os.path.isdir(root):
        return None
    cutoff = time.time() - CODEX_DAYS * 86400
    files = []
    for f in glob.glob(os.path.join(root, "*", "*", "*", "rollout-*.jsonl")):
        try:
            m = os.path.getmtime(f)
        except OSError:
            continue
        if m >= cutoff:
            files.append((m, f))
    best = None
    for m, f in sorted(files, reverse=True):
        if best and best[0] >= m * 1000:
            break  # older files can't hold a newer record
        try:
            with open(f, "rb") as fh:
                lines = fh.read().split(b"\n")
        except OSError:
            continue
        for line in reversed(lines):
            if b'"rate_limits"' not in line:
                continue
            try:
                d = json.loads(line)
            except ValueError:
                continue
            rl = (d.get("payload") or {}).get("rate_limits") or {}
            if not (rl.get("primary") or rl.get("secondary")):
                continue
            at = to_ms(d.get("timestamp")) or int(m * 1000)
            if not best or at > best[0]:
                best = (at, rl)
            break
    if not best:
        p["error"] = "no reading yet: shows after a Codex reply"
        return p
    p["as_of"], rl = best
    plan = str(rl.get("plan_type") or "").upper()
    for key, fallback in (("primary", "5H"), ("secondary", "7D")):
        w = rl.get(key)
        if not isinstance(w, dict):
            continue
        used = w.get("used_percent")
        p["windows"].append({"group": plan, "name": win_name(w.get("window_minutes"), fallback),
                             "used": float(used) if isinstance(used, (int, float)) else None,
                             "resets": to_ms(w.get("resets_at")), "off": False})
    return p


def db_open():
    os.makedirs(os.path.dirname(DB_FILE), exist_ok=True)
    db = sqlite3.connect(DB_FILE, timeout=10)
    db.executescript("""
        CREATE TABLE IF NOT EXISTS latest (provider TEXT, name TEXT, grp TEXT, win TEXT, used REAL, resets INTEGER,
            off INTEGER, as_of INTEGER, PRIMARY KEY (provider, grp, win));
        CREATE TABLE IF NOT EXISTS history (provider TEXT, grp TEXT, win TEXT, used REAL, resets INTEGER,
            as_of INTEGER, PRIMARY KEY (provider, grp, win, as_of));
    """)
    return db


def db_save(db, p):
    """A fresh reading replaces the provider's saved windows and adds to the history."""
    if not p.get("windows") or not p.get("as_of"):
        return
    db.execute("DELETE FROM latest WHERE provider = ?", (p["id"],))
    for w in p["windows"]:
        db.execute("INSERT OR REPLACE INTO latest VALUES (?,?,?,?,?,?,?,?)",
                   (p["id"], p["name"], w["group"], w["name"], w["used"], w["resets"], int(w["off"]), p["as_of"]))
        db.execute("INSERT OR IGNORE INTO history VALUES (?,?,?,?,?,?)",
                   (p["id"], w["group"], w["name"], w["used"], w["resets"], p["as_of"]))


def db_saved(db, pid):
    """The provider's last saved reading; a window whose reset has passed since starts again at 0."""
    rows = db.execute("SELECT name, grp, win, used, resets, off, as_of FROM latest WHERE provider = ? ORDER BY rowid", (pid,)).fetchall()
    if not rows:
        return None
    now = int(time.time() * 1000)
    wins = [{"group": g, "name": w, "used": 0.0 if r and r < now else u, "resets": None if r and r < now else r, "off": bool(o)}
            for _n, g, w, u, r, o, _a in rows]
    return {"id": pid, "name": rows[0][0], "as_of": max(r[6] for r in rows), "error": None, "windows": wins, "saved": True}


def main():
    out = []
    for f in (claude, antigravity, codex):
        try:
            p = f()
        except Exception as e:  # one source failing must not hide the other
            p = {"id": f.__name__, "name": f.__name__.upper(), "as_of": None, "error": str(e), "windows": []}
        if p:
            out.append(p)
    try:
        db = db_open()
        with db:
            seen = set()
            for i, p in enumerate(out):
                seen.add(p["id"])
                if p["windows"]:
                    db_save(db, p)
                else:
                    saved = db_saved(db, p["id"])
                    if saved:
                        out[i] = saved
            # a source gone entirely (agy uninstalled, no Codex folder) still shows what it last said
            for (pid,) in db.execute("SELECT DISTINCT provider FROM latest").fetchall():
                if pid not in seen:
                    saved = db_saved(db, pid)
                    if saved:
                        out.append(saved)
        db.close()
    except sqlite3.Error as e:
        print(f"quota.db: {e}", file=sys.stderr)
    print(json.dumps({"at": int(time.time() * 1000), "providers": out}))


if __name__ == "__main__":
    main()
