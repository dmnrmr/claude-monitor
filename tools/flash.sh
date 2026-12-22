#!/usr/bin/env bash
# Flashes the board over USB. Runs idf.py flash by default, or the idf.py commands you pass:
#   tools/flash.sh flash monitor
# During flashing, the service releases the board's serial port so that it does not
# interfere with esptool.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
port=${PORT:-$(ls /dev/serial/by-id/usb-Espressif_USB_JTAG* 2>/dev/null | head -1)}
if [[ -z "$port" ]]; then
  echo "Board not found in /dev/serial/by-id" >&2
  exit 1
fi

service=${CLAUDE_MONITOR_URL:-http://127.0.0.1:47821}
post() { curl -s -m 2 -o /dev/null -X POST -H 'Content-Type: application/json' --data "$2" "$service$1" || true; }
post /serial/release '{"seconds":300}'
trap 'post /serial/resume "{}"' EXIT
sleep 0.5

export IDF_PATH=${IDF_PATH:-$HOME/esp/esp-idf-v5.5.7}
# shellcheck disable=SC1091
. "$IDF_PATH/export.sh" > /dev/null
cd "$root/firmware"
cmd=(idf.py -p "$port" "${@:-flash}")
if [[ -w "$port" ]]; then
  "${cmd[@]}"
else
  # Membership in the group that owns the serial port (uucp on Arch Linux, dialout on Debian
  # and Ubuntu) has not taken effect in this session yet, so run the command with that group.
  # stat -L follows the /dev/serial/by-id symlink to the device node.
  printf '%q ' "${cmd[@]}" | newgrp "$(stat -L -c %G "$port")"
fi
