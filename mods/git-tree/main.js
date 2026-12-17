// Git tree panel: where the focused pane's repository is (branch, ahead/behind, uncommitted
// files) above its commits, drawn as a tree with every branch and tag named on its commit.
// Read only: it runs `git status`, `git log`, `git rev-list`, `git for-each-ref` and `git show`, never anything that changes the repo.
import { View, div, svg, list } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { spaces, panes, focused, agents, exec, appHome, checking, window, theme, shared, setShared } from "herdr";
import { LOG_FORMAT, parseLog, parseStatus, mainline, layoutGraph } from "./graph.js";

const MONO = "JetBrains Mono";
const POLL_MS = 4000;
const REPOS_MS = 30000;   // how often the menu looks for repositories agents commit to
const COMMITS = 20000;   // the whole history of most repositories; exec stops at 8 MiB of output
const ROW = 42;
const LANE = 12;
const MAX_LANES = 8;   // further columns are cut off, so the text keeps its room
const DOT = 8;
// Column 0 is master's and has a color of its own; the branches share the rest.
const MAIN_COLOR = "#5b9cf0";
const LANE_COLORS = ["#4cb782", "#e0b04a", "#b48af0", "#3fb6c4", "#e57fae", "#9bb35a", "#d98a5a"];
const laneColor = (i) => (i === 0 ? MAIN_COLOR : LANE_COLORS[(i - 1) % LANE_COLORS.length]);
// Shared with the agents list (squadron): { [repository folder]: { [branch]: its lane's color } }.
const COLORS_KEY = "git-tree.colors";

