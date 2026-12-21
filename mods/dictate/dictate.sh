#!/bin/sh
# Push-to-talk helper for the dictate mod: `start` records the default mic,
# `stop` ends the recording and prints the transcript, `cancel` throws it away.
# Model: $DICTATE_MODEL, else ~/.local/share/whisper/ggml-base.en.bin.
set -u
DIR="${XDG_RUNTIME_DIR:-/tmp}/herdr-dictate"
WAV="$DIR/clip.wav"
PID="$DIR/rec.pid"
MODEL="${DICTATE_MODEL:-$HOME/.local/share/whisper/ggml-base.en.bin}"
mkdir -p "$DIR"

stop_recorder() {
  [ -f "$PID" ] || return 0
  p=$(cat "$PID"); rm -f "$PID"
  kill -INT "$p" 2>/dev/null || return 0
  # pw-record finishes the WAV header on SIGINT; give it a moment.
  i=0; while kill -0 "$p" 2>/dev/null && [ $i -lt 30 ]; do sleep 0.1; i=$((i+1)); done
  kill -9 "$p" 2>/dev/null || true
}

case "${1:-}" in
  start)
    stop_recorder; rm -f "$WAV"
    command -v pw-record >/dev/null || { echo "pw-record not found (install pipewire)" >&2; exit 2; }
    nohup pw-record --rate 16000 --channels 1 --format s16 "$WAV" </dev/null >/dev/null 2>&1 &
    echo $! > "$PID"
    ;;
  stop)
    trap 'rm -f "$WAV"' EXIT
    stop_recorder
    [ -s "$WAV" ] || { echo "nothing was recorded" >&2; exit 3; }
    BIN=$(command -v whisper-cli || command -v whisper-cpp || true)
    [ -n "$BIN" ] || { echo "whisper-cli not found: sudo pacman -S whisper-cpp" >&2; exit 4; }
    [ -f "$MODEL" ] || { echo "model missing: $MODEL" >&2; exit 5; }
    # One thread per physical core: hyper-threads make whisper several times slower.
    # The GPU, when ggml-vulkan or ggml-cuda is installed, is used by itself.
    CORES=$(lscpu -p=core 2>/dev/null | grep -v '^#' | sort -u | wc -l)
    [ "${CORES:-0}" -gt 0 ] || CORES=4
    "$BIN" -m "$MODEL" -f "$WAV" -l en -nt -np -t "$CORES" 2>/dev/null \
      | sed -E 's/\[[A-Z_ ]+\]//g; s/\([a-z ]+\)//g; s/^[[:space:]]+//; s/[[:space:]]+$//' \
      | grep -v '^$' | tr '\n' ' ' | sed -E 's/ +$//'
    ;;
  cancel)
    stop_recorder; rm -f "$WAV"
    ;;
  *) echo "usage: dictate.sh start|stop|cancel" >&2; exit 1 ;;
esac
