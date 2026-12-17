// Agents in grouped or priority views; parents take their most urgent sub-agent's place.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, agents, settings, terminals, panes, focused, spaces, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, window, layout, hc, checking } from "herdr";
import { parseContext, parseModel } from "./agent-stats.js";
import { pickHero, drawEdition } from "./casting.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

// Drops what an agent puts before its title: a status glyph or spinner and the separator
// after it ("✦  Working", "⠋ - Thinking"), and Codex's blinking "[ ! ] " / "[ . ] " mark.
// Stops at an opening bracket or quote, so a title that starts with one ("[web] login") keeps it.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== (l?.terminal ?? l?.address) && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
const kidStatus = (k, listed) => {
  const s = listed.get(k.address) ?? k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
  { id: "repo", label: "Grouped by git repository", icon: "git-branch" },
];
// Agents with no repository found (yet) go last, under this.
const NO_REPO = "No git repository";
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

// Branch colors come from the Git tree panel, which shares the color it draws each branch in.
// A repository it hasn't shown yet gets its palette: blue for master and main, and a color
// picked by name for any other branch.
const MAIN_COLOR = "#5b9cf0";
const LANE_COLORS = ["#4cb782", "#e0b04a", "#b48af0", "#3fb6c4", "#e57fae", "#9bb35a", "#d98a5a"];
function hashName(s) {
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return h;
}
function branchColor(known, cwd, branch) {
  if (!branch) return null;
  // The repository the folder is in, the deepest if several hold it; else any that has the branch.
  const tops = Object.keys(known).filter((top) => cwd && (cwd === top || cwd.startsWith(top + "/"))).sort((a, b) => b.length - a.length);
  for (const top of [...tops, ...Object.keys(known)]) if (known[top]?.[branch]) return known[top][branch];
  return branch === "master" || branch === "main" ? MAIN_COLOR : LANE_COLORS[hashName(branch) % LANE_COLORS.length];
}

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

const CAST = ["luke", "leia", "han", "chewie", "r2", "obiwan", "yoda"];
const NAMES = { luke: "Luke", leia: "Leia", han: "Han", chewie: "Chewbacca", r2: "R2-D2", obiwan: "Obi-Wan", yoda: "Yoda", vader: "Vader" };
const heroName = (h) => NAMES[h] ?? titleCase(h ?? "");
// Joins the casting only for agents started while the system is dark.
const DARK_LORD = "vader";
const STILL_STATES = new Set(["idle", "blocked", "done"]);
const CAST_KEY = "squadron.cast";
// Terminal address to the edition it drew, { name, sprite }; the toast mod reads it too.
const RARE_KEY = "squadron.rare";
const EDITION_NAMES = { rare: {} };
const SPRITE_SIZE = 36;
const RAIL_SPRITE_SIZE = 28;
const MOOD = { working: "Making the jump", idle: "Standing by", done: "Mission complete", blocked: "Needs orders" };
const MINUTE = 60000;
// Longest first: the first stage the agent has worked past names its mood.
const ROAD_STAGES = [
  { after: 60 * MINUTE, mood: "Trench run" },
  { after: 30 * MINUTE, mood: "Kessel Run" },
  { after: 10 * MINUTE, mood: "Outer Rim" },
];
const moodOf = (status, workingFor) =>
  status === "working" ? (ROAD_STAGES.find((s) => workingFor >= s.after)?.mood ?? MOOD.working) : (MOOD[status] ?? "");
const titleCase = (s) => s[0].toUpperCase() + s.slice(1);
const STATS_PERIOD = 15000;
const REPO_PERIOD = 10000;   // how often each agent's git repository is looked up
const CTX_WARN = 50;
const CTX_DANGER = 80;
const CTX_BAR_HEIGHT = 3;
const CARD_LINE_HEIGHT = 17;
const CARD_PADDING_Y = 14;
const STEP_PERIOD = 800;
// Loops only ease; swinging far past 0..1 makes the opacity cross over in about one frame, a crisp swap.
const SWAP_LOW = -6;
const SWAP_HIGH = 7;
// Resting is slower than battle: a pipe puff, a lembas bite, the Eye smouldering.
const IDLE_PERIOD = 1800;

