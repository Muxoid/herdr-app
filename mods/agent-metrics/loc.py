#!/usr/bin/env python3
"""Lines of code in the git project holding a folder, for the Metrics panel. Prints one JSON object:

  {"repo": name, "root": path, "total": n, "files": n, "by": {language: lines}}  or  {"error": why}

Counts non-blank lines of source files that git tracks or would track (untracked but not ignored), so
what agents just wrote counts before it is committed. Data, docs, lock files, minified and vendored
files don't count. A per-file cache (size and mtime) keeps repeat runs quick.
"""
import json, os, subprocess, sys

LANG = {
    "py": "Python", "js": "JavaScript", "mjs": "JavaScript", "cjs": "JavaScript", "jsx": "JavaScript",
    "ts": "TypeScript", "tsx": "TypeScript", "rs": "Rust", "go": "Go", "c": "C", "h": "C/C++ header",
    "cc": "C++", "cpp": "C++", "cxx": "C++", "hpp": "C/C++ header", "hh": "C/C++ header", "cs": "C#",
    "java": "Java", "kt": "Kotlin", "kts": "Kotlin", "swift": "Swift", "m": "Objective-C", "mm": "Objective-C",
    "rb": "Ruby", "php": "PHP", "lua": "Lua", "gd": "GDScript", "gdshader": "Godot shader", "shader": "Shader",
    "glsl": "Shader", "hlsl": "Shader", "wgsl": "Shader", "sh": "Shell", "bash": "Shell", "zsh": "Shell",
    "fish": "Shell", "ps1": "PowerShell", "html": "HTML", "htm": "HTML", "css": "CSS", "scss": "CSS",
    "sass": "CSS", "less": "CSS", "vue": "Vue", "svelte": "Svelte", "sql": "SQL", "dart": "Dart",
    "zig": "Zig", "nim": "Nim", "ex": "Elixir", "exs": "Elixir", "erl": "Erlang", "hs": "Haskell",
    "ml": "OCaml", "scala": "Scala", "clj": "Clojure", "r": "R", "jl": "Julia", "pl": "Perl", "qml": "QML",
    "cmake": "CMake", "mk": "Make", "nix": "Nix", "tf": "Terraform", "proto": "Protobuf", "graphql": "GraphQL",
}
NAMES = {"Makefile": "Make", "CMakeLists.txt": "CMake", "Dockerfile": "Docker", "PKGBUILD": "Shell", "Justfile": "Make"}
SKIP_DIRS = {"node_modules", "vendor", "dist", "build", "target", ".godot", "__pycache__", "third_party", "external"}
MAX_BYTES = 2_000_000
HERDR = os.environ.get("HERDR_APP_HOME") or os.path.join(os.path.expanduser("~"), ".config", "herdr-app")
CACHE = os.path.join(HERDR, "data", "agent-metrics", "loc-cache.json")


def language(path):
    base = os.path.basename(path)
    if base in NAMES:
        return NAMES[base]
    if ".min." in base or base.endswith(".d.ts"):
        return None
    ext = base.rsplit(".", 1)[-1].lower() if "." in base else ""
    if ext in LANG:
        return LANG[ext]
    if not ext:  # a script without an extension, known by its first line
        try:
            with open(path, "rb") as f:
                head = f.read(64)
        except OSError:
            return None
        if head.startswith(b"#!"):
            first = head.split(b"\n")[0]
            for k, v in ((b"python", "Python"), (b"node", "JavaScript"), (b"sh", "Shell"), (b"ruby", "Ruby"), (b"perl", "Perl")):
                if k in first:
                    return v
    return None


def count(path):
    with open(path, "rb") as f:
        data = f.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES or b"\0" in data[:8192]:
        return 0
    lines = data.split(b"\n")
    if lines and max(len(x) for x in lines) > 2000:  # minified or generated
        return 0
    return sum(1 for x in lines if x.strip())


def main():
    folder = sys.argv[1] if len(sys.argv) > 1 else "."
    try:
        root = subprocess.run(["git", "-C", folder, "rev-parse", "--show-toplevel"], capture_output=True, text=True, timeout=20, check=True).stdout.strip()
        names = subprocess.run(["git", "-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
                               capture_output=True, timeout=60, check=True).stdout.decode("utf-8", "surrogateescape").split("\0")
    except (OSError, subprocess.SubprocessError):
        print(json.dumps({"error": "not a git project"}))
        return
    try:
        with open(CACHE) as f:
            cache = json.load(f)
    except (OSError, ValueError):
        cache = {}
    mine = cache.get(root, {})
    keep, by, files = {}, {}, 0
    for rel in names:
        if not rel or any(p in SKIP_DIRS for p in rel.split("/")[:-1]):
            continue
        full = os.path.join(root, rel)
        lang = language(full)
        if not lang:
            continue
        try:
            st = os.stat(full)
        except OSError:
            continue  # deleted but not yet committed
        sig = [st.st_size, st.st_mtime_ns]
        hit = mine.get(rel)
        if hit and hit[:2] == sig:
            n = hit[2]
        else:
            try:
                n = count(full)
            except OSError:
                continue
        keep[rel] = sig + [n]
        if n:
            by[lang] = by.get(lang, 0) + n
            files += 1
    cache[root] = keep
    try:
        os.makedirs(os.path.dirname(CACHE), exist_ok=True)
        with open(CACHE + ".tmp", "w") as f:
            json.dump(cache, f)
        os.replace(CACHE + ".tmp", CACHE)
    except OSError:
        pass
    print(json.dumps({"repo": os.path.basename(root), "root": root, "total": sum(by.values()), "files": files,
                      "by": dict(sorted(by.items(), key=lambda kv: -kv[1]))}))


if __name__ == "__main__":
    main()
