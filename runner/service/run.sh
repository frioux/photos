#!/bin/sh
# Runs the runner the way the launchd agent wants it: from the runner directory, with the
# Homebrew tools on the PATH, and with whatever ~/.config/photos/env sets, which is where
# PHOTOS_CLOUD, PHOTOS_RUNNER_TOKEN and any flags (PHOTOS_RUNNER_FLAGS) belong. launchd
# starts nothing from a login shell, so none of the shell's environment is here unless this
# script puts it here.
set -eu
dir=$(cd "$(dirname "$0")/.." && pwd)
cd "$dir"
PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export PATH
env="${XDG_CONFIG_HOME:-$HOME/.config}/photos/env"
if [ -f "$env" ]; then
	set -a
	. "$env"
	set +a
fi
# shellcheck disable=SC2086 # PHOTOS_RUNNER_FLAGS is meant to be split into flags.
exec "$dir/runner" run ${PHOTOS_RUNNER_FLAGS:-} "$@"
