// Pure rules of the Git tree (no Herdr imports, so node can load it): reading git's output and
// giving each commit a column.

export const SEP = "\x1f";
export const LOG_FORMAT = ["%H", "%P", "%D", "%an", "%ct", "%s"].join("%x1f");

// "HEAD -> master, origin/master, tag: v1" (with --decorate=full) as { kind, name, head }.
function parseRefs(text) {
  return text.split(", ").filter(Boolean).map((raw) => {
    const head = raw.startsWith("HEAD -> ");
    const ref = head ? raw.slice(8) : raw;
    if (ref === "HEAD") return { kind: "head", name: "HEAD", head: true };
    if (ref.startsWith("tag: ")) return { kind: "tag", name: ref.slice(5).replace("refs/tags/", ""), head };
    if (ref.startsWith("refs/heads/")) return { kind: "local", name: ref.slice(11), head };
    if (ref.startsWith("refs/remotes/")) return { kind: "remote", name: ref.slice(13), head };
    return { kind: "other", name: ref.replace(/^refs\//, ""), head };
  }).filter((r) => !(r.kind === "remote" && r.name.endsWith("/HEAD")) && r.kind !== "other");
}

export function parseLog(text) {
  return text.split("\n").filter(Boolean).map((line) => {
    const [hash, parents, refs, author, time, ...subject] = line.split(SEP);
    return { hash, parents: parents.split(" ").filter(Boolean), refs: parseRefs(refs), author, time: Number(time) * 1000, subject: subject.join(SEP) };
  });
}

// `git status --porcelain=v2 --branch`: where HEAD is, and how many files are not committed.
export function parseStatus(text) {
  const out = { head: null, branch: null, upstream: null, ahead: 0, behind: 0, changed: 0, untracked: 0, conflicts: 0 };
  for (const line of text.split("\n")) {
    if (line.startsWith("# branch.oid ")) out.head = line.slice(13);
    else if (line.startsWith("# branch.head ")) out.branch = line.slice(14) === "(detached)" ? null : line.slice(14);
    else if (line.startsWith("# branch.upstream ")) out.upstream = line.slice(18);
    else if (line.startsWith("# branch.ab ")) {
      const m = line.match(/\+(\d+) -(\d+)/);
      if (m) { out.ahead = Number(m[1]); out.behind = Number(m[2]); }
    } else if (line.startsWith("1 ") || line.startsWith("2 ")) out.changed++;
    else if (line.startsWith("u ")) out.conflicts++;
    else if (line.startsWith("? ")) out.untracked++;
  }
  return out;
}

// A column per open line of history. A line keeps its column until its commit is reached, so
// everything is drawn with vertical strokes plus one sideways stroke at the commit's height.
// Each row: lane (the commit's column), up / down (columns with a stroke above / below the
// middle), from / to (the furthest columns the sideways stroke joins), width (columns in use).
export function layoutGraph(commits) {
  const lanes = [];
  const free = () => { const i = lanes.indexOf(null); return i < 0 ? lanes.length : i; };
  return commits.map((c) => {
    const up = lanes.flatMap((h, i) => (h ? [i] : []));
    const mine = lanes.flatMap((h, i) => (h === c.hash ? [i] : []));
    const lane = mine[0] ?? free();
    for (const i of mine) lanes[i] = null;
    lanes[lane] = null;
    const joined = [lane, ...mine];
    c.parents.forEach((p, n) => {
      const open = lanes.indexOf(p);
      if (n === 0) {
        // The first parent carries on in this column; lines that meet there join at that commit.
        lanes[lane] = p;
      } else if (open >= 0) joined.push(open);
      else { const i = free(); lanes[i] = p; joined.push(i); }
    });
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    const down = lanes.flatMap((h, i) => (h ? [i] : []));
    return { ...c, lane, up, down, from: Math.min(...joined), to: Math.max(...joined), width: Math.max(lane, ...up, ...down) + 1 };
  });
}
