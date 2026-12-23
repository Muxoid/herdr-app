#!/bin/bash
# Runs on the computer that has the game. play.sh sends it over SSH; nothing is installed there.
#   host.sh start DIR   start (or find) the game's stream; prints "PORT PASSWORD ROOT"
#   host.sh stop DIR    end it
# The game gets its own invisible 1920x1080 KDE screen, so the real desktop can be locked or in use.
# KDE's RDP server shows that screen on 127.0.0.1 only: the way in is the SSH tunnel.
set -u
action=$1 dir=$2
fail() { echo "$*" >&2; exit 1; }

root=$(cd "$dir" 2>/dev/null && pwd -P) || fail "No such folder: $dir"
while [ ! -f "$root/project.godot" ]; do
  [ "$root" = / ] && fail "No Godot project in $dir"
  root=$(dirname "$root")
done
id=$(printf %s "$root" | sha256sum | cut -c1-12)
unit=game-stream-$id
state=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/game-stream/$id

if [ "$action" = stop ]; then
  systemctl --user stop "$unit" 2>/dev/null
  rm -rf "$state"
  exit 0
fi

listening() { ss -ltnH "sport = :$1" | grep -q .; }

if systemctl --user -q is-active "$unit" && [ -f "$state/info" ]; then
  read -r port pass < "$state/info"
  listening "$port" && { echo "$port $pass $root"; exit 0; }
fi
systemctl --user stop "$unit" 2>/dev/null

for c in krdpserver kwin_wayland godot dbus-run-session openssl; do
  command -v $c >/dev/null || fail "$c is not installed on $(uname -n)"
done
umask 077
rm -rf "$state"; mkdir -p "$state"
[ -d "$root/.godot/imported" ] || timeout 300 godot --headless --path "$root" --import >"$state/import.log" 2>&1

port=$((20000 + RANDOM % 12000))
while listening "$port"; do port=$((port + 1)); done
pass=$(openssl rand -hex 16)
echo "$port $pass" > "$state/info"
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=game-stream \
  -keyout "$state/key.pem" -out "$state/cert.pem" 2>/dev/null || fail "Could not make a certificate"

# A private bus that starts no services, so the desktop's own are left alone.
cat > "$state/bus.conf" <<'B'
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig><type>session</type><listen>unix:tmpdir=/tmp</listen><auth>EXTERNAL</auth>
<policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>
B
# KWin's own settings: the game fills the screen, without a title bar.
mkdir -p "$state/config"
cat > "$state/config/kwinrulesrc" <<'R'
[General]
count=1
rules=game

[game]
Description=Fill the screen
types=1
noborder=true
noborderrule=2
fullscreen=true
fullscreenrule=2
R
cat > "$state/inner.sh" <<'I'
#!/bin/bash
read -r port pass < "$STATE/info"
if [ -n "$CONFIG" ]; then export XDG_CONFIG_HOME=$CONFIG; else unset XDG_CONFIG_HOME; fi
QT_FORCE_STDERR_LOGGING=1 QT_QPA_PLATFORM=wayland krdpserver --plasma -u game -p "$pass" \
  --address 127.0.0.1 --port "$port" --certificate "$STATE/cert.pem" --certificate-key "$STATE/key.pem" &
godot --display-driver wayland --path "$ROOT" --fullscreen
kill %1
I
chmod +x "$state/inner.sh"

systemd-run --user -q --collect --unit="$unit" -p RuntimeMaxSec=12h -p TimeoutStopSec=5 \
  -p StandardOutput="file:$state/log" -p StandardError="file:$state/log" \
  -E STATE="$state" -E ROOT="$root" \
  -E CONFIG="${XDG_CONFIG_HOME:-}" -E XDG_CONFIG_HOME="$state/config" -E KWIN_WAYLAND_NO_PERMISSION_CHECKS=1 \
  -E XDG_CURRENT_DESKTOP=KDE -E XDG_SESSION_TYPE=wayland \
  env -u DISPLAY -u WAYLAND_DISPLAY -u QT_QPA_PLATFORM \
  dbus-run-session --config-file="$state/bus.conf" \
  kwin_wayland --virtual --width 1920 --height 1080 --no-lockscreen \
  --socket "$unit" --exit-with-session "$state/inner.sh" || fail "Could not start the stream"

for _ in $(seq 80); do
  listening "$port" && { echo "$port $pass $root"; exit 0; }
  systemctl --user -q is-active "$unit" || break
  sleep .25
done
tail -5 "$state/log" >&2
systemctl --user stop "$unit" 2>/dev/null
fail "The stream did not start"
