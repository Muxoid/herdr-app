// Swarm tab: the newest Antigravity /swarm board, live. swarm_read.py reads the swarm's files (read-only):
// the goal, one lane per plan thread with its members (phase, model, task, unread), and the board's posts,
// newest first, fresh ones flagged sand. Click a member to see only its posts; click its model chip to pick
// another model: the panel asks the coordinator's terminal to run swarm(action="model"), which swaps the model
// in place (the worker keeps its history), and the chip shows the swap as pending until members.json has it.
// Animation is native (.transition, .loop). Timers only poll data and flag fresh posts.
// The previous flowchart version is backed up in data/agent-flow/flow-backup/.
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, settings, exec, hc, home, appHome, shared, notify } from "herdr";
import { memberState, lanesOf, mentionsOf, timeOf, ago, postsFor, clip } from "./swarm.js";
import { heroesForMembers, heroSprite, heroName, FRAME_MS } from "./starwars.js";

const MONO = "JetBrains Mono";
const FIRE = "#b09270", INK = "#0a1312";
const POLL_MS = 2000;      // re-read the swarm files
const READ_MS = 15000;     // the reader gives up after this
const HOT_MS = 8000;       // a fresh post stays flagged sand this long, then fades
const FADE_MS = 1500;
const MOUNT_MS = 150;      // the flag is painted before its fade starts (else no transition)
const POSTS_MAX = 60;      // newest posts read from the board
const CLIP = 220;          // characters of a closed post
const WIDE_W = 560;        // at or past this width, thread lanes sit two per row
const PENDING_MS = 10 * 60 * 1000; // a swap request not applied by then shows as not applied

const reader = () => appHome() + "/mods/agent-flow/swarm_read.py";
const shortModel = (id) => String(id ?? "?").replace(/^gemini-/, "").replace(/^claude-/, "").replace(/-(\d+)-(\d+)/, " $1.$2");

export default class AgentFlow extends View {
  init(_props, cx) {
    this.size = { width: 368, height: 600 };
    this.data = null; this.error = null; this.busy = false;
    this.seen = null;          // post keys already shown; null until the first read so history isn't flagged
    this.fresh = new Map();    // seq -> { stage }
    this.open = new Set();     // seqs of expanded posts
    this.focus = null;         // member name the board is filtered to
    this.picking = null;       // member name whose model picker is open
    this.models = [];          // [{ id, label }] from `agy models`
    this.modelsState = "idle"; // idle | loading | ok | error
    this.pending = {};         // member -> { model, at }: swap requested, not applied yet
    this.read(cx);
    cx.timer.every(POLL_MS, (cx) => this.read(cx));
    // Steps working members' attack frames; redraws only while one is working.
    this.tick = 0; this.anyActive = false;
    cx.timer.every(FRAME_MS, (cx) => { if (this.anyActive) { this.tick++; cx.notify(); } });
  }

