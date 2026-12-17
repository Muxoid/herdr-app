// Screenshots panel: shows the latest screenshots taken across /tmp, system
// screenshot folders (~/Pictures/Screenshots, ~/Desktop), the active space's
// project folder, and an optional custom folder, on this computer and on every connected machine
// (remote.py copies those here). Supports live refresh, drag into terminals, copy path, open in system
// viewer, and a full-size lightbox.
import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  spaces, panes, focused, exec, home, appHome, checking, window, theme,
  settings, props as blockProps, openOverlay, closeOverlay, pickFolder, watchFolder,
} from "herdr";

const MONO = "JetBrains Mono";
const POLL_MS = 3000;
const REMOTE_MS = 6000;   // other machines: each look is a round trip there
// One screenshot across machines: the same path can exist on two of them.
const keyOf = (item) => (item?.machine ? `${item.machine}:${item.path}` : item?.path) ?? null;
const FILTERS = [
  ["all", "All"],
  ["tmp", "/tmp"],
  ["system", "System"],
  ["project", "Project"],
];

function fmtAge(ms) {
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return sec < 5 ? "now" : `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

function fmtSize(bytes) {
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

// The active space's folder, and the machine it is on (null: this one).
function projectFolder() {
  const space = spaces().find((s) => s.active);
  const f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  return { machine: space?.machine ?? null, folder: pane?.cwd ?? f?.cwd ?? space?.folder ?? "" };
}

function copyToClipboard(text) {
  const script = 'if command -v wl-copy >/dev/null 2>&1; then printf "%s" "$1" | wl-copy; elif command -v xclip >/dev/null 2>&1; then printf "%s" "$1" | xclip -selection clipboard; elif command -v xsel >/dev/null 2>&1; then printf "%s" "$1" | xsel --clipboard --input; elif command -v pbcopy >/dev/null 2>&1; then printf "%s" "$1" | pbcopy; fi';
  return exec("sh", ["-c", script, "copy", text]);
}

function openExternal(path) {
  const plat = window()?.platform;
  if (plat === "macos") return exec("open", [path]);
  if (plat === "windows") return exec("cmd", ["/c", "start", "", path]);
  return exec("xdg-open", [path]);
}

export default class Screenshots extends View {
  init(_props, cx) {
    const p = blockProps() ?? {};
    this.role = p.role ?? "panel";
    if (this.role === "viewer") {
      this.items = Array.isArray(p.items) ? p.items : (p.item ? [p.item] : []);
      this.index = typeof p.index === "number" ? p.index : 0;
      this.copied = false;
      this.size = { width: 1180, height: 740 };
      return;
    }
    this.items = [];
    this.local = [];       // this computer's screenshots (scan.py)
    this.remote = [];      // every connected machine's (remote.py)
    this.remoteBusy = false;
    this.remoteError = null;
    this.selected = null;  // keyOf() the selected screenshot
    this.filter = localStorage.getItem("screenshots.filter") ?? "all";
    this.customDir = localStorage.getItem("screenshots.customDir") ?? "";
    this.width = 368;
    this.busy = false;
    this.error = null;
    this.copiedPath = null;
    this.watches = [];
    this.polling = false;
    if (checking()) return;
    this.startPolling(cx);
    this.startWatchers(cx);
    this.refresh(cx);
  }

  startPolling(cx) {
    if (this.polling) return;
    this.polling = true;
    cx.timer.every(POLL_MS, (cx) => {
      if (window()?.visible === false) return;
      this.refresh(cx);
    });
    this.refreshRemote(cx);
    cx.timer.every(REMOTE_MS, (cx) => {
      if (window()?.visible === false) return;
      this.refreshRemote(cx);
    });
  }

  startWatchers(cx) {
    const dirs = ["/tmp", `${home()}/Pictures/Screenshots`];
    for (const dir of dirs) {
      cx.spawn(async (cx) => {
        for (;;) {
          let w;
          try {
            w = watchFolder(dir);
            this.watches.push(w);
            const changed = await w;
            this.watches = this.watches.filter((x) => x !== w);
            if (!changed || changed.length === 0) break;
            if (window()?.visible !== false) this.refresh(cx);
          } catch {
            if (w) this.watches = this.watches.filter((x) => x !== w);
            break;
          }
        }
      });
    }
  }

  async close() {
    for (const w of this.watches ?? []) {
      try { w.cancel(); } catch {}
    }
    this.watches = [];
  }

  refresh(cx) {
    if (this.busy) return;
    this.busy = true;
    const homeDir = appHome();
    const script = `${homeDir}/mods/screenshots/scan.py`;
    const proj = projectFolder();
    const custom = this.customDir ?? "";
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", [script, homeDir, proj.machine ? "" : proj.folder, custom], { timeout: 10000 });
        if (r.code !== 0) throw new Error(r.stderr || "scan failed");
        const parsed = JSON.parse(r.stdout || "{}");
        this.local = Array.isArray(parsed.items) ? parsed.items : [];
        this.combine();
        this.error = null;
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  // Screenshots on the other machines, copied here by remote.py (the first look copies each one over).
  refreshRemote(cx) {
    if (this.remoteBusy) return;
    this.remoteBusy = true;
    const homeDir = appHome();
    const proj = projectFolder();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", [`${homeDir}/mods/screenshots/remote.py`, homeDir, ...(proj.machine ? [proj.machine, proj.folder] : [])], { timeout: 120000 });
        if (r.code !== 0) throw new Error((r.stderr || "remote scan failed").trim().split("\n").pop());
        const parsed = JSON.parse(r.stdout || "{}");
        this.remote = Array.isArray(parsed.items) ? parsed.items : [];
        this.remoteError = parsed.errors?.length ? parsed.errors.join(" · ") : null;
        this.combine();
      } catch (e) {
        this.remoteError = String(e?.message ?? e);
      } finally {
        this.remoteBusy = false;
        cx.notify();
      }
    });
  }

  // Every machine's screenshots, newest first.
  combine() {
    const next = [...this.local, ...this.remote].sort((a, b) => b.mtime - a.mtime);
    const prevTop = keyOf(this.items[0]);
    this.items = next;
    // Follow the newest screenshot automatically if nothing was pinned or a brand-new shot arrived.
    if (!this.selected || !next.some((x) => keyOf(x) === this.selected) || (next[0] && keyOf(next[0]) !== prevTop && this.selected === prevTop)) {
      this.selected = keyOf(next[0]);
    }
  }

  pickCustom(cx) {
    cx.spawn(async (cx) => {
      try {
        const folder = await pickFolder({ prompt: "Watch screenshot folder" });
        if (folder) {
          this.customDir = folder;
          localStorage.setItem("screenshots.customDir", folder);
          this.filter = "custom";
          localStorage.setItem("screenshots.filter", "custom");
          this.busy = false;
          this.refresh(cx);
        }
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      cx.notify();
    });
  }

  openViewer(list, key) {
    const idx = Math.max(0, list.findIndex((x) => keyOf(x) === key));
    openOverlay({
      mod: "screenshots",
      kind: "dialog",
      width: 1180,
      height: 760,
      props: { role: "viewer", items: list, index: idx },
    });
  }

  copyPath(path, cx) {
    this.copiedPath = path;
    cx.notify();
    cx.spawn(async (cx) => {
      try { await copyToClipboard(path); } catch {}
      await cx.sleep(1400);
      if (this.copiedPath === path) {
        this.copiedPath = null;
        cx.notify();
      }
    });
  }

  renderViewer() {
    const t = theme();
    const item = this.items[this.index] ?? this.items[0];
    const close = () => { try { closeOverlay(blockProps().overlay); } catch {} };
    if (!item) {
      return v_flex().size_full().bg(t.surface).p(16).items_center().justify_center()
        .child(div().text_color(t.dim).child("No screenshot selected."));
    }
    const zoom = settings()?.zoom || 1;
    const availW = Math.max(300, (this.size.width / zoom) - 32);
    const availH = Math.max(200, (this.size.height / zoom) - 104);
    const ratio = (item.width > 0 && item.height > 0) ? (item.width / item.height) : (16 / 9);
    let drawW = availW;
    let drawH = drawW / ratio;
    if (drawH > availH) {
      drawH = availH;
      drawW = drawH * ratio;
    }
    const btn = (id, label, onClick, disabled = false) => div().id(id).flex_none().px(10).h(28)
      .flex().items_center().justify_center().rounded(6).border_1()
      .border_color(t.border).bg(disabled ? t.chrome : t.raised)
      .text_size(12).text_color(disabled ? t.dim : t.foreground)
      .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); }))
      .child(label);

    return v_flex().id("shots-viewer").size_full().bg(t.surface).p(14).gap(10)
      .on_size_change((size, cx) => {
        if (Math.abs(size.width - this.size.width) > 2 || Math.abs(size.height - this.size.height) > 2) {
          this.size = { width: size.width, height: size.height };
          cx.notify();
        }
      })
      .child(h_flex().flex_none().items_center().gap(8)
        .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(13).text_color(t.foreground).child(item.name))
        .child(div().flex_none().text_size(11.5).font_family(MONO).text_color(t.dim)
          .child(`${item.width}×${item.height} · ${fmtSize(item.size)} · ${this.index + 1}/${this.items.length}`))
        .child(btn("v-prev", "←", (cx) => { this.index = (this.index - 1 + this.items.length) % this.items.length; cx.notify(); }, this.items.length <= 1))
        .child(btn("v-next", "→", (cx) => { this.index = (this.index + 1) % this.items.length; cx.notify(); }, this.items.length <= 1))
        .child(btn("v-copy", this.copied ? "Copied" : "Copy path", (cx) => {
          this.copied = true; cx.notify();
          cx.spawn(async (cx) => { try { await copyToClipboard(item.path); } catch {} await cx.sleep(1400); this.copied = false; cx.notify(); });
        }))
        .child(btn("v-open", "Open", () => { openExternal(item.local ?? item.path).catch(() => {}); }))
        .child(btn("v-close", "Close", close)))
      .child(div().id("v-stage").flex_1().min_h(0).w_full().rounded(8).bg(t.background).border_1().border_color(t.border)
        .flex().items_center().justify_center().overflow_hidden()
        .drag_paths([item.path], ...(item.machine ? [{ on: item.machine }] : []))
        .child(image(item.asset).w(Math.round(drawW)).h(Math.round(drawH))))
      .child(div().flex_none().truncate().text_size(11).font_family(MONO).text_color(t.dim).child(item.machine ? `${item.machine}:${item.path}` : item.path));
  }

  render() {
    if (this.role === "viewer") return this.renderViewer();
    const t = theme();
    const zoom = settings()?.zoom || 1;
    const panelW = Math.max(240, this.width / zoom);
    const list = this.filter === "all" ? this.items : this.items.filter((x) => x.source === this.filter);
    const current = list.find((x) => keyOf(x) === this.selected) ?? list[0] ?? null;

    const previewW = Math.max(180, panelW - 24);
    const ratio = (current && current.width > 0 && current.height > 0) ? (current.width / current.height) : (16 / 9);
    const previewH = Math.min(240, Math.max(96, Math.round(previewW / ratio)));

    const filters = this.customDir ? [...FILTERS, ["custom", "Folder"]] : FILTERS;
    const chip = (id, label) => {
      const on = this.filter === id;
      return div().id(`sf-${id}`).flex_none().px(7).h(22).rounded(5).flex().items_center().cursor_pointer()
        .text_size(11).font_medium()
        .bg(on ? t.selected : t.chrome)
        .border_1().border_color(on ? t.accent : t.border)
        .text_color(on ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.filter = id;
          localStorage.setItem("screenshots.filter", id);
          cx.notify();
        })
        .child(label);
    };

    const actionBtn = (id, label, onClick, accent = false) => div().id(id).flex_none().px(8).h(22).rounded(5)
      .flex().items_center().cursor_pointer().text_size(11).font_medium()
      .border_1().border_color(accent ? t.accent : t.border)
      .bg(accent ? t.selected : t.raised)
      .text_color(accent ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(label);

    const row = (item, i) => {
      const on = current && keyOf(current) === keyOf(item);
      const r = (item.width > 0 && item.height > 0) ? (item.width / item.height) : (16 / 9);
      const th = 40;
      const tw = Math.min(76, Math.max(36, Math.round(th * r)));
      const srcLabel = item.source === "tmp" ? "/tmp" : item.source === "system" ? "Pictures" : item.source === "custom" ? "Folder" : "Project";
      return h_flex().id(`shot-row-${i}`).flex_none().w_full().p(6).gap(8).rounded(7).items_center().cursor_pointer()
        .border_1().border_color(on ? t.accent : t.border)
        .bg(on ? t.selected : t.surface)
        .hover((s) => s.bg(on ? t.selected : t.hover))
        .drag_paths([item.path], ...(item.machine ? [{ on: item.machine }] : []))
        .on_click((e, cx) => {
          cx.stop_propagation();
          this.selected = keyOf(item);
          if (e.click_count === 2) this.openViewer(list, keyOf(item));
          cx.notify();
        })
        .child(div().flex_none().w(76).h(44).rounded(4).overflow_hidden().bg(t.background).border_1().border_color(t.border)
          .flex().items_center().justify_center()
          .child(image(item.asset).w(tw).h(th)))
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(div().truncate().text_size(12).font_medium().text_color(t.foreground).child(item.name))
          .child(h_flex().gap(6).items_center().text_size(10.5).font_family(MONO).text_color(t.dim)
            .when(item.width > 0, (el) => el.child(`${item.width}×${item.height}`))
            .child(fmtAge(item.mtime))
            .child(srcLabel)
            .child(div().min_w(0).truncate().child(item.machine ?? "here"))));
    };

    return v_flex().id("screenshots-root").size_full().min_h(0).rounded(10).overflow_hidden()
      .bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .on_size_change((size, cx) => {
        if (Math.abs(size.width - this.width) > 2) {
          this.width = size.width;
          cx.notify();
        }
      })
      .child(h_flex().h(42).flex_none().px(12).gap(6).items_center().border_b(1).border_color(t.border).bg(t.chrome)
        .child(svg("mods/screenshots/camera.svg").size(14).flex_none().text_color(t.muted))
        .child(div().font_semibold().child("Screenshots"))
        .child(div().text_size(11).font_family(MONO).text_color(t.dim).child(String(list.length)))
        .child(div().flex_1())
        .child(actionBtn("shots-folder", "+ Folder", (cx) => this.pickCustom(cx)))
        .child(actionBtn("shots-refresh", "Refresh", (cx) => { this.busy = false; this.refresh(cx); this.refreshRemote(cx); })))
      .child(h_flex().flex_none().px(10).py(6).gap(5).items_center().border_b(1).border_color(t.border).bg(t.chrome)
        .children(filters.map(([id, label]) => chip(id, label))))
      .when(Boolean(this.error), (el) => el.child(div().flex_none().px(10).py(6).text_size(11).text_color(t.blocked).child(this.error)))
      .when(Boolean(this.remoteError), (el) => el.child(div().flex_none().px(10).py(6).text_size(11).text_color(t.blocked).child(this.remoteError)))
      .when(Boolean(current), (el) => el.child(v_flex().flex_none().p(10).gap(6).border_b(1).border_color(t.border).bg(t.chrome)
        .child(div().id("shot-preview").w_full().h(previewH).rounded(6).overflow_hidden().bg(t.background)
          .border_1().border_color(t.border).flex().items_center().justify_center().cursor_pointer()
          .tooltip("Click to view full size · Drag into a terminal to attach")
          .drag_paths([current.path], ...(current.machine ? [{ on: current.machine }] : []))
          .on_click((_e, cx) => { cx.stop_propagation(); this.openViewer(list, keyOf(current)); })
          .child(image(current.asset).w(Math.round(Math.min(previewW, previewH * ratio))).h(Math.round(Math.min(previewH, previewW / ratio)))))
        .child(h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(t.foreground).child(current.name))
          .child(div().flex_none().text_size(10.5).font_family(MONO).text_color(t.dim)
            .child(`${current.width > 0 ? `${current.width}×${current.height} · ` : ""}${fmtSize(current.size)} · ${fmtAge(current.mtime)}${current.machine ? ` · ${current.machine}` : ""}`)))
        .child(h_flex().gap(6).items_center()
          .child(actionBtn("shot-expand", "Expand", () => this.openViewer(list, keyOf(current)), true))
          .child(actionBtn("shot-copy", this.copiedPath === current.path ? "Copied!" : "Copy path", (cx) => this.copyPath(current.path, cx)))
          .child(actionBtn("shot-open", "Open", () => { openExternal(current.local ?? current.path).catch(() => {}); })))))
      .child(v_flex().id("shots-list").flex_1().min_h(0).p(8).gap(6).overflow_y_scrollbar()
        .when(list.length === 0, (el) => el.child(div().p(12).text_size(12).text_color(t.dim)
          .child("No screenshots found yet. Shots saved in /tmp, ~/Pictures/Screenshots, or your space folder appear here automatically.")))
        .children(list.map(row)));
  }
}
