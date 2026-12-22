#!/usr/bin/env bash
# Configures the board's Wi-Fi. The board must be connected over USB, and the service
# must be running.
#   tools/provision-wifi.sh                        prompt for the Wi-Fi password (input hidden)
#   tools/provision-wifi.sh --from-networkmanager  take the password from NetworkManager
#   tools/provision-wifi.sh --status               only show the board's settings
# The password goes to the service through curl's stdin and from there over USB to the
# board's NVS; it never appears in files, in the log, or on a command line.
set -euo pipefail

service=${CLAUDE_MONITOR_URL:-http://127.0.0.1:47821}
config="${CLAUDE_MONITOR_CONFIG_DIR:-$HOME/.config/claude-monitor}/config.json"

post() {
  curl -sS -m 10 -X POST -H 'Content-Type: application/json' --data-binary @- "$service/board/config"
  echo
}

if [[ "${1:-}" == "--status" ]]; then
  echo '{"query":true}' | post
  exit
fi

connection=$(nmcli -t -f NAME,TYPE connection show --active 2>/dev/null | awk -F: '$2=="802-11-wireless"{print $1; exit}')
ssid_default=""
if [[ -n "$connection" ]]; then
  ssid_default=$(nmcli -t -g 802-11-wireless.ssid connection show "$connection" 2>/dev/null || true)
fi
read -r -p "Wi-Fi network [$ssid_default]: " ssid
ssid=${ssid:-$ssid_default}

if [[ "${1:-}" == "--from-networkmanager" ]]; then
  password=$(nmcli -s -g 802-11-wireless-security.psk connection show "${connection:-$ssid}")
else
  read -r -s -p "Wi-Fi password (input hidden): " password
  echo
fi

host_default="$(hostname).local"
read -r -p "Service address [$host_default]: " host
host=${host:-$host_default}

SSID="$ssid" PASSWORD="$password" HOST="$host" node -e '
  const fs = require("fs");
  const saved = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  process.stdout.write(JSON.stringify({
    ssid: process.env.SSID,
    password: process.env.PASSWORD,
    host: process.env.HOST,
    port: saved.boardPort ?? 47822,
    token: saved.token,
  }));
' "$config" | post
unset password