  read(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      const within = (p, ms) => Promise.race([p, cx.sleep(ms).then(() => { throw new Error("timeout"); })]);
      try {
        const r = await within(exec("python3", [reader(), home(), String(POSTS_MAX)], { timeout: READ_MS }), READ_MS + 2000);
        if (r.code !== 0) throw new Error((r.stderr || "reader failed").split("\n").slice(-2).join(" "));
        const d = JSON.parse(r.stdout);
        if (!d.ok) throw new Error(d.error ?? "reader failed");
        this.data = d; this.error = null;
        if (d.swarm) this.track(d.swarm, cx);
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.busy = false;
      cx.notify();
    });
  }

  // New posts get a sand flag; swaps that landed stop being pending.
  track(swarm, cx) {
    const posts = swarm.posts ?? [];
    const key = (p) => `${swarm.id}:${p.seq}`;
    if (!this.seen || this.seenId !== swarm.id) { this.seen = new Set(posts.map(key)); this.seenId = swarm.id; }
    for (const p of posts) {
      if (this.seen.has(key(p))) continue;
      this.seen.add(key(p));
      const f = { stage: 0 };
      this.fresh.set(p.seq, f);
      cx.spawn(async (cx) => {
        await cx.sleep(MOUNT_MS); f.stage = 1; cx.notify();
        await cx.sleep(HOT_MS + FADE_MS + 100); this.fresh.delete(p.seq); cx.notify();
      });
    }
    for (const [name, p] of Object.entries(this.pending)) {
      const m = swarm.members?.[name];
      if (m && (m.applied_model ?? m.model) === p.model) {
        delete this.pending[name];
        notify({ title: `@${name} now on ${shortModel(p.model)}`, level: "success", timeout: 4000 });
      }
    }
  }

  loadModels(cx) {
    if (this.modelsState === "loading") return;
    this.modelsState = "loading"; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("agy", ["models"], { timeout: 45000 });
        const list = r.stdout.split("\n").map((l) => l.split("\t")).filter((p) => p.length >= 2 && /^[a-z][\w.-]+$/.test(p[0].trim()))
          .map(([id, label]) => ({ id: id.trim(), label: label.trim() }));
        if (!list.length) throw new Error((r.stderr || "agy models listed nothing").trim().split("\n").pop());
        this.models = list; this.modelsState = "ok";
      } catch (e) {
        this.modelsState = "error"; this.modelsError = String(e?.message ?? e);
      }
      cx.notify();
    });
  }

  // The coordinator's terminal: the live Antigravity terminal whose session is this swarm (when Metrics
  // knows sessions), else the only live Antigravity terminal.
  async coordinatorTerminal(swarm) {
    const r = await hc(["ls", "--json"]);
    const live = (JSON.parse(r.stdout).terminals ?? []).filter((t) => t.state === "live" && t.agent === "antigravity");
    const by = shared("metrics.detail")?.by ?? {};
    const own = live.find((t) => by[t.address]?.session === swarm.id);
    if (own) return own.address;
    if (live.length === 1) return live[0].address;
    throw new Error(live.length ? `${live.length} Antigravity terminals, can't tell which runs this swarm` : "no live Antigravity terminal");
  }

  swap(name, model, cx) {
    const swarm = this.data?.swarm;
    if (!swarm) return;
    this.picking = null;
    this.pending[name] = { model, at: Date.now() };
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const t = await this.coordinatorTerminal(swarm);
        const text = `[Herdr Swarm panel] Switch swarm worker @${name} to model ${model}: call swarm(action="model", name="${name}", model="${model}"). Only change its model; keep its task and history.`;
        const r = await hc(["send", t, text]);
        if (r.code !== 0) throw new Error((r.stderr || "hc send failed").trim());
        notify({ title: `Asked the coordinator (${t}) to move @${name} to ${shortModel(model)}`, level: "info", timeout: 4000 });
      } catch (e) {
        delete this.pending[name];
        notify({ title: `Model swap for @${name} not sent`, body: String(e?.message ?? e), level: "error" });
      }
      cx.notify();
    });
  }

  render() {
    const t = theme();
    const zoom = settings()?.zoom || 1;
    const W = Math.floor(this.size.width / zoom);
    const wide = W >= WIDE_W;
    const now = Date.now();
    const root = v_flex().id("flow-root").size_full().bg(t.chrome).overflow_hidden()
      .on_size_change((size, cx) => {
        if (Math.abs(size.width - this.size.width) > 1 || Math.abs(size.height - this.size.height) > 1) {
          this.size = { width: size.width, height: size.height }; cx.notify();
        }
      });
    const label = (s, c = t.muted) => div().flex_none().text_size(9).font_family(MONO).font_bold().text_color(c).child(s);
    const say = (s, c = t.dim) => div().p(12).text_size(11).font_family(MONO).font_bold().text_color(c).child(s);

    const swarm = this.data?.swarm;
    if (!swarm) {
      if (this.error) return root.child(say(`SWARM READER FAILED: ${this.error}`, t.blocked));
      return root.child(say(this.data ? "NO SWARM YET · START ONE WITH /swarm IN ANTIGRAVITY" : "READING…"));
    }
    const members = swarm.members ?? {};
    const total = swarm.total ?? 0;
    const states = Object.fromEntries(Object.entries(members).map(([n, m]) => [n, memberState(m, total)]));
    this.anyActive = Object.values(states).some((x) => x.active);
    const heroes = heroesForMembers(Object.keys(members).sort());
    const color = { working: t.working, listening: t.accent, killed: t.blocked, waiting: t.accent, done: t.done };

    // Header: title, goal, state counts, age; an error from the last read in red (the shown data is the last good).
    const counts = {};
    for (const s of Object.values(states)) counts[s.state] = (counts[s.state] ?? 0) + 1;
    const header = v_flex().id("swarm-head").flex_none().mx(8).mt(8).gap(3).px(8).py(6).border(2).border_color(t.border).bg(t.surface)
      .child(h_flex().gap(6).items_center()
        .child(label("SWARM", t.dim))
        .child(div().flex_1().min_w(0).truncate().text_size(12).font_family(MONO).font_black().text_color(t.foreground)
          .tooltip(swarm.folder).child(String(swarm.title ?? "Untitled swarm").toUpperCase()))
        .child(label(`${ago(swarm.mtime, now)} AGO`, t.dim)))
      .when(Boolean(swarm.goal?.line), (el) => el.child(div().text_size(10).font_family(MONO).text_color(t.muted).child(swarm.goal.line)))
      .child(h_flex().gap(6).items_center()
        .children(Object.entries(counts).map(([s, n]) => div().flex_none().px(4).h(15).flex().items_center().text_size(9).font_family(MONO).font_black()
          .border(1).border_color(color[s] ?? t.dim).text_color(color[s] ?? t.dim).child(`${n} ${s.toUpperCase()}`)))
        .child(div().flex_1())
        .child(label(`${total} POSTS`, t.dim)))
      .when(Boolean(this.error), (el) => el.child(div().text_size(9.5).font_family(MONO).font_bold().text_color(t.blocked).truncate()
        .tooltip(this.error ?? "").child(`LAST READ FAILED: ${this.error}`)));

    // Model chip and picker.
    const nameOfModel = (id) => this.models.find((m) => m.id === id)?.label ?? shortModel(id);
    const isCoord = (name, m) => m.role === "coordinator" || name === "coordinator";
    const modelChip = (name, m) => {
      const p = this.pending[name], cur = m.applied_model ?? m.model ?? m.desired_model;
      const coord = isCoord(name, m);
      const late = Boolean(p) && now - p.at > PENDING_MS;
      const text = p ? `${shortModel(cur)} → ${shortModel(p.model)}${late ? " ?" : "…"}` : coord ? shortModel(cur) : `${shortModel(cur)} ▾`;
      let chip = div().id(`sm-${name}`).flex_none().px(4).h(15).flex().items_center().text_size(9).font_family(MONO).font_bold()
        .border(1).border_color(p ? (late ? t.blocked : t.accent) : t.border).text_color(p ? (late ? t.blocked : t.accent) : t.muted)
        .tooltip(coord ? `${nameOfModel(cur)} · the coordinator runs on the Antigravity session's model: change it there with /model`
          : p ? (late ? `Not applied after ${Math.round(PENDING_MS / 60000)} min: check the coordinator's terminal` : `Waiting for the coordinator to swap to ${nameOfModel(p.model)}`)
          : `${nameOfModel(cur)} · click to swap model`)
        .child(text);
      if (coord) return chip;
      return chip.cursor_pointer().hover((s) => s.border_color(t.accent).text_color(t.accent))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.picking = this.picking === name ? null : name;
          if (this.picking && this.modelsState !== "ok") this.loadModels(cx);
          cx.notify();
        });
    };
    const picker = (name, m) => {
      const cur = this.pending[name]?.model ?? m.applied_model ?? m.model;
      const box = v_flex().id(`spk-${name}`).flex_none().gap(1).p(4).border(1).border_color(t.accent).bg(t.popover)
        .child(h_flex().items_center().pb(2).child(label(`SWAP @${name.toUpperCase()} TO`, t.accent)).child(div().flex_1())
          .child(div().id(`spk-x-${name}`).flex_none().px(4).cursor_pointer().text_size(10).font_family(MONO).font_black().text_color(t.muted)
            .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => { cx.stop_propagation(); this.picking = null; cx.notify(); }).child("✕")));
      if (this.modelsState === "loading" || this.modelsState === "idle") return box.child(label("LOADING MODELS… (agy models)", t.dim));
      if (this.modelsState === "error") return box.child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(9.5).font_family(MONO).text_color(t.blocked).child(`MODELS: ${this.modelsError}`))
        .child(div().id(`spk-retry-${name}`).flex_none().px(4).cursor_pointer().text_size(9.5).font_family(MONO).font_black().border(1).border_color(t.blocked).text_color(t.blocked)
          .on_click((_e, cx) => { cx.stop_propagation(); this.loadModels(cx); }).child("RETRY")));
      const family = (id) => id.startsWith("claude-") ? "CLAUDE" : id.includes("orchestrator") ? "ORCHESTRATOR" : id.startsWith("gemini-") ? "GEMINI" : "OTHER";
      const groups = [];
      for (const md of this.models) { const f = family(md.id); let g = groups.find((x) => x.f === f); if (!g) groups.push(g = { f, list: [] }); g.list.push(md); }
      return box.children(groups.flatMap((g) => [label(g.f, t.dim)].concat(g.list.map((md) => {
        const on = md.id === cur;
        return h_flex().id(`spk-${name}-${md.id}`).flex_none().h(18).px(4).gap(6).items_center().cursor_pointer()
          .bg(on ? t.selected : "#00000000").hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { cx.stop_propagation(); if (on) { this.picking = null; cx.notify(); } else this.swap(name, md.id, cx); })
          .child(div().flex_none().w(8).text_size(10).font_family(MONO).text_color(t.accent).child(on ? "●" : ""))
          .child(div().flex_1().min_w(0).truncate().text_size(10).font_family(MONO).font_bold().text_color(on ? t.accent : t.foreground).child(md.label))
          .child(div().flex_none().text_size(9).font_family(MONO).text_color(t.dim).child(md.id));
      }))));
    };

    // A member card: name + state, model chip, task line. Click filters the board to this member.
    const laneW = wide ? Math.floor((W - 16 - 8) / 2) : W - 16;
    const card = (name) => {
      const m = members[name];
      if (!m) {
        return h_flex().id(`sc-${name}`).flex_none().h(26).px(6).items_center().gap(6).border(1).border_color(t.border)
          .child(div().flex_1().min_w(0).truncate().text_size(10.5).font_family(MONO).font_bold().text_color(t.dim).child(`@${name}`))
          .child(label("NOT SPAWNED", t.border));
      }
      const s = states[name], c = color[s.state] ?? t.dim, on = this.focus === name;
      const task = swarm.tasks?.[name] ?? "";
      const stampEl = div().flex_none().px(4).h(15).flex().items_center().text_size(9).font_family(MONO).font_black()
        .border(1).border_color(c).bg(s.active ? c : "#00000000").text_color(s.active ? INK : c).child(s.state.toUpperCase());
      const cardEl = div().id(`sc-${name}`).relative().flex_none().w_full()
        .child(h_flex().w_full().gap(7).pl(5).items_center().border(2).border_color(on ? t.accent : s.active ? c : t.border)
          .bg(s.state === "killed" ? t.blocked + "1a" : t.surface)
          .child(div().flex_none().tooltip(heroName((heroes[name] ?? "r2")))
            .child(heroSprite((heroes[name] ?? "r2"), s.active ? "working" : s.state === "done" ? "done" : "idle", 44, this.tick)))
          .child(v_flex().flex_1().min_w(0).gap(3).pr(7).py(5)
          .bg(s.state === "killed" ? t.blocked + "1a" : t.surface).cursor_pointer()
          .on_click((_e, cx) => { cx.stop_propagation(); this.focus = this.focus === name ? null : name; cx.notify(); })
          .tooltip(on ? "Showing only this member's posts · click to show all" : "Click to show only this member's posts")
          .child(h_flex().gap(6).items_center()
            .child(div().flex_1().min_w(0).truncate().text_size(11).font_family(MONO).font_black().text_color(on ? t.accent : t.foreground).child(`@${name}`))
            .when(s.unread > 0, (el) => el.child(div().flex_none().px(3).h(15).flex().items_center().bg(FIRE).text_size(9).font_family(MONO).font_black().text_color(INK)
              .tooltip(`${s.unread} posts it hasn't read`).child(`${s.unread}`)))
            .child(stampEl))
          .child(h_flex().gap(6).items_center()
            .child(modelChip(name, m))
            .when(Boolean(m.added_by), (el) => el.child(label(`BY @${String(m.added_by).toUpperCase()}`, t.dim)))
            .child(div().flex_1()))
          .when(Boolean(task), (el) => el.child(div().text_size(9.5).font_family(MONO).text_color(t.dim).truncate().tooltip(task).child(task))))
        );
      return this.picking === name ? v_flex().flex_none().w_full().gap(2).child(cardEl).child(picker(name, m)) : cardEl;
    };

    const lane = (l) => {
      const busy = l.names.filter((n) => states[n]?.active).length;
      return v_flex().id(`sl-${l.id}`).flex_none().w(laneW).gap(4)
        .child(h_flex().flex_none().gap(6).items_center().pb(2).border_b(1).border_color(t.border).tooltip(l.goal || l.title)
          .child(div().flex_1().min_w(0).truncate().text_size(9).font_family(MONO).font_bold().text_color(busy ? t.working : t.muted).child(l.title))
          .child(label(`${busy}/${l.names.length}`, t.dim)))
        .children(l.names.map(card));
    };
    const lanes = h_flex().id("swarm-lanes").flex_none().flex_wrap().items_start().gap(8).mx(8).mt(10).children(lanesOf(swarm).map(lane));

    // The board, newest first. Fresh posts flagged sand; click a post to open or close it.
    const posts = postsFor(swarm.posts, this.focus);
    const post = (p) => {
      const f = this.fresh.get(p.seq), open = this.open.has(p.seq);
      const body = open ? (p.text + (p.cut ? " …" : "")) : clip(p.text, CLIP).text;
      const to = mentionsOf(p.text).slice(0, 3);
      const who = states[p.agent], c = color[who?.state] ?? t.foreground;
      return h_flex().id(`sp-${p.seq}`).flex_none().items_start().gap(6).cursor_pointer()
        .on_click((_e, cx) => { cx.stop_propagation(); if (open) this.open.delete(p.seq); else this.open.add(p.seq); cx.notify(); })
        .child(div().flex_none().w(3).h_full().min_h(28).bg(f ? FIRE : t.border)
          .when(Boolean(f), (el) => el.opacity(f.stage ? 0.25 : 1).transition("opacity", { duration: FADE_MS, delay: HOT_MS })))
        .child(v_flex().flex_1().min_w(0).gap(2).py(2)
          .child(h_flex().gap(6).items_baseline().font_family(MONO).text_size(10.5)
            .child(div().flex_none().font_black().text_color(c).child(`@${p.agent}`))
            .child(div().flex_1().min_w(0).truncate().text_color(t.accent).child(to.length ? `→ ${to.map((n) => "@" + n).join(" ")}` : ""))
            .when(Boolean(p.kind), (el) => el.child(div().flex_none().px(3).text_size(8.5).font_black().border(1).border_color(t.border).text_color(t.dim).child(String(p.kind).toUpperCase())))
            .child(div().flex_none().text_color(t.dim).tooltip(p.time ?? "").child(ago(timeOf(p.time), now))))
          .child(div().text_size(10).font_family(MONO).text_color(t.muted).child(body)));
    };
    const shown = swarm.posts?.length ?? 0;
    const board = v_flex().id("swarm-board").flex_none().mx(8).mt(12).mb(8).gap(6)
      .child(h_flex().flex_none().gap(6).items_center().pb(2).border_b(1).border_color(t.border)
        .child(label("BOARD"))
        .when(Boolean(this.focus), (el) => el.child(div().id("sb-focus").flex_none().px(4).h(15).flex().items_center().cursor_pointer()
          .text_size(9).font_family(MONO).font_black().bg(t.accent).text_color(INK).tooltip("Show every post")
          .on_click((_e, cx) => { cx.stop_propagation(); this.focus = null; cx.notify(); }).child(`@${this.focus} ✕`)))
        .child(div().flex_1())
        .child(label(total > shown ? `LAST ${shown} OF ${total}` : `${posts.length} POSTS`, t.dim)))
      .when(!posts.length, (el) => el.child(div().py(6).text_size(10.5).font_family(MONO).text_color(t.dim).child(this.focus ? "NO POSTS BY OR TO THIS MEMBER" : "NO POSTS YET")))
      .children(posts.map(post));

    return root.child(header)
      .child(div().id("flow-scroll").flex_1().min_h(0).overflow_y_scrollbar()
        .child(v_flex().w_full().child(lanes).child(board)));
  }
}