// Working: a 4-frame attack (lightsaber swing, blaster shot, Force push) stepped by the
// mod's tick. Every other state is one still picture: nothing blinks.
export const WORK_FRAMES = 4;
export const FRAME_MS = 180;
function heroSprite(hero, status, size = SPRITE_SIZE, tick = 0) {
  const pose = status === "working" ? `work-${tick % WORK_FRAMES}` : STILL_STATES.has(status) ? status : "idle";
  return image(`mods/squadron/sprites/${hero}-${pose}.png`).w(size).h(size).flex_none();
}

// Each agent keeps the character it got first; a new one takes a random character nobody listed has.
// Characters retired from the cast are recast. Only a fresh casting may draw a rare or sax edition.
function castFor(list, all) {
  const stored = shared(CAST_KEY) ?? {};
  const cast = { ...stored };
  const rare = { ...(shared(RARE_KEY) ?? {}) };
  let changed = false;
  let rareChanged = false;
  // terminals() is empty right after a start: pruning then would recast everyone.
  if (all.length) {
    const alive = new Set(all.filter((t) => t.state === "live").map((t) => t.address));
    for (const address of Object.keys(cast)) if (!alive.has(address)) { delete cast[address]; changed = true; }
    for (const address of Object.keys(rare)) if (!alive.has(address)) { delete rare[address]; rareChanged = true; }
  }
  for (const a of list) {
    const current = cast[a.address];
    if (current === DARK_LORD || CAST.includes(current)) continue;
    const heroes = list.map((b) => cast[b.address]).filter(Boolean);
    const pool = settings().dark ? [DARK_LORD, ...CAST] : CAST;
    const hero = pickHero(pool, heroes);
    cast[a.address] = hero;
    changed = true;
    const edition = drawEdition(hero);
    if (edition) { rare[a.address] = { name: EDITION_NAMES[edition][hero], sprite: `${hero}-${edition}` }; rareChanged = true; }
    else if (rare[a.address]) { delete rare[a.address]; rareChanged = true; }
  }
  if (changed) setShared(CAST_KEY, cast);
  if (rareChanged) setShared(RARE_KEY, rare);
  return { cast, rare };
}

