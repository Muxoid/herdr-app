import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { appHome, setShared, spaces, panes, agents, run, openOverlay, theme, window, shared, layout, settings, exec, hc, notify, checking } from "herdr";

function livePane(p) {
  const loc = shared("hyperspace.locations")?.[p?.terminal];
  return loc && (loc.original === p.cwd || loc.cwd === p.cwd) ? { ...p, cwd: loc.cwd, branch: loc.branch } : p;
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The character the squadron sidebar cast for each agent's terminal (its names, copied).
const NAMES = { luke: "Luke", leia: "Leia", han: "Han", chewie: "Chewbacca", r2: "R2-D2", obiwan: "Obi-Wan", yoda: "Yoda", vader: "Vader" };
const heroName = (address) => NAMES[shared("squadron.cast")?.[address]] ?? null;

const base = (path) => path.split("/").filter(Boolean).pop() ?? path;
const RETRY_MS = 30000;   // how long a folder that isn't in a repository is taken at its word

export default class Tabs extends View {
  // Core can expose the launch directory even after the shell changes folders.
  refreshLocations(cx) {
    if (this.reading) return;
    const local = new Set(spaces().filter(s => !s.machine).flatMap(s => s.tabs.map(t => t.id)));
    const ids = panes().filter(p => local.has(p.tab) && p.terminal).map(p => p.terminal);
    this.reading = true;
    cx.spawn(async () => {
      let next = {};
      try {
        const r = await exec("python3", [appHome() + "/mods/live-tabs/live.py", ...ids], { timeout: 4000 });
        if (r.code !== 0) return;
        next = JSON.parse(r.stdout);
      } catch (e) { console.warn("live-tabs: " + e); return; }
      finally { this.reading = false; }
      if (JSON.stringify(shared("hyperspace.locations")) !== JSON.stringify(next))
        setShared("hyperspace.locations", next);
    });
  }

  init(_props, cx) {
    if (!checking()) {
      this.refreshLocations(cx);
      cx.timer.every(3000, cx => this.refreshLocations(cx));
    }
    this.repos = new Map();   // "machine:folder" to { name, at }; name is null outside a repository
    this.pressed = null;
    this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    // The last choice made in any space: a space that never had one starts with it instead of closed.
    this.last = JSON.parse(localStorage.getItem("panel-last") ?? "null");
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (the last choice made anywhere if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = space.id in this.panels ? this.panels[space.id] : this.last, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    this.last = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
    localStorage.setItem("panel-last", JSON.stringify(now));
  }

  // Use the worktree root even when the terminal is in a subfolder.
  // Answers with what is known now; the first time, git is asked and the bar redraws.
  repo(cwd, on, cx) {
    if (!cwd || checking()) return null;
    const key = `${on ?? ""}:${cwd}`, known = this.repos.get(key);
    if (known && (known.name || Date.now() - known.at < RETRY_MS)) return known.name;
    this.repos.set(key, { name: null, at: Date.now() });
    cx.spawn(async (cx) => {
      try {
        const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on, timeout: 10000 });
        if (r.code !== 0) return;
        const name = base(r.stdout.trim().replace(/\/\.git\/?$/, "")).replace(/\.git$/, "");
        this.repos.set(key, { name, at: Date.now() });
        cx.notify();
      } catch (e) { console.warn(`tabs-metrics: no repository for ${cwd}: ${e?.message ?? e}`); }
    });
    return null;
  }

  // Plays the Godot project in the shown terminal's folder. On another machine it runs there and
  // its picture comes here over SSH (play/play.sh).
  play(space, cx) {
    if (this.playing || !space) return;
    const inTab = panes().filter(p => p.tab === space.tabs.find(c => c.active)?.id);
    const pane = livePane(inTab.find(p => p.focused) ?? inTab.find(p => p.program?.agent) ?? inTab.find(p => p.cwd));
    const folder = pane?.cwd ?? space.folder;
    this.playing = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        let target = "";
        if (space.machine) {
          const list = JSON.parse((await hc(["machine", "ls", "--json"])).stdout).machines;
          target = list.find(m => m.name === space.machine)?.target;
          if (!target) throw new Error(`No SSH address for ${space.machine}`);
        }
        const r = await exec(`${appHome()}/mods/live-tabs/play/play.sh`, [target, folder], { timeout: 360000 });
        if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || "The game did not start");
      } catch (e) {
        notify({ title: "Could not play", body: String(e?.message ?? e), level: "error" });
      } finally {
        this.playing = false;
        cx.notify();
      }
    });
  }

  render(cx) {
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const item = (c, i) => {
      const inTab = panes().filter(p => p.tab === c.id), crew = inTab.filter(p => p.program?.agent);
      const lead = livePane(crew.find(p => p.focused) ?? crew[0] ?? inTab[0]), program = lead?.program;
      // A name someone gave the tab wins; else who is in it, never its number.
      const heroes = crew.map(p => heroName(p.terminal)).filter(Boolean).join(" + ");
      const name = c.named ? c.name : heroes || program?.name || "Terminal";
      const repo = this.repo(lead?.cwd, space.machine, cx) ?? (lead?.cwd ? base(lead.cwd) : null);
      const place = repo?.endsWith("-" + lead?.branch) ? repo : [repo, lead?.branch].filter(Boolean).join(" · ");
      return h_flex().id(`tab-${c.id}`).h(29).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
        .border(1).border_color(c.active ? t.border : t.chrome).bg(c.active ? t.raised : t.chrome).text_color(c.active ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from !== null && from !== i) run("tab.move", { id: shown[from].id, index: space.tabs.findIndex(x => x.id === c.id) + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14)))
        .tooltip([name, place].filter(Boolean).join(" · "))
        .child(div().max_w(170).truncate().font_semibold().child(c.zoomed ? `${name} Z` : name))
        .when(Boolean(place), el => el.child(div().max_w(240).truncate().text_size(11.5).text_color(c.active ? t.muted : t.dim).child(place)))
        .when(c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(c.status === "blocked" || c.status === "done", el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.dim).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    const panel = find(root, "panel"), body = find(root, "panel-body");
    const enabled = ["files", "metrics", "flow", "screenshots", "git"];
    this.syncPanel(space, panel, body, enabled);
    const mine = agents().filter(a => a.space === space?.id);
    const alert = mine.some(a => a.status === "blocked") ? "blocked" : null;
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(`panel-${id}`).h(26).px(8).gap(5).flex_none().items_center().rounded(6)
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click(() => {
          if (on) run("layout.hide", { id: "panel" });
          else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
        }).child(svg(icon).size(14)).child(label)
        .when(id === "metrics" && alert, el => el.child(div().size(7).rounded(4).bg(t[alert])));
    };
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel(e => { if (Math.abs(e.delta.y) >= 1) run(e.delta.y > 0 ? "tab.prev" : "tab.next"); })
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(3).overflow_x_scrollbar().children(shown.map(item)))
      .child(button("tab-new", "+", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 })))
      .child(h_flex().id("play-game").h(26).px(8).gap(5).flex_none().items_center().rounded(6).text_size(12).text_color(t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop).tooltip("Play the game in this worktree")
        .on_click((_e, cx) => this.play(space, cx))
        .child(this.playing ? svg("mods/workspace-chrome/spinner.svg").size(14).text_color(t.working).spin(900) : svg("mods/live-tabs/play.svg").size(14))
        .child("Play"))
      .when(enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
      .when(enabled.includes("metrics"), el => el.child(panelButton("metrics", "Metrics", "mods/agent-metrics/metrics.svg")))
      .when(enabled.includes("flow"), el => el.child(panelButton("flow", "Swarm", "mods/agent-flow/flow.svg")))
      .when(enabled.includes("screenshots"), el => el.child(panelButton("screenshots", "Shots", "mods/screenshots/camera.svg")))
      .when(enabled.includes("git"), el => el.child(panelButton("git", "Git", "mods/git-tree/git.svg")))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/tabs-metrics/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/tabs-metrics/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/tabs-metrics/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }
}