// Each branch's color is the column its newest commit is drawn in. A local branch wins over
// origin's copy; one only on the server goes by its name without "origin/".
function branchColors(rows) {
  const out = {};
  for (const kind of ["remote", "local"]) {
    for (const r of rows) for (const ref of r.refs) {
      if (ref.kind !== kind) continue;
      out[kind === "remote" ? ref.name.replace(/^[^/]+\//, "") : ref.name] = laneColor(r.lane);
    }
  }
  return out;
}

// Adds what this repository's tree shows to what other repositories showed before.
function publishColors(top, rows) {
  if (!top || !rows.length) return;
  const all = shared(COLORS_KEY) ?? {};
  const next = { ...(all[top] ?? {}), ...branchColors(rows) };
  if (JSON.stringify(next) === JSON.stringify(all[top])) return;
  setShared(COLORS_KEY, { ...all, [top]: next });
}
const BLINK_MS = 1000;
// Master wherever it exists. The brackets make each an exact name: git adds "/*" to a plain one.
const MAIN_REFS = ["--branches=[m]aster", "--branches=[m]ain", "--remotes=[o]rigin/master", "--remotes=[o]rigin/main"];

// The terminal last focused: its folder, and the agent in it if there is one. A mod pane
// (this one, say) has no folder of its own, so focusing it keeps the terminal before it.
let last = null;
function where() {
  const space = spaces().find((s) => s.active);
  const f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const cwd = pane?.cwd ?? f?.cwd ?? null;
  if (cwd && (f?.terminal || pane?.terminal)) {
    const all = agents();
    const agent = all.find((a) => f.agent && a.address === f.agent) ?? all.find((a) => pane && a.pane === pane.pane) ?? null;
    last = { cwd, on: space?.machine ?? null, key: f.agent ?? f.terminal ?? f.pane, agent: agent ? (agent.pane_name || agent.title || agent.app || "Agent") : null };
  }
  return last ?? { cwd: space?.folder ?? "", on: space?.machine ?? null, key: null, agent: null };
}

// The folders open agents on this computer are in.
function agentFolders() {
  const ids = new Set(agents().map((a) => a.pane));
  return [...new Set(panes().filter((p) => ids.has(p.pane) && p.cwd && !p.terminal?.includes("/")).map((p) => p.cwd))];
}

const base = (path) => path.split("/").filter(Boolean).pop() ?? path;

function age(ms) {
  const m = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h`;
  return m < 525600 ? `${Math.floor(m / 1440)}d` : `${Math.floor(m / 525600)}y`;
}

export default class GitTree extends View {
  init(_props, cx) {
    this.all = localStorage.getItem("git-tree.all") !== "false";
    this.status = null; this.rows = []; this.error = null; this.sig = null;
    this.open = null; this.files = null; this.busy = false; this.again = false;
    // The repository picked in the menu, or null to follow the focused pane.
    this.pick = localStorage.getItem("git-tree.repo") || null;
    this.repos = []; this.menu = false; this.finding = false;
    // The branch picked in the menu, or null for the one the agent is on. Never kept: a new focus clears it.
    this.view = null; this.viewKey = undefined; this.branches = [];
    if (checking()) return;
    cx.timer.every(REPOS_MS, (cx) => { if (window()?.visible !== false) this.findRepos(cx); });
    this.findRepos(cx);
    cx.timer.every(POLL_MS, (cx) => { if (window()?.visible !== false) this.refresh(cx); });
    this.refresh(cx);
  }

  // A repository picked in the menu holds until you focus another terminal or agent.
  target() {
    const here = where();
    // A pick restored from last time holds from the first focus seen.
    if (this.pick && here.key && this.pickedAt == null) this.pickedAt = here.key;
    else if (this.pick && here.key && here.key !== this.pickedAt) this.choose(null, null);
    if (here.key !== this.viewKey) { this.viewKey = here.key; this.view = null; }
    return this.pick ? { cwd: this.pick, on: null, key: here.key, agent: null } : here;
  }

  findRepos(cx) {
    if (this.finding) return;
    this.finding = true;
    const folders = agentFolders();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", [`${appHome()}/mods/git-tree/repos.py`, ...folders], { timeout: 20000 });
        if (r.code !== 0) throw new Error(r.stderr.trim());
        const next = JSON.parse(r.stdout);
        if (JSON.stringify(next) !== JSON.stringify(this.repos)) { this.repos = next; cx.notify(); }
      } catch (e) { console.warn(`git-tree: could not list repositories: ${e?.message ?? e}`); }
      this.finding = false;
    });
  }

  viewBranch(name, cx) {
    this.view = name === this.status?.branch ? null : name; this.menu = false; this.open = null;
    this.refresh(cx);
    cx.notify();
  }

  choose(path, cx) {
    this.view = null;
    this.pick = path; this.menu = false; this.open = null; this.pickedAt = where().key;
    if (path) localStorage.setItem("git-tree.repo", path); else localStorage.removeItem("git-tree.repo");
    if (!cx) return;   // from render, which refreshes on its own
    this.refresh(cx);
    cx.notify();
  }

  // The menu under the title: follow the focused pane, or stay on one repository.
  repoMenu(t) {
    const item = (id, on, title, detail, note, pick) => h_flex().id(`repo-${id}`).flex_none().px(12).py(6).gap(8).items_center().cursor_pointer()
      .when(on, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.choose(pick, cx))
      .child(div().size(6).rounded(3).flex_none().bg(on ? t.accent : "#00000000"))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().min_w(0).truncate().text_size(12).font_semibold().text_color(t.foreground).child(title))
        .child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(detail)))
      .when(Boolean(note), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.working).child(note)));
    const names = this.repos.map((r) => base(r.path));
    // Two repositories with one name show their folder too.
    const name = (r) => names.filter((n) => n === base(r.path)).length > 1 ? r.path.split("/").slice(-2).join("/") : base(r.path);
    const heading = (text) => div().flex_none().px(12).pt(6).pb(2).text_size(10).font_semibold().text_color(t.dim).child(text);
    const mine = this.status?.branch ?? null;
    const others = this.branches.filter((b) => b !== mine);
    const branch = (id, name, detail) => h_flex().id(`branch-${id}`).flex_none().px(12).py(6).gap(8).items_center().cursor_pointer()
      .when((this.view ?? mine) === name, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.viewBranch(name, cx))
      .child(div().size(6).rounded(3).flex_none().bg((this.view ?? mine) === name ? t.accent : "#00000000"))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().min_w(0).truncate().text_size(12).font_semibold().font_family(MONO).text_color(t.foreground).child(name))
        .when(Boolean(detail), (el) => el.child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(detail))));
    const rows = 49 * (this.repos.length + 1 + (mine ? 1 : 0)) + 33 * others.length + 60;
    return v_flex().id("repo-menu").flex_none().h(Math.min(420, rows)).py(4).overflow_y_scrollbar().bg(t.popover).border_b(1).border_color(t.border)
      .child(heading("BRANCH"))
      .when(Boolean(mine), (el) => el.child(branch("mine", mine, `${this.at?.agent ?? "This folder"} is working here`)))
      .children(others.map((b) => branch(b, b, null)))
      .child(heading("REPOSITORY"))
      .child(item("auto", !this.pick, "Follow the focused pane", "Changes as you move between panes", null, null))
      .children(this.repos.map((r) => item(r.path, this.pick === r.path, name(r),
        `${r.branch} · ${r.agent ? `agent committed ${age(r.agent) === "now" ? "just now" : `${age(r.agent)} ago`}` : "agent open here"}`,
        r.dirty ? `${r.dirty} uncommitted` : null, r.path)))
      .when(this.repos.length === 0, (el) => el.child(div().px(12).py(6).text_size(11).text_color(t.dim).child("No other repositories found yet")));
  }

  async git(at, args) {
    const r = await exec("git", ["--no-optional-locks", ...args], { cwd: at.cwd, on: at.on, timeout: 15000 });
    if (r.code !== 0) throw new Error(r.stderr.trim() || `git ${args[0]} failed`);
    return r.stdout;
  }

  // Where to read from besides HEAD, so standing on an older commit still shows the newer ones.
  async tips(at, all, status) {
    const lines = async (args) => (await this.git(at, args)).split("\n").filter(Boolean);
    const out = all ? ["--branches", "--remotes", "--tags"] : [...MAIN_REFS];
    if (!all && status.upstream && status.ahead + status.behind > 0) out.push(status.upstream);
    // On no branch: the branches that go on from this commit.
    if (!all && !status.branch) out.push(...await lines(["for-each-ref", "--contains", status.head, "--format=%(refname)", "refs/heads", "refs/remotes"]));
    // Newer commits no branch has any more (after a reset, say), which git still remembers.
    const lost = await lines(["rev-list", "--reflog", "--not", "--branches", "--remotes", "--tags", "HEAD"]);
    if (lost.length) {
      const newer = new Set(await lines(["rev-list", "--ancestry-path", "--reflog", "^HEAD"]));
      out.push(...lost.filter((h) => newer.has(h)).slice(0, 200));
    }
    return out;
  }

  refresh(cx) {
    if (this.busy) { this.again = true; return; }
    this.busy = true;
    const at = this.target(), all = this.all, view = this.view;
    cx.spawn(async (cx) => {
      let status = null, log = "", error = null, top = null, branches = [];
      try {
        if (!at.cwd) throw new Error("No folder is open here.");
        const raw = await this.git(at, ["status", "--porcelain=v2", "--branch"]);
        status = parseStatus(raw);
        top = (await this.git(at, ["rev-parse", "--show-toplevel"])).trim();
        branches = (await this.git(at, ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads"])).split("\n").filter(Boolean);
        const shown = view && branches.includes(view) ? `refs/heads/${view}` : null;
        // A repository with no commits yet has nothing to log.
        if (status.head && status.head !== "(initial)") {
          log = await this.git(at, ["log", "--topo-order", "--decorate=full", `--max-count=${COMMITS}`, `--format=${LOG_FORMAT}`,
            ...(shown ? (all ? ["--branches", "--remotes", "--tags"] : [...MAIN_REFS]) : await this.tips(at, all, status)), shown ?? "HEAD", "--"]);
        }
      } catch (e) {
        error = String(e?.message ?? e);
        if (/not a git repository/i.test(error)) error = "This folder isn't a git repository.";
      }
      this.busy = false;
      const sig = JSON.stringify([at, all, view, status, log, error, top, branches]);
      if (sig !== this.sig) {
        this.sig = sig; this.branches = branches; this.status = status; this.error = error; this.at = at; this.top = top;
        const commits = parseLog(log);
        this.rows = layoutGraph(commits, mainline(commits));
        publishColors(top, this.rows);
        cx.notify();
      }
      if (this.again) { this.again = false; this.refresh(cx); }
    });
  }

  toggle(hash, cx) {
    this.open = this.open === hash ? null : hash;
    this.files = null;
    cx.notify();
    if (!this.open) return;
    cx.spawn(async (cx) => {
      let files;
      try {
        files = (await this.git(this.at, ["show", "--first-parent", "--format=", "--name-status", hash])).split("\n").filter(Boolean).map((l) => l.split("\t"));
      } catch (e) { files = [["!", String(e?.message ?? e)]]; }
      if (this.open === hash) { this.files = files; cx.notify(); }
    });
  }

  header(t) {
    const s = this.status;
    const here = this.rows.find((r) => r.hash === s.head);
    const dirty = s.changed + s.untracked + s.conflicts;
    const sync = !s.upstream ? "Not pushed: no upstream branch"
      : !s.ahead && !s.behind ? `Up to date with ${s.upstream}`
      : `${[s.ahead && `${s.ahead} to push`, s.behind && `${s.behind} to pull`].filter(Boolean).join(", ")} · ${s.upstream}`;
    const parts = [s.conflicts && `${s.conflicts} in conflict`, s.changed && `${s.changed} changed`, s.untracked && `${s.untracked} new`].filter(Boolean);
    const line = (color, text) => h_flex().gap(7).items_center().min_w(0)
      .child(div().size(6).rounded(3).flex_none().bg(color)).child(div().min_w(0).truncate().child(text));
    return v_flex().flex_none().gap(5).px(12).py(10).border_b(1).border_color(t.border).text_size(11.5).text_color(t.muted)
      .child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim)
        .child(this.at?.agent ? `${this.at.agent} is on` : this.pick ? "Picked repository is on" : "You are on"))
      .child(h_flex().gap(7).items_center().min_w(0)
        .child(svg("mods/git-tree/git.svg").size(15).flex_none().text_color(t.accent))
        .child(div().min_w(0).truncate().text_size(15).font_semibold().text_color(t.foreground).child(s.branch ?? "Detached HEAD"))
        .when(Boolean(here), (el) => el.child(div().flex_none().text_size(11).font_family(MONO).text_color(t.dim).child(s.head.slice(0, 7)))))
      .when(Boolean(this.view), (el) => el.child(h_flex().id("view-back").gap(7).items_center().min_w(0).cursor_pointer().text_color(t.accent)
        .on_click((_e, cx) => this.viewBranch(null, cx)).tooltip("Show the agent's branch again")
        .child(div().size(6).rounded(3).flex_none().bg(t.accent)).child(div().min_w(0).truncate().child(`Showing ${this.view} · back to ${s.branch ?? "HEAD"}`))))
      .child(line(s.upstream && !s.ahead && !s.behind ? t.ansi?.[2] ?? "#4cb782" : t.working, sync))
      .child(line(s.conflicts ? t.blocked : dirty ? t.working : t.ansi?.[2] ?? "#4cb782", parts.length ? `Uncommitted: ${parts.join(", ")}` : "Nothing uncommitted"));
  }

  // The strokes of one row. Every stroke is a thin box placed in the row.
  lanes(row, width, isHead, t) {
    const x = (i) => i * LANE + LANE / 2;
    const mid = ROW / 2;
    const shown = (i) => i < MAX_LANES;
    const bar = (i, top, h) => div().absolute().left(x(i) - 1).top(top).w(2).h(h).bg(laneColor(i));
    const el = div().relative().flex_none().w(width * LANE + 4).h(ROW).overflow_hidden()
      .children(row.up.filter(shown).map((i) => bar(i, 0, mid)))
      .children(row.down.filter(shown).map((i) => bar(i, mid, mid)));
    if (row.to > row.from) {
      const far = row.to === row.lane ? row.from : row.to;
      el.child(div().absolute().left(x(row.from)).top(mid - 1).w((row.to - row.from) * LANE).h(2).bg(laneColor(far)));
    }
    const size = isHead ? DOT + 4 : DOT;
    // Where you are: the only thing in the tree that blinks.
    return el.child(div().when(isHead, (d) => d.loop("opacity", { from: 0.1, to: 1, period: BLINK_MS })).absolute().left(x(row.lane) - size / 2).top(mid - size / 2).size(size).rounded(size / 2)
      .bg(isHead ? t.foreground : laneColor(row.lane)).border(2).border_color(isHead ? t.accent : laneColor(row.lane)));
  }

  chip(t, ref, i) {
    const on = ref.head;
    const color = on ? t.accent : ref.kind === "tag" ? t.working : ref.kind === "remote" ? t.dim : t.foreground;
    return div().id(`ref-${i}-${ref.name}`).flex_none().max_w(130).h(16).px(5).flex().items_center().rounded(4).border(1).border_color(color)
      .text_size(9.5).font_family(MONO).text_color(color).when(on, (el) => el.bg(t.accent + "26").font_bold())
      .tooltip(`${ref.kind === "remote" ? "On the server: " : ref.kind === "tag" ? "Tag: " : "Branch: "}${ref.name}`).child(div().min_w(0).truncate().child(ref.name));
  }

  // Built inside the lazy list, where no handlers are allowed: the list itself takes the clicks.
  row(t, r, width) {
    const isHead = r.hash === this.status.head;
    const open = this.open === r.hash;
    const main = h_flex().id(`c-${r.hash}`).h(ROW).w_full().pl(8).pr(10).gap(6).items_center().cursor_pointer()
      .when(isHead, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
      .child(this.lanes(r, width, isHead, t))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().min_w(0).truncate().text_size(12).text_color(isHead ? t.foreground : t.muted).when(isHead, (el) => el.font_semibold()).child(r.subject || "(no message)"))
        .child(h_flex().min_w(0).gap(4).items_center().overflow_hidden()
          .when(isHead, (el) => el.child(div().flex_none().px(5).h(16).flex().items_center().rounded(4).bg(t.accent).text_size(9.5).font_bold().text_color(t.background).child("HERE")))
          .children(r.refs.filter((x) => x.kind !== "head").map((x, i) => this.chip(t, x, `${r.hash}-${i}`)))
          .child(div().flex_none().text_size(10).font_family(MONO).text_color(t.dim).child(`${r.hash.slice(0, 7)} · ${age(r.time)}`))));
    if (!open) return main;
    const files = this.files;
    return v_flex().flex_none().w_full().child(main)
      .child(v_flex().mx(10).mb(6).mt(2).p(8).gap(4).rounded(6).border(1).border_color(t.border).bg(t.popover).text_size(11).text_color(t.muted)
        .child(div().text_size(12).text_color(t.foreground).child(r.subject))
        .child(div().text_color(t.dim).child(`${r.author} · ${new Date(r.time).toLocaleString()}`))
        .when(!files, (el) => el.child("Reading files…"))
        .when(Boolean(files) && files.length === 0, (el) => el.child("No files changed"))
        .children((files ?? []).slice(0, 40).map(([kind, ...path]) => h_flex().gap(7).min_w(0).font_family(MONO).text_size(10.5)
          .child(div().w(10).flex_none().text_color(kind === "D" || kind === "!" ? t.blocked : t.working).child(kind[0]))
          .child(div().min_w(0).truncate().child(path.join(" → ")))))
        .when((files?.length ?? 0) > 40, (el) => el.child(`and ${files.length - 40} more files`)));
  }

  render(cx) {
    const t = theme();
    // Another pane or space may be another repository: read it now, not at the next poll.
    const at = this.target(), key = `${at.on ?? ""}:${at.cwd}:${at.agent ?? ""}:${this.view ?? ""}`;
    if (this.key !== undefined && this.key !== key && !checking()) { this.open = null; this.refresh(cx); }
    this.key = key;
    const filter = (label, all) => div().id(`f-${label}`).px(7).h(22).rounded(5).border(1).flex().items_center().text_size(11).cursor_pointer()
      .border_color(this.all === all ? t.accent : t.border).text_color(this.all === all ? t.foreground : t.muted).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.all = all; localStorage.setItem("git-tree.all", String(all)); this.refresh(cx); cx.notify(); }).child(label);
    const width = Math.min(MAX_LANES, this.rows.reduce((w, r) => Math.max(w, r.width), 1));
    return v_flex().size_full().min_h(0).bg(t.background).rounded(10).border(1).border_color(t.border).overflow_hidden()
      .child(h_flex().flex_none().h(40).px(12).gap(6).items_center().border_b(1).border_color(t.border)
        .child(h_flex().flex_1().min_w(0)
          .child(h_flex().id("repo-picker").min_w(0).h(26).px(7).gap(5).items_center().rounded(6).border(1).border_color(this.menu ? t.accent : t.border)
            .cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(this.pick ?? `${at.cwd} (follows the focused pane)`)
            .on_click((_e, cx) => { this.menu = !this.menu; if (this.menu) this.findRepos(cx); cx.notify(); })
            .child(svg("mods/git-tree/git.svg").size(12).flex_none().text_color(this.view ? t.working : t.accent))
            .child(div().min_w(0).truncate().text_size(13).font_semibold().font_family(MONO).text_color(t.foreground)
              .child(this.view ?? this.status?.branch ?? (this.status ? "detached" : "Git tree")))
            .child(div().flex_none().text_size(10.5).text_color(t.dim).child(base(this.top ?? at.cwd)))
            .child(svg("mods/workspace-chrome/chevron-down.svg").size(12).flex_none().text_color(t.dim))))
        .child(filter("All branches", true)).child(filter("This branch", false)))
      .when(this.menu, (el) => el.child(this.repoMenu(t)))
      .when(Boolean(this.error), (el) => el.child(div().p(14).text_size(12).text_color(t.muted).child(this.error)))
      .when(!this.error && !this.status, (el) => el.child(div().p(14).text_size(12).text_color(t.dim).child("Reading…")))
      .when(!this.error && Boolean(this.status), (el) => el.child(this.header(t))
        // Only the rows on screen are built, so the whole history can be listed.
        .child(v_flex().relative().flex_1().min_h(0)
          .when(this.rows.length === 0, (el) => el.child(div().p(14).text_size(12).text_color(t.dim).child("No commits yet")))
          .when(this.rows.length > 0, (el) => el
            .child(list("git-rows", this.rows.length, (i) => this.rows[i].hash, (i) => this.row(t, this.rows[i], width))
              .absolute().inset_0().on_item_click((hash, cx) => this.toggle(hash, cx)))
            .child(Scrollbar.vertical("git-rows").absolute().inset_0())))
        .when(this.rows.length >= COMMITS, (el) => el.child(div().flex_none().p(10).text_size(11).text_color(t.dim).child(`Showing the newest ${COMMITS} commits`))));
  }
}
