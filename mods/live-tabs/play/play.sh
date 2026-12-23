#!/bin/bash
# play.sh TARGET DIR: play the Godot project at DIR on another computer (TARGET: user@host) in a window here.
# With an empty TARGET, DIR is on this computer and the game just runs here.
# Returns once the game is up; the window carries on by itself.
# Picture, mouse and keyboard all go through one SSH tunnel. Closing the window ends the game there.
# If the connection drops, the game stays open there: run this again to get back to it.
set -u
target=$1 dir=$2
here=$(dirname "$(readlink -f "$0")")
ssh=(ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=5 -o ServerAliveCountMax=4)
fail() {
  echo "$*" >&2
  [ -n "${PLAY_VIEW:-}" ] && zenity --notification --text="Play: $*" 2>/dev/null
  exit 1
}
host() { "${ssh[@]}" "$target" "bash -s -- $1 $(printf %q "$dir")" < "$here/host.sh"; }

run=${XDG_RUNTIME_DIR:-/tmp}/herdr-play
mkdir -p -m 700 "$run"

if [ -z "$target" ]; then
  root=$dir
  while [ ! -f "$root/project.godot" ]; do
    [ "$root" = / ] || [ -z "$root" ] && fail "No Godot project in $dir"
    root=$(dirname "$root")
  done
  if command -v godot >/dev/null; then godot=(godot); else godot=(flatpak run org.godotengine.Godot); fi
  setsid -f "${godot[@]}" --path "$root" > "$run/local.log" 2>&1 < /dev/null
  exit 0
fi

if command -v xfreerdp3 >/dev/null; then viewer=(xfreerdp3)
elif flatpak info com.freerdp.FreeRDP >/dev/null 2>&1; then viewer=(flatpak run --command=xfreerdp com.freerdp.FreeRDP)
else fail "No viewer: flatpak install --user flathub com.freerdp.FreeRDP"; fi

if [ -z "${PLAY_VIEW:-}" ]; then
  # One window per game: the lock lasts as long as the window.
  exec 9> "$run/$(printf %s "$target:$dir" | sha256sum | cut -c1-12).lock"
  flock -n 9 || fail "This game is already open"
  PLAY_VIEW=$(host start) || exit 1
  export PLAY_VIEW
  setsid -f "$0" "$target" "$dir" > "$run/play.log" 2>&1 < /dev/null
  exit 0
fi
read -r rport pass root <<< "$PLAY_VIEW"
lport=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
"${ssh[@]}" -N -o ExitOnForwardFailure=yes -L "127.0.0.1:$lport:127.0.0.1:$rport" "$target" 9>&- &
tunnel=$!
trap 'kill $tunnel 2>/dev/null' EXIT
for _ in $(seq 100); do
  ss -ltnH "sport = :$lport" | grep -q . && break
  kill -0 $tunnel 2>/dev/null || fail "The SSH tunnel did not open"
  sleep .1
done

# Arguments go in on stdin, which keeps the password out of the process list.
printf '%s\n' "/v:127.0.0.1:$lport" /u:game "/p:$pass" /cert:ignore /gfx:AVC420 /network:auto \
  /size:1920x1080 /smart-sizing "/t:$(basename "$root")" |
  "${viewer[@]}" /args-from:stdin
code=$?
kill -0 $tunnel 2>/dev/null || fail "The connection dropped. The game is still open there: press Play to go back."
host stop
# 0-12: the window was closed or the session ended; higher ones are real failures.
[ $code -le 12 ] || fail "The viewer stopped with an error ($code)"
