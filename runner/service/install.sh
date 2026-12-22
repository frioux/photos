#!/bin/sh
# Installs the photos runner as a launchd user agent, so it starts at login and is
# restarted if it stops. Run it again after moving the repository; after
# rebuilding the binary, `service/install.sh restart` is enough.
#
#   service/install.sh            install (or reinstall) and start
#   service/install.sh restart    restart the running service
#   service/install.sh remove     stop it and remove the agent
set -eu
label=co.frew.photos-runner
dir=$(cd "$(dirname "$0")/.." && pwd)
plist="$HOME/Library/LaunchAgents/$label.plist"
log="$HOME/Library/Logs/photos-runner.log"
conf="${XDG_CONFIG_HOME:-$HOME/.config}/photos/env"
domain="gui/$(id -u)"

case "${1:-install}" in
restart)
	launchctl kickstart -k "$domain/$label"
	echo "restarted $label; log: $log"
	exit
	;;
remove)
	launchctl bootout "$domain/$label" 2>/dev/null || true
	rm -f "$plist"
	echo "removed $label"
	exit
	;;
install) ;;
*)
	echo "usage: $0 [install|restart|remove]" >&2
	exit 2
	;;
esac

[ -x "$dir/runner" ] || { echo "no binary at $dir/runner; run: go build -o runner ." >&2; exit 1; }

if [ ! -f "$conf" ]; then
	mkdir -p "$(dirname "$conf")"
	cat > "$conf" <<'ENV'
# Environment for the photos runner service (read by service/run.sh).
# Lines are KEY=value, as for a shell; keep this file to yourself.

# The Worker, and its RUNNER_TOKEN secret.
#PHOTOS_CLOUD=https://photos.frew.co
#PHOTOS_RUNNER_TOKEN=...

# Flags for `runner run`, split on spaces. Examples:
#PHOTOS_RUNNER_FLAGS="-kinds render,faces,embed,reassign -faces buffalo_l -workers 3"
ENV
	chmod 600 "$conf"
	echo "wrote $conf; fill in PHOTOS_CLOUD and PHOTOS_RUNNER_TOKEN"
fi

mkdir -p "$(dirname "$plist")" "$(dirname "$log")"
cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array><string>$dir/service/run.sh</string></array>
  <key>WorkingDirectory</key><string>$dir</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ExitTimeOut</key><integer>90</integer>
  <key>StandardOutPath</key><string>$log</string>
  <key>StandardErrorPath</key><string>$log</string>
</dict></plist>
PLIST

launchctl bootout "$domain/$label" 2>/dev/null || true
launchctl bootstrap "$domain" "$plist"
echo "installed $label from $dir; log: $log"
