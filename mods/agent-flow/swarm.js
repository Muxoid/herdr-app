// Pure rules of the Swarm tab (no Herdr imports, so `node --test` can load it): how the Antigravity /swarm
// board that swarm_read.py prints becomes lanes, member states and posts.

// A member's state, for its stamp. `total`: the board's post count (for unread).
//   killed: removed from the swarm      working: running and awake (wake_mode "working")
//   listening: running, wakes on @mentions      else the phase in lower case (waiting, parked, done...)
export function memberState(m, total) {
  const unread = Math.max(0, (total ?? 0) - (m?.last_read_seq ?? total ?? 0));
  let state;
  if (!m) state = "unknown";
  else if (m.killed) state = "killed";
  else if (m.phase === "RUNNING") state = m.wake_mode === "mentions" ? "listening" : "working";
  else state = String(m.phase ?? "unknown").toLowerCase();
  return { state, active: state === "working", unread };
}

// Lanes: the coordinator first (its own lane), then one per plan thread, then members no thread names.
// Each lane: { id, title, goal, names[] }. Thread tasks that are not members (yet) are kept: the lane
// shows them as not spawned.
export function lanesOf(swarm) {
  const members = swarm?.members ?? {};
  const names = Object.keys(members);
  const coordinators = names.filter((n) => members[n]?.role === "coordinator" || n === "coordinator");
  const placed = new Set(coordinators);
  const lanes = [];
  if (coordinators.length) lanes.push({ id: "coordinator", title: "COORDINATOR", goal: swarm?.goal?.line ?? "", names: coordinators });
  for (const t of swarm?.threads ?? []) {
    const own = (t.tasks ?? []).filter((n) => !placed.has(n));
    own.forEach((n) => placed.add(n));
    lanes.push({ id: t.id ?? t.title, title: String(t.title ?? t.id ?? "THREAD").toUpperCase(), goal: t.goal ?? "", names: own });
  }
  const rest = names.filter((n) => !placed.has(n));
  if (rest.length) lanes.push({ id: "unthreaded", title: "UNTHREADED", goal: "Members no plan thread names", names: rest });
  return lanes;
}

// The @names a post addresses, in order, without repeats (only names that look like swarm members).
export function mentionsOf(text) {
  const out = [];
  for (const m of String(text ?? "").matchAll(/(^|[^\w@])@([A-Za-z][\w-]*)/g)) if (!out.includes(m[2])) out.push(m[2]);
  return out;
}

// Board time ("2026-12-11 11:42:09", local) as epoch ms; null when it doesn't parse.
export function timeOf(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(s ?? ""));
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}

export function ago(ms, now) {
  if (ms == null) return "";
  const sec = Math.max(0, Math.round((now - ms) / 1000));
  return sec < 60 ? `${sec}s` : sec < 3600 ? `${Math.floor(sec / 60)}m` : sec < 86400 ? `${Math.floor(sec / 3600)}h` : `${Math.floor(sec / 86400)}d`;
}

// Posts shown, newest first. `focus`: a member name; keeps posts by it or mentioning it.
export function postsFor(posts, focus) {
  const list = (posts ?? []).slice().reverse();
  return focus ? list.filter((p) => p.agent === focus || mentionsOf(p.text).includes(focus)) : list;
}

// A post body as one paragraph, cut near `max` characters on a word.
export function clip(text, max) {
  const s = String(text ?? "").replace(/[*`#>]+/g, "").replace(/\s+/g, " ").trim();
  if (s.length <= max) return { text: s, cut: false };
  const at = s.lastIndexOf(" ", max);
  return { text: s.slice(0, at > max * 0.6 ? at : max).trimEnd() + "…", cut: true };
}
