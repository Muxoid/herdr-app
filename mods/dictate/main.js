import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { exec, run, theme, focused, notify, appHome, keys, checking, nextCommand } from "herdr";

// Push-to-talk dictation: the bound keys (dictate.toggle) and the mic button
// record the mic; whisper.cpp transcribes it locally and the text is typed into
// the focused terminal without pressing Enter.
//  - Tap (key or button): start; tap again: stop.
//  - Hold (key or button): record while held, stop on release. A key binding
//    never sees the release, so a held key is followed by its auto-repeats and
//    released when they stop. Keys that don't repeat (a macro key) are tap-only.
//  - Right-click the button while recording: throw the clip away.
// The Send button beside it presses Enter in the focused terminal, for using
// the mouse alone. While recording it stops, types what was said and sends it.
// It floats over the bottom-right of the terminal area, beside the prompt.
// The work is in dictate.sh beside this file. It keeps the model loaded for a while
// after use; pointing at the mic starts loading it, so the first dictation is quick.

const MAX_RECORDING_MS = 3 * 60 * 1000;
// A press within this long of starting is the key's own auto-repeat kicking in
// (the system's repeat delay), not a second tap.
const REPEAT_DELAY_MS = 700;
// Auto-repeats come every ~25-60 ms; a gap this long means the key was let go.
const RELEASE_GAP_MS = 220;
// A button press held longer than this is push-to-talk; shorter is a tap.
const HOLD_MS = 350;
// Agents read an Enter right behind fast typing as part of a paste (a new line).
const SEND_DELAY_MS = 400;

