import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { exec, run, theme, focused, notify, appHome, keys, checking, nextCommand } from "herdr";

// Push-to-talk dictation: the bound key (dictate.toggle) starts recording the
// mic, the next press transcribes it locally with whisper.cpp and types the
// text into the focused terminal without pressing Enter. Click the button to
// toggle too; right-click while recording to throw the clip away.
// It floats over the bottom-right of the terminal area, beside the prompt.
// The work is in dictate.sh beside this file.

const MAX_RECORDING_MS = 3 * 60 * 1000;

export default class Dictate extends View {
  init(_props, cx) {
    this.state = "idle"; // idle | recording | transcribing
    this.message = null;
    this.script = `${appHome()}/mods/dictate/dictate.sh`;
    this.take = 0;
    this.said = 0;
    this.hovered = false;
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "toggle") this.toggle(cx);
        else if (c === "cancel") this.cancel(cx);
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

  toggle(cx) {
    if (this.state === "idle") this.start(cx);
    else if (this.state === "recording") this.finish(cx);
  }

  start(cx) {
    this.state = "recording";
    this.message = null;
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
      const text = (r.stdout ?? "").trim();
      if (r.code !== 0) return this.fail(r.stderr, cx);
      if (!text) return this.say("heard nothing", cx);
      await this.type(text, cx);
    });
  }

  // Type it key by key into the focused terminal, as if from the keyboard,
  // so programs see typing rather than a paste.
  async type(text, cx) {
    const terminal = focused()?.terminal;
    if (!terminal) {
      await copy(text);
      notify({ title: "Dictation copied", body: "No terminal has focus: the text is on the clipboard.", level: "info" });
      return this.say("copied", cx);
    }
    for (const ch of typeable(text)) run("terminal.send_key", { keys: ch === " " ? "space" : ch, terminal });
    this.say(text.length > 40 ? text.slice(0, 39) + "…" : text, cx);
  }

  fail(stderr, cx) {
    const why = (stderr ?? "").trim().split("\n").pop() || "dictation failed";
    notify({ title: "Dictation", body: why, level: "error" });
    this.say(why, cx);
  }

  hint() {
    const b = keys().find((k) => k.action === "dictate.toggle");
    if (!b) return "click to dictate";
    return b.keys.split("-").map((p) => p[0].toUpperCase() + p.slice(1)).join("+");
  }

  render() {
    const t = theme();
    const icon = (name, color) => svg(`mods/dictate/${name}.svg`).size(14).text_color(color);
    let body;
    if (this.state === "recording") {
      body = h_flex().gap(7).items_center().text_color(t.foreground)
        .child(div().size(7).rounded(4).bg(t.blocked).loop("opacity", { from: 0.3, to: 1, period: 1400 }))
        .child("listening…")
        .child(icon("stop", t.blocked));
    } else if (this.state === "transcribing") {
      body = h_flex().gap(7).items_center().text_color(t.muted)
        .child(div().text_color(t.working).frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90))
        .child("transcribing…");
    } else {
      const label = this.message ?? (this.hovered ? `${this.hint()}  dictate` : null);
      body = h_flex().gap(7).items_center().text_color(this.hovered ? t.foreground : t.muted)
        .when(label !== null, (el) => el.child(div().max_w(260).truncate().child(label)))
        .child(icon("mic", this.hovered ? t.accent : t.muted));
    }
    return h_flex().id("dictate").h(24).px(8).items_center().rounded(6).text_size(12)
      .on_hover((h, cx) => { this.hovered = h; cx.notify(); })
      .on_click((_e, cx) => this.toggle(cx))
      .on_mouse_down("right", (_e, cx) => this.cancel(cx))
      .child(body);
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