export default class Agents extends View {
  init(_props, cx) {
    if (props()?.sortMenu) return;
    this.folded = new Set();
    // Each agent's last state and when it changed (ms), kept across restarts.
    try { this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}"); } catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    try { this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]"); } catch { this.pendingPins = []; }
    if (!Array.isArray(this.pendingPins)) this.pendingPins = [];
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    cx.timer.every(30000, (cx) => cx.notify());
    // Steps the working animation, and redraws only while some agent is working.
    this.tick = 0; this.anyWorking = false;
    cx.timer.every(FRAME_MS, (cx) => { if (this.anyWorking) { this.tick++; cx.notify(); } });
    // Each agent's model and context use, read off its screen: { model, ctx }.
    this.stats = {};
    if (checking()) return;
    cx.timer.every(STATS_PERIOD, (cx) => this.readStats(cx));
    this.readStats(cx);
    // The git repository each agent's folder belongs to: { cwd: name }. Worktrees count as
    // their main repository, so empire-japan is under empire.
    this.repoOf = {};
    cx.timer.every(REPO_PERIOD, (cx) => this.readRepos(cx));
    this.readRepos(cx);
  }

  readRepos(cx) {
    const ids = new Set(agents().filter((a) => !a.address.includes("/")).map((a) => a.pane));
    const folders = [...new Set(panes().filter((p) => ids.has(p.pane) && p.cwd).map((p) => p.cwd))];
    cx.spawn(async (cx) => {
      const next = {};
      await Promise.all(folders.map(async (cwd) => {
        try {
          const r = await exec("git", ["--no-optional-locks", "rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, timeout: 5000 });
          if (r.code !== 0) return;
          const common = r.stdout.trim().replace(/\/+$/, "");
          const parts = common.split("/").filter(Boolean);
          // ~/AI/empire/.git → empire; a bare repository is named by its own folder.
          next[cwd] = (parts.at(-1) === ".git" ? parts.at(-2) : parts.at(-1)?.replace(/\.git$/, "")) ?? cwd;
        } catch (e) { console.warn(`squadron: could not read the repository of ${cwd}: ${e?.message ?? e}`); }
      }));
      if (JSON.stringify(next) === JSON.stringify(this.repoOf)) return;
      this.repoOf = next;
      cx.notify();
    });
  }

  readStats(cx) {
    cx.spawn(async (cx) => {
      const list = agents();
      const reads = await Promise.allSettled(list.map((a) => hc(["read", a.address])));
      const next = {};
      reads.forEach((r, i) => {
        const address = list[i].address;
        const before = this.stats[address];
        if (r.status === "rejected" || r.value.code !== 0) {
          console.warn(`squadron: hc read ${address} failed: ${r.reason ?? r.value.stderr.trim()}`);
          if (before) next[address] = before;
          return;
        }
        // The start banner scrolls away: keep the model once seen.
        next[address] = { model: parseModel(r.value.stdout) ?? before?.model ?? null, ctx: parseContext(r.value.stdout) };
      });
      if (JSON.stringify(next) === JSON.stringify(this.stats)) return;
      this.stats = next;
      cx.notify();
    });
  }

  ctxBar(t, ctx) {
    const color = ctx >= CTX_DANGER ? t.blocked : ctx >= CTX_WARN ? t.done : t.accent;
    return h_flex().min_w(0).gap(6).items_center()
      .child(div().flex_1().h(CTX_BAR_HEIGHT).rounded(2).bg(t.border)
        .child(div().h_full().w(`${ctx}%`).rounded(2).bg(color)))
      .child(div().flex_none().text_size(10).text_color(t.dim).child(`ctx ${ctx}%`));
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  rank(a) {
    return RANK[a.status] ?? 0;
  }

  sortMenu(t) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort agents"))
      .children(SORTS.map((s) => h_flex()
        .id(`sort-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))));
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  tree(all, addr, lead = []) {
    const kids = all.filter((k) => k.parent === addr && k.state === "live");
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"]),
      ];
    });
  }

  subRow(t, s, shown, compact) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    return h_flex()
      .id(`sub-${k.address}`)
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => (this.listed.has(k.address) ? run("pane.focus", { terminal: k.address }) : this.peek(k.address)))
      .children(s.lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().truncate().text_color(on ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(this.status(t, { status: st }, compact));
  }

  // compact: a ! for blocked where a header already says "Needs you".
  status(t, a, compact = false) {
    const color = t[a.status] ?? t.dim;
    if (a.status === "working") return div().size(7).mx(3).flex_none().rounded(4).bg(t.working);
    if (a.status === "blocked" && compact) return div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (a.status === "blocked") return div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
    // Idle: a ring; done: a dot.
    if (a.status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? color : t.dim + "00");
  }

  render(cx) {
    const t = theme();
    if (props()?.sortMenu) return this.sortMenu(t);
    const collapsed = narrow();
    const sort = sortOf();
    let list = agents();
    this.anyWorking = list.some((a) => a.status === "working");
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    const all = terminals();
    this.migratePins(all);
    const shown = focused()?.agent;
    const now = Date.now();
    this.track(list, now);
    const { cast, rare } = castFor(list, all);
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    const nested = new Set(collapsed ? [] : list.flatMap((a) => this.tree(all, a.address).map((s) => s.t.address)));
    list = list.filter((a) => a.pinned || !nested.has(a.address));
    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const byPriority = sort.id === "priority";
    const byRepo = sort.id === "repo";
    const cwdOf = new Map(panes().map((p) => [p.pane, p.cwd]));
    const repoName = (a) => this.repoOf?.[cwdOf.get(a.pane)] ?? NO_REPO;
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...this.tree(all, a.address).map((s) => RANK[kidStatus(s.t, this.listed)] ?? 0))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    // By repository: repositories by name (none last), the most urgent agent first in each.
    if (byRepo) list = [...list].sort((x, y) => (repoName(x) === NO_REPO) - (repoName(y) === NO_REPO) || repoName(x).localeCompare(repoName(y))
      || rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    const pinned = list.filter((a) => a.pinned);
    const rest = list.filter((a) => !a.pinned);
    list = [...pinned, ...rest];
    setAgentOrder(list.map((a) => a.address));

    const withKids = (a, i) => {
      const subs = collapsed ? [] : this.tree(all, a.address);
      const r = row(a, i, subs);
      if (this.folded.has(a.address)) return [r];
      return [r, ...subs.map((s) => this.subRow(t, s, shown, byPriority))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
    const fold = (a, subs) => {
      const sts = subs.map((s) => kidStatus(s.t, this.listed));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !this.folded.has(a.address);
      return div()
        .id(`fold-${a.address}`)
        .h(18)
        .px(3)
        .gap(3)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          open ? this.folded.add(a.address) : this.folded.delete(a.address);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    // A row shows its space above a detail: the detail is a tab someone named or the
    // agent's own title, never an automatic tab number unless two rows would
    // otherwise read the same.
    // Read the pane snapshot once: every host read copies the whole list into JS.
    const paneList = panes();
    const leads = leadPanes(paneList);
    // The branch checked out in each agent's live folder (the one its pane header names), in the Git tree's color.
    const known = shared("git-tree.colors") ?? {};
    const branches = new Map(paneList.filter((p) => p.branch).map((p) => [p.pane, { name: p.branch, color: branchColor(known, p.cwd, p.branch) }]));
    const branchOf = (a) => branches.get(a.pane) ?? null;
    const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
    const labels = new Map(list.map(a => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      return [a.address, tab ? title(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : (a.title || a.program?.name || "")];
    }));
    const label = (a) => labels.get(a.address);
    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(label(a)) ? null : label(a)]));
    const seen = {};
    for (const a of list) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }

    const row = (a, i, subs = []) => {
      const pic = icon(a.program, 16, t.foreground);
      const more = detail.get(a.address);
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      const hero = cast[a.address];
      const edition = rare[a.address];
      if (collapsed) {
        return h_flex()
          .id(`ag-${a.address}`)
          .h(RAIL_SPRITE_SIZE + 6)
          .px(8)
          .flex_none()
          .items_center()
          .gap(4)
          .when(Boolean(branchOf(a)), (el) => el.border_l(3).border_color(branchOf(a).color))
          .when(a.focused, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .when(Boolean(hero), (el) => el.tooltip(edition?.name ?? heroName(hero)))
          .on_click(() => run("pane.focus", { pane: a.pane }))
          .child(h_flex().flex_1().min_w(0).justify_end().child(hero ? heroSprite(edition?.sprite ?? hero, a.status, RAIL_SPRITE_SIZE, this.tick) : pic))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, a, true)));
      }
      const when = this.since(a);
      const idle = a.status === "idle" && !a.focused;
      const isPinned = a.pinned;
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(isPinned ? "Unpin" : "Pin to the top")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !isPinned });
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13));
      // Under a space header the space goes without saying; an automatic tab number says nothing.
      // Without a space header above (priority, pinned) the row names its space.
      const full = byPriority || byRepo || isPinned;
      const name = full ? a.space_name || label(a) : more ?? (/^\d+$/.test(label(a)) ? a.program?.name || label(a) : label(a));
      const sprite = hero ? heroSprite(edition?.sprite ?? hero, a.status, SPRITE_SIZE, this.tick) : pic;
      const stat = this.stats[a.address];
      const hasCtx = stat?.ctx != null;
      const place = full ? name : null;
      const session = full ? more : name;
      const branch = branchOf(a);
      const lineCount = [hero, stat?.model || branch, place, session, hasCtx].filter(Boolean).length;
      const cardHeight = CARD_PADDING_Y + Math.max(lineCount * CARD_LINE_HEIGHT, SPRITE_SIZE);
      return h_flex()
        .id(`ag-${a.address}`)
        .px(8)
        .when(Boolean(branch), (el) => el.pl(5))
        .h(cardHeight)
        .my(2)
        .flex_none()
        .rounded(8)
        .border(1)
        .border_color(a.focused ? t.input : t.border)
        .items_center()
        .gap(10)
        .when(a.focused, (el) => el.bg(t.selected))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .on_click(() => run("pane.focus", { pane: a.pane }))
        .when(Boolean(branch), (el) => el.child(div().w(3).h(cardHeight - 16).mr(-3).flex_none().rounded(2).bg(branch.color)))
        .when(Boolean(sprite), el => el.child(div().id(`agent-fold-${a.address}`)
          .when(subs.length > 0, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            this.folded.has(a.address) ? this.folded.delete(a.address) : this.folded.add(a.address);
            cx.notify();
          })).child(sprite)))
        .child(v_flex().flex_1().min_w(0).gap(1)
          .when(Boolean(hero), el => el.child(h_flex().min_w(0).gap(6).items_center()
            .child(div().min_w(0).truncate().font_semibold().text_color(t.foreground).child(edition?.name ?? heroName(hero)))
            .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(moodOf(a.status, when ? now - when : 0)))))
          .child(v_flex().min_w(0).gap(1).text_size(hero ? 11.5 : 13)
            .when(Boolean(stat?.model || branch), el => el.child(h_flex().min_w(0).gap(6).items_center()
              .when(Boolean(stat?.model), el => el.child(div().flex_none().text_color(idle || hero ? t.muted : t.foreground).child(stat.model)))
              .when(Boolean(branch), el => el.child(h_flex().min_w(0).gap(3).items_center().text_color(branch.color)
                .child(svg("mods/workspace-chrome/git-branch.svg").size(10).flex_none())
                .child(div().min_w(0).truncate().child(branch.name))))))
            .when(Boolean(place), el => el.child(div().min_w(0).truncate().font_semibold().text_color(t.foreground).child(place)))
            .when(Boolean(session), el => el.child(div().min_w(0).truncate().text_color(t.dim).child(session))))
          .when(hasCtx, el => el.child(this.ctxBar(t, stat.ctx))))
        .when(Boolean(machine), el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
        .when(subs.length > 0, el => el.child(fold(a, subs)))
        .when(this.hovered === a.address, el => el.child(pin))
        .when(this.hovered !== a.address && Boolean(when), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when))))
        .child(this.status(t, a, byPriority && !isPinned));
    };

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const id = byPriority ? `sec-${r}` : byRepo ? `repo-${repoName(a)}` : `sp-${a.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
      else groups.push({ id, label: byPriority ? SECTION[r] : byRepo ? repoName(a) : a.space_name || "", status: byPriority ? SECTION_STATUS[r] : null, repo: byRepo, members: [a] });
    }

    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    const header = (g) => {
      const open = !this.folded.has(g.id);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      return h_flex()
        .id(g.id)
        .px(8)
        .pt(8)
        .h(30)
        .flex_none()
        .gap(6)
        .items_center()
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .when(Boolean(g.repo) && g.label !== NO_REPO, (el) => el.child(svg("mods/workspace-chrome/git-branch.svg").size(11).flex_none().text_color(t.dim)))
        .child(div().truncate().text_color(t[g.status] ?? t.dim).child(g.label))
        .when(Boolean(g.repo) && open, (el) => {
          const names = [...new Set(g.members.map((a) => branchOf(a)?.name).filter(Boolean))];
          return el.when(names.length > 0, (el) => el.child(div().min_w(0).truncate().text_color(t.dim).child(`${names.length} ${names.length === 1 ? "branch" : "branches"}`)));
        })
        .when(byPriority || !open, (el) => el.child(div().text_color(t.dim).child(String(g.members.length))))
        .child(div().flex_1())
        .when(!open, (el) => el
          .when(!byPriority && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    const rows = collapsed
      ? list.flatMap(withKids)
      : groups.flatMap((g) => [header(g), ...(this.folded.has(g.id) ? [] : g.members.flatMap(withKids))]);

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .px(16)
            .h(41)
            .pt(14)
            .pb(5)
            .flex_none()
            .items_center()
            .justify_between()
            .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Agents"))
            .child(
              div()
                .id("ag-sort")
                .text_size(11)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(() => openOverlay({ mod: "squadron", kind: "popup", width: 230, height: 175, props: { sortMenu: true } }))
                .tooltip(`Sort agents: ${sort.label}`)
                .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(14)),
            ),
        ),
      )
      .when(list.length === 0 && !collapsed, (el) =>
        el.child(div().px(12).text_size(12).text_color(t.dim).child("No agent status yet. Agents show up here when they report their status. Older versions and agents inside tmux may not.")),
      )
      .child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).overflow_y_scrollbar().mode("always").children(rows))
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(28)
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(13)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(toggleSidebar)
                .child("»"),
            ),
        ),
      );
  }
}