export default class Dictate extends View {
  init(_props, cx) {
    this.state = "idle"; // idle | recording | transcribing
    this.message = null;
    this.script = `${appHome()}/mods/dictate/dictate.sh`;
    this.take = 0;
    this.said = 0;
    this.hovered = false;
    this.sendHovered = false;
    this.sendAfter = false; // Send was clicked while recording or transcribing
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "toggle") this.key(cx);
        else if (c === "cancel") this.cancel(cx);
        else if (c === "send") this.send(cx);
      }
    });
  }

  async close() {
    if (this.state === "recording") await exec(this.script, ["cancel"]);
  }

  say(text, cx) {
    this.message = text;
    const said = ++this.said;
    cx.notify();
    cx.timer.after(5000, (cx) => {
      if (this.said === said) { this.message = null; cx.notify(); }
    });
  }

  warm(cx) {
    if (this.state !== "idle" || Date.now() - (this.warmedAt ?? 0) < 60000) return;
    this.warmedAt = Date.now();
    cx.spawn(async () => { await exec(this.script, ["warm"]).catch(() => {}); });
  }

  toggle(cx) {
    if (this.state === "idle") this.start(cx);
    else if (this.state === "recording") this.finish(cx);
  }

  // A key press: a tap toggles; auto-repeats mean the key is held.
  key(cx) {
    const now = Date.now();
    if (this.state === "recording" && this.by === "key") {
      const repeating = this.held ? now - this.lastKey < RELEASE_GAP_MS * 2 : now - this.startedAt < REPEAT_DELAY_MS;
      if (repeating) {
        this.lastKey = now;
        if (!this.held) { this.held = true; this.watchRelease(cx); }
        return;
      }
    }
    if (this.state === "idle") { this.by = "key"; this.lastKey = now; }
    this.toggle(cx);
  }

  watchRelease(cx) {
    const take = this.take;
    cx.timer.after(60, (cx) => {
      if (this.state !== "recording" || this.take !== take) return;
      if (Date.now() - this.lastKey > RELEASE_GAP_MS) this.finish(cx);
      else this.watchRelease(cx);
    });
  }

  // The button: press starts; release after a hold stops; a quick click leaves
  // it recording until the next click.
  press(cx) {
    if (this.state === "idle") {
      this.by = "button";
      this.pressedAt = Date.now();
      this.start(cx);
    } else if (this.state === "recording") {
      this.pressedAt = null;
      this.finish(cx);
    }
  }

  release(cx) {
    if (this.pressedAt == null) return;
    const held = Date.now() - this.pressedAt;
    this.pressedAt = null;
    if (this.state === "recording" && this.by === "button" && held >= HOLD_MS) this.finish(cx);
  }

  start(cx) {
    this.state = "recording";
    this.sendAfter = false;
    this.message = null;
    this.held = false;
    this.startedAt = Date.now();
    const take = ++this.take;
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await exec(this.script, ["start"]).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code !== 0) {
        this.state = "idle";
        this.fail(r.stderr, cx);
      }
    });
    // Never leave the mic open by accident.
    cx.timer.after(MAX_RECORDING_MS, (cx) => {
      if (this.state === "recording" && this.take === take) this.finish(cx);
    });
  }

  cancel(cx) {
    if (this.state !== "recording") return;
    this.state = "idle";
    cx.notify();
    cx.spawn(async () => { await exec(this.script, ["cancel"]); });
  }

  finish(cx) {
    this.state = "transcribing";
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await exec(this.script, ["stop"], { timeout: 180000 })
        .catch((e) => ({ code: 1, stdout: "", stderr: String(e) }));
      this.state = "idle";
      const send = this.sendAfter;
      this.sendAfter = false;
      const text = (r.stdout ?? "").trim();
      if (r.code !== 0) return this.fail(r.stderr, cx);
      if (!text) return this.say("heard nothing", cx);
      await this.type(text, cx, send);
    });
  }

  // Type it key by key into the focused terminal, as if from the keyboard,
  // so programs see typing rather than a paste.
  async type(text, cx, send = false) {
    const terminal = focused()?.terminal;
    if (!terminal) {
      await copy(text);
      notify({ title: "Dictation copied", body: "No terminal has focus: the text is on the clipboard.", level: "info" });
      return this.say("copied", cx);
    }
    for (const ch of typeable(text)) run("terminal.send_key", { keys: ch === " " ? "space" : ch, terminal });
    if (send) cx.timer.after(SEND_DELAY_MS, () => run("terminal.send_key", { keys: "enter", terminal }));
    this.say(text.length > 40 ? text.slice(0, 39) + "…" : text, cx);
  }

  fail(stderr, cx) {
    const why = (stderr ?? "").trim().split("\n").pop() || "dictation failed";
    notify({ title: "Dictation", body: why, level: "error" });
    this.say(why, cx);
  }

  send(cx) {
    if (this.state !== "idle") {
      this.sendAfter = true;
      if (this.state === "recording") this.finish(cx);
      else cx.notify();
      return;
    }
    const terminal = focused()?.terminal;
    if (!terminal) return this.say("click a terminal first", cx);
    run("terminal.send_key", { keys: "enter", terminal });
  }

  hint() {
    const names = { cmd: "Super", super: "Super", ctrl: "Ctrl", shift: "Shift", alt: "Alt" };
    const bound = keys().filter((k) => k.action === "dictate.toggle")
      .map((b) => b.keys.split("-").map((p) => names[p] ?? p[0].toUpperCase() + p.slice(1)).join("+"));
    return bound.length ? `hold or tap ${bound.join(" / ")}` : "hold or click to dictate";
  }

  render() {
    const t = theme();
    const icon = (name, color) => svg(`mods/dictate/${name}.svg`).size(14).text_color(color);
    let body;
    if (this.state === "recording") {
      body = h_flex().gap(7).items_center().text_color(t.foreground)
        .child(div().size(7).rounded(4).bg(t.blocked).loop("opacity", { from: 0.3, to: 1, period: 1400 }))
        .child(this.held || (this.by === "button" && this.pressedAt != null) ? "listening… release to stop" : "listening…")
        .child(icon("stop", t.blocked));
    } else if (this.state === "transcribing") {
      body = h_flex().gap(7).items_center().text_color(t.muted)
        .child(div().text_color(t.working).frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90))
        .child(this.sendAfter ? "transcribing, then sending…" : "transcribing…");
    } else {
      const label = this.message ?? (this.hovered ? this.hint() : null);
      body = h_flex().gap(7).items_center().text_color(this.hovered ? t.foreground : t.muted)
        .when(label !== null, (el) => el.child(div().max_w(320).truncate().child(label)))
        .child(icon("mic", this.hovered ? t.accent : t.muted));
    }
    const mic = h_flex().id("dictate").h(24).px(8).items_center().rounded(6).text_size(12)
      .on_hover((h, cx) => { this.hovered = h; if (h) this.warm(cx); cx.notify(); })
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.press(cx); })
      .on_window_mouse_up("left", (_e, cx) => this.release(cx))
      .on_mouse_down("right", (_e, cx) => this.cancel(cx))
      .child(body);
    const on = this.sendHovered;
    const send = h_flex().id("send").h(24).px(8).gap(5).items_center().rounded(6).text_size(12).cursor_pointer()
      .tooltip("Press Enter in the focused terminal")
      .text_color(on ? t.accent_foreground : t.foreground).bg(on ? t.accent : t.raised)
      .on_hover((h, cx) => { this.sendHovered = h; cx.notify(); })
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => this.send(cx))
      .child("Send").child(icon("send", on ? t.accent_foreground : t.foreground));
    return h_flex().gap(2).px(3).items_center().child(mic).child(send);
  }
}

function copy(text) {
  return exec("sh", ["-c", 'printf %s "$1" | wl-copy >/dev/null 2>&1 </dev/null', "sh", text]).catch(() => {});
}

// terminal.send_key takes printable ASCII; fold what whisper writes beyond it.
function typeable(text) {
  return text
    .replace(/[\u2018\u2019\u201A\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u2033]/g, '"')
    .replace(/[\u2013\u2014\u2212]/g, "-")
    .replace(/\u2026/g, "...")
    .normalize("NFKD")
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/ {2,}/g, " ");
}
