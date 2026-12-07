#!/bin/sh
# Builds the runner on the Linux GPU machine and installs it as a systemd user unit, from the Mac.
# Idempotent. This is the bootstrap and the manual path: once the unit runs with -self-update, deploying the
# Worker (npm run deploy in cloud/) is enough, and the machine builds and installs the same thing itself
# (internal/selfupdate). The binary is stamped with the same source id (cloud/scripts/runner-source.mjs --id).
#
#   service/deploy-linux.sh [user@host]     (default $PHOTOS_LINUX_HOST or frew@nobara-pc)
#
# 1. service/linux-setup.sh runs on the machine: Go, ONNX Runtime GPU and CUDA libraries under
#    ~/photos-runner (nothing outside it, no root).
# 2. The source is rsynced to ~/photos-runner/src and built there (cgo, glibc). A Mac cross-build
#    would need a glibc cross-compiler, so the machine builds its own.
# 3. ~/.config/photos/env is copied from this Mac only if the machine has none (PHOTOS_ENV_SYNC=1
#    overwrites it). Its contents are never printed.
# 4. The unit is installed and daemon-reloaded. It is never enabled or started here; a unit that is
#    already running is restarted so it picks up the new binary.
set -eu
host=${1:-${PHOTOS_LINUX_HOST:-frew@nobara-pc}}
dir=$(cd "$(dirname "$0")/.." && pwd)
ssh="ssh -o BatchMode=yes"
# The id of the source the Worker carries; without node it is empty, and the binary never updates itself.
id=$(node "$dir/../cloud/scripts/runner-source.mjs" --id || true)
[ -n "$id" ] || echo "no source id (node missing?): the binary will not update itself" >&2

$ssh "$host" 'sh -s' < "$dir/service/linux-setup.sh"

rsync -a --delete -e "$ssh" \
	--exclude /runner --exclude /data --exclude /models --exclude /out --exclude '*.onnx' --exclude '*.gguf' \
	"$dir/" "$host:photos-runner/src/"

$ssh "$host" "id='$id'"'
set -eu
root=$HOME/photos-runner
export PATH="$root/go/bin:$PATH" GOPATH="$root/gopath" GOCACHE="$root/gocache" GOTOOLCHAIN=local CGO_ENABLED=1
cd "$root/src"
go build -ldflags "-X main.sourceID=$id" -o "$root/runner.new" .
mv "$root/runner.new" "$root/runner"
"$root/runner" models >/dev/null
echo "built $root/runner ($(du -h "$root/runner" | cut -f1))"'

conf=${XDG_CONFIG_HOME:-$HOME/.config}/photos/env
if [ "${PHOTOS_ENV_SYNC:-}" = 1 ] || ! $ssh "$host" 'test -f ~/.config/photos/env'; then
	[ -f "$conf" ] || { echo "no $conf to copy" >&2; exit 1; }
	$ssh "$host" 'umask 077; mkdir -p ~/.config/photos; cat > ~/.config/photos/env.new; chmod 600 ~/.config/photos/env.new; mv ~/.config/photos/env.new ~/.config/photos/env' < "$conf"
	echo "copied env file"
fi

$ssh "$host" 'mkdir -p ~/.config/systemd/user; cat > ~/.config/systemd/user/photos-runner.service' < "$dir/service/photos-runner.service"
$ssh "$host" 'systemctl --user daemon-reload
if systemctl --user is-active --quiet photos-runner; then systemctl --user restart photos-runner; echo restarted; fi
systemctl --user status photos-runner --no-pager | head -4 || true'
