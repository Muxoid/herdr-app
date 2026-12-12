// Git tree panel: where the focused pane's repository is (branch, ahead/behind, uncommitted
// files) above its commits, drawn as a tree with every branch and tag named on its commit.
// Read only: it runs `git status`, `git log` and `git show`, never anything that changes the repo.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, panes, focused, exec, checking, window, theme } from "herdr";
import { LOG_FORMAT, parseLog, parseStatus, mainline, layoutGraph } from "./graph.js";

const MONO = "JetBrains Mono";
const POLL_MS = 4000;
const COMMITS = 150;
const ROW = 42;
const LANE = 12;
const MAX_LANES = 8;   // further columns are cut off, so the text keeps its room
const DOT = 8;
// Column 0 is master's and has a color of its own; the branches share the rest.
const MAIN_COLOR = "#5b9cf0";
const LANE_COLORS = ["#4cb782", "#e0b04a", "#b48af0", "#3fb6c4", "#e57fae", "#9bb35a", "#d98a5a"];
const laneColor = (i) => (i === 0 ? MAIN_COLOR : LANE_COLORS[(i - 1) % LANE_COLORS.length]);
const BLINK_MS = 1000;
// Master wherever it exists. The brackets make each an exact name: git adds "/*" to a plain one.
const MAIN_REFS = ["--branches=[m]aster", "--branches=[m]ain", "--remotes=[o]rigin/master", "--remotes=[o]rigin/main"];

function where() {
  const space = spaces().find((s) => s.active);
  const f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  return { cwd: pane?.cwd ?? f?.cwd ?? space?.folder ?? "", on: space?.machine ?? null };
}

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
    if (checking()) return;
    cx.timer.every(POLL_MS, (cx) => { if (window()?.visible !== false) this.refresh(cx); });
    this.refresh(cx);
  }

  async git(at, args) {
    const r = await exec("git", ["--no-optional-locks", ...args], { cwd: at.cwd, on: at.on, timeout: 15000 });
    if (r.code !== 0) throw new Error(r.stderr.trim() || `git ${args[0]} failed`);
    return r.stdout;
  }

  refresh(cx) {
    if (this.busy) { this.again = true; return; }
    this.busy = true;
    const at = where(), all = this.all;
    cx.spawn(async (cx) => {
      let status = null, log = "", error = null;
      try {
        if (!at.cwd) throw new Error("No folder is open here.");
        const raw = await this.git(at, ["status", "--porcelain=v2", "--branch"]);
        status = parseStatus(raw);
        // A repository with no commits yet has nothing to log.
        if (status.head && status.head !== "(initial)") {
          log = await this.git(at, ["log", "--topo-order", "--decorate=full", `--max-count=${COMMITS}`, `--format=${LOG_FORMAT}`,
            ...(all ? ["--branches", "--remotes", "--tags"] : MAIN_REFS), "HEAD"]);
        }
      } catch (e) {
        error = String(e?.message ?? e);
        if (/not a git repository/i.test(error)) error = "This folder isn't a git repository.";
      }
      this.busy = false;
      const sig = JSON.stringify([at, all, status, log, error]);
      if (sig !== this.sig) {
        this.sig = sig; this.status = status; this.error = error; this.at = at;
        const commits = parseLog(log);
        this.rows = layoutGraph(commits, mainline(commits));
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
      .child(div().text_size(10.5).text_color(t.dim).child("You are on"))
      .child(h_flex().gap(7).items_center().min_w(0)
        .child(svg("mods/git-tree/git.svg").size(15).flex_none().text_color(t.accent))
        .child(div().min_w(0).truncate().text_size(15).font_semibold().text_color(t.foreground).child(s.branch ?? "Detached HEAD"))
        .when(Boolean(here), (el) => el.child(div().flex_none().text_size(11).font_family(MONO).text_color(t.dim).child(s.head.slice(0, 7)))))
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

  row(t, r, width) {
    const isHead = r.hash === this.status.head;
    const open = this.open === r.hash;
    const main = h_flex().id(`c-${r.hash}`).h(ROW).w_full().pl(8).pr(10).gap(6).items_center().cursor_pointer()
      .when(isHead, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.toggle(r.hash, cx))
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
    const at = where(), key = `${at.on ?? ""}:${at.cwd}`;
    if (this.key !== undefined && this.key !== key && !checking()) { this.open = null; this.refresh(cx); }
    this.key = key;
    const filter = (label, all) => div().id(`f-${label}`).px(7).h(22).rounded(5).border(1).flex().items_center().text_size(11).cursor_pointer()
      .border_color(this.all === all ? t.accent : t.border).text_color(this.all === all ? t.foreground : t.muted).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.all = all; localStorage.setItem("git-tree.all", String(all)); this.refresh(cx); cx.notify(); }).child(label);
    const width = Math.min(MAX_LANES, Math.max(1, ...this.rows.map((r) => r.width)));
    return v_flex().size_full().min_h(0).bg(t.background).rounded(10).border(1).border_color(t.border).overflow_hidden()
      .child(h_flex().flex_none().h(40).px(12).gap(6).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().text_size(13).font_semibold().text_color(t.foreground).child("Git tree"))
        .child(filter("All branches", true)).child(filter("This branch", false)))
      .when(Boolean(this.error), (el) => el.child(div().p(14).text_size(12).text_color(t.muted).child(this.error)))
      .when(!this.error && !this.status, (el) => el.child(div().p(14).text_size(12).text_color(t.dim).child("Reading…")))
      .when(!this.error && Boolean(this.status), (el) => el.child(this.header(t))
        .child(v_flex().id("git-rows").flex_1().min_h(0).overflow_y_scrollbar().children(this.rows.map((r) => this.row(t, r, width)))
          .when(this.rows.length === 0, (el) => el.child(div().p(14).text_size(12).text_color(t.dim).child("No commits yet")))
          .when(this.rows.length >= COMMITS, (el) => el.child(div().p(10).text_size(11).text_color(t.dim).child(`Showing the newest ${COMMITS} commits`)))));
  }
}
