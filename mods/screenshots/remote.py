#!/usr/bin/env python3
"""Screenshots on the other machines (`hc machine ls`), for the screenshots panel.

Each connected machine runs its own copy of scan.py (from its HERDR_APP_HOME, else ~/.config/herdr-app), and
the images it lists are copied here with `hc exec --on <machine> cat`, into
<app_home>/data/screenshots-remote/<machine>/ (keyed by path+mtime+size, so each image comes over once; the
ones a machine no longer lists are removed). Machines are read at the same time; one that fails is reported
in "errors" and the others still show.

Usage: remote.py <app_home> [<machine> <project folder on it>]
Prints JSON: {"items": [{... scan.py's fields, "machine", "local", "asset"}], "errors": ["<machine>: why"]}
"""
import hashlib, json, os, re, shutil, subprocess, sys
from concurrent.futures import ThreadPoolExecutor

HC = shutil.which("hc") or os.path.expanduser("~/.local/bin/hc")
SCAN = 'exec python3 "${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods/screenshots/scan.py" "" "$1"'
LIST_S, COPY_S = 20, 30  # seconds: one machine's listing, one image


def hc(args, timeout):
    return subprocess.run([HC, *args], capture_output=True, timeout=timeout)


def machines():
    r = hc(["machine", "ls"], 10)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.decode(errors="replace").strip() or "hc machine ls failed")
    return [m["name"] for m in json.loads(r.stdout).get("machines", []) if m.get("state") == "connected" and m.get("name")]


def fetch(app_home, machine, project):
    rel = f"data/screenshots-remote/{re.sub(r'[^A-Za-z0-9._-]', '_', machine)}"
    folder = os.path.join(app_home, rel)
    r = hc(["exec", "--on", machine, "sh", "-c", SCAN, "sh", project], LIST_S)
    if r.returncode != 0:
        raise RuntimeError((r.stderr.decode(errors="replace").strip().splitlines() or ["scan failed"])[-1])
    os.makedirs(folder, exist_ok=True)
    out, keep = [], set()
    for it in json.loads(r.stdout or "{}").get("items", []):
        ext = os.path.splitext(it["name"])[1].lower()
        fname = hashlib.sha1(f"{it['path']}|{it['mtime']}|{it['size']}".encode()).hexdigest()[:14] + ext
        dst = os.path.join(folder, fname)
        if not os.path.exists(dst):
            c = hc(["exec", "--on", machine, "cat", it["path"]], COPY_S)
            if c.returncode != 0 or len(c.stdout) != it["size"]:
                continue  # gone or still being written: next run tries again
            with open(dst + ".tmp", "wb") as f:
                f.write(c.stdout)
            os.replace(dst + ".tmp", dst)
        keep.add(fname)
        out.append({**it, "machine": machine, "local": dst, "asset": f"{rel}/{fname}"})
    for e in os.scandir(folder):
        if e.name not in keep:
            try:
                os.unlink(e.path)
            except OSError:
                pass
    return out


def main():
    app_home = sys.argv[1]
    on, project = (sys.argv[2], sys.argv[3]) if len(sys.argv) > 3 else ("", "")
    items, errors = [], []
    try:
        names = machines()
    except Exception as e:
        print(json.dumps({"items": [], "errors": [str(e)]}))
        return
    with ThreadPoolExecutor(max_workers=max(1, len(names))) as pool:
        jobs = {m: pool.submit(fetch, app_home, m, project if m == on else "") for m in names}
    for m, job in jobs.items():
        try:
            items += job.result()
        except Exception as e:
            errors.append(f"{m}: {e}")
    items.sort(key=lambda x: x["mtime"], reverse=True)
    print(json.dumps({"items": items, "errors": errors}))


if __name__ == "__main__":
    main()
