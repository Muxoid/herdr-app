#!/bin/sh
# Push-to-talk helper for the dictate mod: `start` records the default mic,
# `stop` ends the recording and prints the transcript, `cancel` throws it away.
# Model: $DICTATE_MODEL, else ggml-small.en.bin in ~/.local/share/whisper (ggml-base.en.bin if that is missing).
# The model stays loaded in a local whisper-server (127.0.0.1:$PORT): it starts with the first recording,
# loads while you speak, and quits after $IDLE seconds unused. whisper-cli is the fallback.
# Each transcription adds a line to ~/.local/state/herdr-dictate.log: clip length and the time each step took.
set -u
DIR="${XDG_RUNTIME_DIR:-/tmp}/herdr-dictate"
WAV="$DIR/clip.wav"
PID="$DIR/rec.pid"
W="$HOME/.local/share/whisper"
MODEL="${DICTATE_MODEL:-$W/ggml-small.en.bin}"
[ -n "${DICTATE_MODEL:-}" ] || [ -f "$MODEL" ] || MODEL="$W/ggml-base.en.bin"
LOG="${XDG_STATE_HOME:-$HOME/.local/state}/herdr-dictate.log"
ms() { date +%s%3N; }
PORT="${DICTATE_PORT:-8178}"
IDLE=900
SRV="$DIR/server.pid"
URL="http://127.0.0.1:$PORT"

cores() { # one thread per physical core: hyper-threads make whisper several times slower
  c=$(lscpu -p=core 2>/dev/null | grep -v '^#' | sort -u | wc -l)
  [ "${c:-0}" -gt 0 ] && echo "$c" || echo 4
}

server_up() { [ -f "$SRV" ] && kill -0 "$(cat "$SRV")" 2>/dev/null; }

start_server() {
  touch "$DIR/used"
  server_up && return 0
  BIN=$(command -v whisper-server) || return 0
  [ -f "$MODEL" ] || return 0
  setsid "$BIN" -m "$MODEL" -l en -t "$(cores)" --host 127.0.0.1 --port "$PORT" </dev/null >"$DIR/server.log" 2>&1 &
  echo $! > "$SRV"
  # quit when unused for $IDLE seconds, so the model doesn't hold memory for good
  setsid sh -c 'pid=$1; while sleep 60; do kill -0 "$pid" 2>/dev/null || exit 0
    [ $(( $(date +%s) - $(stat -c %Y "$2") )) -lt '"$IDLE"' ] || { kill "$pid"; exit 0; }; done' sh "$!" "$DIR/used" \
    </dev/null >/dev/null 2>&1 &
}

# The transcript from the server, waiting up to 30 s for it to finish loading; fails if there is none.
via_server() {
  server_up || return 1
  i=0
  while :; do
    out=$(curl -sf --max-time 120 "$URL/inference" -F file=@"$WAV" -F response_format=text -F temperature=0) && break
    i=$((i + 1)); [ $i -lt 60 ] && server_up || return 1
    sleep 0.5
  done
  touch "$DIR/used"
  printf '%s\n' "$out" | sed -E 's/\[[0-9:.]+ --> [0-9:.]+\][[:space:]]*//'
}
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
    start_server
    nohup pw-record --rate 16000 --channels 1 --format s16 "$WAV" </dev/null >/dev/null 2>&1 &
    echo $! > "$PID"
    ;;
  stop)
    trap 'rm -f "$WAV" "$DIR/out.txt"' EXIT
    t0=$(ms)
    stop_recorder
    t1=$(ms)
    [ -s "$WAV" ] || { echo "nothing was recorded" >&2; exit 3; }
    how=server
    if ! via_server > "$DIR/out.txt"; then
      how=cli
      BIN=$(command -v whisper-cli || command -v whisper-cpp || true)
      [ -n "$BIN" ] || { echo "whisper-cli not found: sudo pacman -S whisper-cpp" >&2; exit 4; }
      [ -f "$MODEL" ] || { echo "model missing: $MODEL" >&2; exit 5; }
      "$BIN" -m "$MODEL" -f "$WAV" -l en -nt -np -t "$(cores)" 2>/dev/null > "$DIR/out.txt"
    fi
    t2=$(ms)
    secs=$(( ($(stat -c %s "$WAV") - 44) / 32000 ))
    mkdir -p "$(dirname "$LOG")"
    printf '%s clip %ss, stop recorder %sms, transcribe %sms (%s, %s)\n' "$(date '+%F %T')" "$secs" $((t1 - t0)) $((t2 - t1)) \
      "$how" "$(basename "$MODEL" .bin | sed 's/^ggml-//')" >> "$LOG"
    [ "$(wc -l < "$LOG")" -le 400 ] || { tail -200 "$LOG" > "$LOG.new" && mv "$LOG.new" "$LOG"; }
    sed -E 's/\[[A-Z_ ]+\]//g; s/\([a-z ]+\)//g; s/^[[:space:]]+//; s/[[:space:]]+$//' \
      "$DIR/out.txt" | grep -v '^$' | tr '\n' ' ' | sed -E 's/ +$//'
    ;;
  cancel)
    stop_recorder; rm -f "$WAV"
    ;;
  warm) # load the model now, without recording
    start_server
    ;;
  quit) # stop the server now
    server_up && kill "$(cat "$SRV")"; rm -f "$SRV"
    ;;
  *) echo "usage: dictate.sh start|stop|cancel|warm|quit" >&2; exit 1 ;;
esac
