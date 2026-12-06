#!/usr/bin/env bash
# Load the packaged extension in an isolated, software-rendered GNOME Shell.
set -euo pipefail
candidate=$(realpath "$1")
mode=${2:-user}
test_sources=$(cd "$(dirname "$0")" && pwd)
runtime_root=$(mktemp -d)
cleanup() {
    # A session helper can finish an XDG write just after its bus closes.
    for _ in 1 2 3; do
        rm -rf -- "$runtime_root" 2>/dev/null && return
        sleep 0.1
    done
    rm -rf -- "$runtime_root"
}
trap cleanup EXIT
extensions="$runtime_root/data/gnome-shell/extensions"
mkdir -p "$extensions/candidate" "$runtime_root/config" "$runtime_root/cache" "$runtime_root/state" "$runtime_root/Desktop"
mkdir -m 0700 "$runtime_root/run"
if [ -d "$candidate" ]; then
    cp -r "$candidate/." "$extensions/candidate/"
else
    unzip -q "$candidate" -d "$extensions/candidate"
fi
uuid=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["uuid"])' "$extensions/candidate/metadata.json")
mv "$extensions/candidate" "$extensions/$uuid"
probe="$extensions/runtime-probe@extensions.test"
mkdir -p "$probe"
cp "$test_sources/runtime-probe.js" "$probe/extension.js"
cp "$test_sources/exercise.js" "$probe/exercise.js"
cp "$test_sources/game-client.js" "$probe/game-client.js"
printf '%s\n' '{"uuid":"runtime-probe@extensions.test","name":"Runtime acceptance probe","description":"Disposable CI probe","shell-version":["50"],"session-modes":["user","unlock-dialog"]}' > "$probe/metadata.json"
for role in trigger gate; do
    peer="$extensions/reload-$role@extensions.test"
    mkdir -p "$peer"
    cp "$test_sources/reload-peer.js" "$peer/extension.js"
    printf '{"uuid":"reload-%s@extensions.test","name":"Reload test peer","description":"Disposable CI peer","shell-version":["50"]}\n' "$role" > "$peer/metadata.json"
done
log="$runtime_root/shell.log"

# Only the child session gets a disposable home and XDG directories.
# shellcheck disable=SC2016
env HOME="$runtime_root" XDG_CONFIG_HOME="$runtime_root/config" \
    XDG_DATA_HOME="$runtime_root/data" XDG_CACHE_HOME="$runtime_root/cache" \
    XDG_STATE_HOME="$runtime_root/state" XDG_RUNTIME_DIR="$runtime_root/run" \
    XDG_CURRENT_DESKTOP=GNOME LIBGL_ALWAYS_SOFTWARE=1 RUNTIME_EXTENSION_UUID="$uuid" RUNTIME_SHELL_MODE="$mode" \
    dbus-run-session -- bash -c '
        set -eu
        if [ -f "$2" ]; then
            # Use the real GNOME zip installer, including schema compilation.
            gnome-extensions install --force "$2"
        fi
        gsettings set org.gnome.shell welcome-dialog-last-shown-version "999"
        gsettings set org.gnome.desktop.interface enable-animations false
        # The observer enables the test extensions in order after startup.
        gsettings set org.gnome.shell enabled-extensions "[\"runtime-probe@extensions.test\"]"
        monitors=(--virtual-monitor 1280x800@144)
        if [[ "$RUNTIME_SHELL_MODE" == ubuntu ]]; then
            monitors+=(--virtual-monitor 1024x768)
        fi
        # Let the test toggle enable-animations on a software renderer.
        gnome-shell --mode="$RUNTIME_SHELL_MODE" --headless --force-animations --wayland --wayland-display=workspace-bar-test "${monitors[@]}" > "$1" 2>&1 &
        shell_pid=$!
        trap '\''kill "$shell_pid" 2>/dev/null || true; wait "$shell_pid" 2>/dev/null || true'\'' EXIT
        for _ in $(seq 90); do
            grep -q "RUNTIME-ACCEPTANCE done" "$1" && break
            kill -0 "$shell_pid" 2>/dev/null || break
            sleep 1
        done
    ' bash "$log" "$candidate"
cat "$log"
if grep -E 'JS ERROR:|Gjs-CRITICAL|Extension workspace-bar@[^ ]+:|RUNTIME-ACCEPTANCE result: fail' "$log"; then
    exit 1
fi
test "$(grep -c 'RUNTIME-ACCEPTANCE result: pass' "$log")" -eq 1
grep -q '^.*RUNTIME-ACCEPTANCE result: pass$' "$log"
grep -q '^.*RUNTIME-ACCEPTANCE done$' "$log"
