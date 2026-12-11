#!/usr/bin/env python3
"""Lists recent screenshots/images from /tmp, ~/Pictures/Screenshots, and an optional project folder.
Mirrors the top N into <app_home>/data/screenshots-cache/ (keyed by path+mtime, pruned automatically)
so Herdr's image() can render them cleanly without reloading the mod.
Prints JSON: {"items": [{"path", "asset", "name", "source", "mtime", "size", "width", "height"}]}
"""
import hashlib, json, os, shutil, struct, sys

EXTS = {".png", ".jpg", ".jpeg", ".webp"}
MAX_ITEMS = 30


def image_dims(path):
    """Fast header-only pixel dimensions for PNG, JPEG, and WebP (no external libraries)."""
    try:
        with open(path, "rb") as f:
            head = f.read(32)
            if len(head) >= 24 and head[:8] == b"\x89PNG\r\n\x1a\n":
                w, h = struct.unpack(">II", head[16:24])
                return w, h
            if len(head) >= 30 and head[:4] == b"RIFF" and head[8:12] == b"WEBP":
                chunk = head[12:16]
                if chunk == b"VP8X" and len(head) >= 30:
                    w = 1 + int.from_bytes(head[24:27], "little")
                    h = 1 + int.from_bytes(head[27:30], "little")
                    return w, h
                if chunk == b"VP8 " and len(head) >= 30:
                    w, h = struct.unpack("<HH", head[26:30])
                    return w & 0x3FFF, h & 0x3FFF
                if chunk == b"VP8L" and len(head) >= 25:
                    b0, b1, b2, b3 = head[21:25]
                    w = 1 + (((b1 & 0x3F) << 8) | b0)
                    h = 1 + (((b3 & 0x0F) << 10) | (b2 << 2) | ((b1 & 0xC0) >> 6))
                    return w, h
            if len(head) >= 2 and head[:2] == b"\xff\xd8":
                f.seek(2)
                while True:
                    b = f.read(1)
                    if not b:
                        break
                    while b == b"\xff":
                        b = f.read(1)
                    if not b:
                        break
                    marker = b[0]
                    if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                        seg = f.read(7)
                        if len(seg) == 7:
                            h, w = struct.unpack(">HH", seg[3:7])
                            return w, h
                        break
                    seg_len = f.read(2)
                    if len(seg_len) < 2:
                        break
                    n = struct.unpack(">H", seg_len)[0]
                    if n < 2:
                        break
                    f.seek(n - 2, os.SEEK_CUR)
    except Exception:
        pass
    return 0, 0


def scan_dir(folder, source, out, seen, depth=0, inside=False):
    if not folder or not os.path.isdir(folder):
        return
    try:
        entries = list(os.scandir(folder))
    except OSError:
        return
    for e in entries:
        try:
            if e.name.startswith("."):
                continue
            if e.is_file(follow_symlinks=False):
                ext = os.path.splitext(e.name)[1].lower()
                if ext not in EXTS:
                    continue
                rp = os.path.realpath(e.path)
                if rp in seen:
                    continue
                st = e.stat(follow_symlinks=False)
                if st.st_size < 64:
                    continue
                seen.add(rp)
                out.append({
                    "path": e.path,
                    "name": e.name,
                    "source": source,
                    "mtime": int(st.st_mtime * 1000),
                    "size": st.st_size,
                    "ext": ext,
                })
            elif depth > 0 and e.is_dir(follow_symlinks=False) and e.name.lower() in ("screenshots", "shots"):
                # A screenshots folder's own subfolders count too (e.g. screenshots/screenshots-cache/).
                scan_dir(e.path, source, out, seen, 1, inside=True)
            elif inside and depth > 0 and e.is_dir(follow_symlinks=False):
                scan_dir(e.path, source, out, seen, depth - 1, inside=True)
        except OSError:
            continue


def main():
    home = os.path.expanduser("~")
    app_home = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] else os.path.join(home, ".config", "herdr-app")
    project = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] else ""
    custom = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else ""
    items = []
    seen = set()
    scan_dir("/tmp", "tmp", items, seen, depth=0)
    scan_dir(os.path.join(home, "Pictures", "Screenshots"), "system", items, seen, depth=0)
    scan_dir(os.path.join(home, "Pictures"), "system", items, seen, depth=0)
    scan_dir(os.path.join(home, "Desktop"), "system", items, seen, depth=0)
    if project:
        scan_dir(project, "project", items, seen, depth=1)
    if custom:
        scan_dir(custom, "custom", items, seen, depth=1)
    items.sort(key=lambda x: x["mtime"], reverse=True)
    items = items[:MAX_ITEMS]

    cache_rel = "data/screenshots-cache"
    cache_dir = os.path.join(app_home, cache_rel)
    os.makedirs(cache_dir, exist_ok=True)
    keep = set()
    out = []
    for it in items:
        w, h = image_dims(it["path"])
        key = hashlib.sha1(f"{it['path']}|{it['mtime']}|{it['size']}".encode()).hexdigest()[:14]
        fname = f"{key}{it['ext']}"
        dst = os.path.join(cache_dir, fname)
        if not os.path.exists(dst):
            try:
                tmp = dst + ".tmp"
                shutil.copyfile(it["path"], tmp)
                os.replace(tmp, dst)
            except OSError:
                continue
        keep.add(fname)
        out.append({
            "path": it["path"],
            "asset": f"{cache_rel}/{fname}",
            "name": it["name"],
            "source": it["source"],
            "mtime": it["mtime"],
            "size": it["size"],
            "width": w,
            "height": h,
        })
    # Prune stale cached thumbnails.
    try:
        for e in os.scandir(cache_dir):
            if e.name not in keep:
                try:
                    os.unlink(e.path)
                except OSError:
                    pass
    except OSError:
        pass
    print(json.dumps({"items": out}))


if __name__ == "__main__":
    main()
