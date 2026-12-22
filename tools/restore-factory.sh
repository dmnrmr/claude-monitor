#!/usr/bin/env bash
# Restores the board's factory firmware from a full 16 MB flash dump in backup/.
# Checks the dump's SHA-256 checksum before writing; esptool then verifies the written data itself.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
image="$root/backup/JC3248W535-factory-16MB.bin"
port=${PORT:-$(ls /dev/serial/by-id/usb-Espressif_USB_JTAG* 2>/dev/null | head -1)}
[[ -n "$port" ]] || { echo "Board not found in /dev/serial/by-id" >&2; exit 1; }

(cd "$root/backup" && sha256sum -c "$(basename "$image").sha256")
read -r -p "Erase the current firmware and write the factory image? [yes/no] " answer
[[ "$answer" == "yes" ]] || { echo "Canceled"; exit 1; }

service=${CLAUDE_MONITOR_URL:-http://127.0.0.1:47821}
curl -s -m 2 -o /dev/null -X POST -H 'Content-Type: application/json' --data '{"seconds":300}' "$service/serial/release" || true
sleep 0.5

cmd=("$root/.venv/bin/esptool" --chip esp32s3 --port "$port" write-flash --flash-mode keep --flash-size keep 0x0 "$image")
if [[ -w "$port" ]]; then
  "${cmd[@]}"
else
  printf '%q ' "${cmd[@]}" | newgrp "$(stat -L -c %G "$port")"
fi
