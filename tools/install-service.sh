#!/usr/bin/env bash
# Installs the service as a per-user background service and starts it: a systemd user unit
# on Linux (~/.config/systemd/user) or a launchd agent on macOS (~/Library/LaunchAgents).
#
#   tools/install-service.sh            install or update the service, then restart it
#   tools/install-service.sh --remove   stop and remove the service
#
# The script writes the service file from scratch for this machine, because the paths to
# node, the project, and claude differ between machines. If the board is connected over USB
# (Linux only), the service connects to it; otherwise, the screen is available only in the
# browser at http://127.0.0.1:47821/, and the port that the board uses over Wi-Fi stays closed.
# The service can open the board's USB serial port only if the user is in the group that
# owns the port (uucp on Arch Linux, dialout on Debian and Ubuntu) and has logged in again
# since being added to it.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
mode=${1:-install}
case "$mode" in
  install | --remove) ;;
  *) echo "Usage: $0 [--remove]" >&2; exit 2 ;;
esac

config="$HOME/.config/claude-monitor/config.json"
unit="$HOME/.config/systemd/user/claude-monitor.service"
label=local.claude-monitor
plist="$HOME/Library/LaunchAgents/$label.plist"
mac_log="$HOME/Library/Logs/claude-monitor.log"

# Writes a key to the service config if the key is missing or empty. The value is JSON.
set_config() {
  KEY="$1" VALUE="$2" FILE="$config" "$node_bin" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const { KEY: key, VALUE: value, FILE: file } = process.env;
    let c = {};
    try { c = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
    if (c[key] === undefined || c[key] === "") {
      c[key] = JSON.parse(value);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
      console.log(`Service config: ${key} = ${value}`);
    }'
}

# Finds a node binary that keeps working after the terminal closes. fnm puts node on the PATH
# through a temporary directory, so use the fnm alias "default" or, if there is none, the real
# directory of the current version.
find_node() {
  local bin dir found=""
  bin=$(command -v node) || { echo "Node.js 24 or later is required (the nodejs package, brew install node, fnm, or nodejs.org)." >&2; exit 1; }
  if [[ "$bin" == *fnm_multishells* ]]; then
    for dir in "${FNM_DIR:-}" "$HOME/.local/share/fnm" "$HOME/Library/Application Support/fnm" "$HOME/.fnm"; do
      if [[ -n "$dir" && -x "$dir/aliases/default/bin/node" ]]; then
        bin="$dir/aliases/default/bin/node"
        found=1
        break
      fi
    done
    [[ -n "$found" ]] || bin=$("$bin" -p 'require("node:fs").realpathSync(process.execPath)')
  fi
  if ! "$bin" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)'; then
    echo "Node.js 24 or later is required, but $bin is $("$bin" -v)." >&2
    exit 1
  fi
  echo "$bin"
}

# PATH for the service: launchd and systemd provide only the system directories, but the
# service needs node and claude.
service_path() {
  local dirs claude_bin
  dirs=$(dirname "$node_bin")
  claude_bin=$(command -v claude || true)
  if [[ -z "$claude_bin" ]]; then
    echo "The claude command was not found. Without it, the service cannot get usage limits or verify the session list." >&2
    echo "Install the Claude Code CLI and run the script again; the screen will still work without it." >&2
  elif [[ "$claude_bin" != *fnm_multishells* ]]; then
    dirs="$dirs:$(dirname "$claude_bin")"
  fi
  echo "$dirs:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
}

wait_health() {
  for _ in $(seq 50); do
    curl -s -m 1 -o /dev/null http://127.0.0.1:47821/health && return 0
    sleep 0.2
  done
  return 1
}

# --- Linux: systemd ----------------------------------------------------------

systemd_active() { systemctl --user is-active --quiet claude-monitor.service; }

install_systemd() {
  local board
  # Board on USB: save its serial port in the config unless one is already set.
  # No board: do not open the port that the board uses over Wi-Fi.
  board=$(ls /dev/serial/by-id/usb-Espressif_USB_JTAG* 2>/dev/null | head -1 || true)
  if [[ -n "$board" ]]; then
    set_config serialPort "\"$board\""
  else
    set_config boardPort 0
  fi

  mkdir -p "$(dirname "$unit")"
  rm -f "$unit" # remove any existing file first, so that writing never follows an old symlink
  NODE_BIN="$node_bin" SERVICE_DIR="$root/service" SERVICE_PATH="$(service_path)" UNIT="$unit" "$node_bin" -e '
    const fs = require("node:fs");
    const e = process.env;
    // In systemd unit files, % starts a specifier, and backslash escapes apply inside quotes.
    const raw = (s) => String(s).replace(/%/g, "%%");
    const quoted = (s) => `"${raw(s).replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
    fs.writeFileSync(e.UNIT, `# Generated by tools/install-service.sh for this machine. Do not edit; run the script again instead.
[Unit]
Description=claude-monitor: Claude Code sessions on the board screen and in the browser

[Service]
Type=simple
WorkingDirectory=${raw(e.SERVICE_DIR)}
ExecStart=${quoted(e.NODE_BIN)} src/main.js
Environment=${quoted(`PATH=${e.SERVICE_PATH}`)}
Restart=always
RestartSec=3
# Logs: journalctl --user -u claude-monitor
SyslogIdentifier=claude-monitor

[Install]
WantedBy=default.target
`);'
  systemctl --user daemon-reload
  systemctl --user enable claude-monitor.service
  systemctl --user restart claude-monitor.service
  wait_health || echo "The service is not responding. Check its log: journalctl --user -u claude-monitor -n 30" >&2
  systemctl --user --no-pager status claude-monitor.service | head -5

  # systemd user services run only while the user is logged in. On a server accessed over SSH,
  # the service stops when the last session ends, unless lingering is enabled.
  if [[ "${XDG_SESSION_TYPE:-tty}" == tty && "$(loginctl show-user "$USER" --property=Linger --value 2>/dev/null || true)" == no ]]; then
    echo "It looks like you are logged in over SSH. To keep the service running without an open session, run:"
    echo "  sudo loginctl enable-linger $USER"
  fi
}

remove_systemd() {
  systemctl --user disable --now claude-monitor.service 2>/dev/null || true
  rm -f "$unit"
  systemctl --user daemon-reload
}

# --- macOS: launchd ----------------------------------------------------------

launchd_active() { launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1; }

launchd_stop() {
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  for _ in $(seq 25); do
    launchd_active || return 0
    sleep 0.2
  done
}

install_launchd() {
  # No board: do not open the board port, or macOS will ask whether to accept incoming connections.
  set_config boardPort 0

  mkdir -p "$(dirname "$plist")" "$(dirname "$mac_log")"
  LABEL="$label" NODE_BIN="$node_bin" SERVICE_DIR="$root/service" SERVICE_PATH="$(service_path)" LOG="$mac_log" PLIST="$plist" "$node_bin" -e '
    const fs = require("node:fs");
    const e = process.env;
    const str = (s) => `<string>${String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</string>`;
    fs.writeFileSync(e.PLIST, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(e.LABEL)}
  <key>ProgramArguments</key>
  <array>${str(e.NODE_BIN)}${str("src/main.js")}</array>
  <key>WorkingDirectory</key>${str(e.SERVICE_DIR)}
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>${str(e.SERVICE_PATH)}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>StandardOutPath</key>${str(e.LOG)}
  <key>StandardErrorPath</key>${str(e.LOG)}
</dict>
</plist>
`);'
  launchd_stop
  launchctl bootstrap "gui/$(id -u)" "$plist"
  if wait_health; then
    echo "Service $label started. Log: $mac_log"
  else
    echo "The service is not responding. Check its log: tail -n 30 \"$mac_log\"" >&2
    exit 1
  fi
}

remove_launchd() {
  launchd_stop
  rm -f "$plist"
}

# --- Common ------------------------------------------------------------------

os=$(uname -s)
case "$os" in
  Linux | Darwin) ;;
  *) echo "This script can install the service only on Linux (systemd) and macOS (launchd), not on $os." >&2; exit 1 ;;
esac

if [[ "$mode" == --remove ]]; then
  if [[ "$os" == Darwin ]]; then remove_launchd; else remove_systemd; fi
  echo "The service has been stopped and removed. Its settings remain in ~/.config/claude-monitor;"
  echo "to remove the Claude Code hooks, run tools/install-hooks.sh --remove."
  exit 0
fi

if [[ "$os" == Darwin ]]; then
  case "$root" in
    "$HOME/Documents"/* | "$HOME/Desktop"/* | "$HOME/Downloads"/*)
      echo "The project is in $root, but macOS does not let launchd services read Documents, Desktop, or Downloads." >&2
      echo "Move it elsewhere, for example to ~/projects/claude-monitor, and run the script again." >&2
      exit 1 ;;
  esac
fi

node_bin=$(find_node)

# A second instance cannot bind the ports, so a manually started instance must be stopped first.
if [[ "$os" == Darwin ]]; then active=launchd_active; else active=systemd_active; fi
if ! $active && curl -s -m 2 -o /dev/null http://127.0.0.1:47821/health; then
  echo "Port 47821 is already in use by a manually started instance of the service. Stop it and run the script again." >&2
  exit 1
fi

# --omit=optional keeps the Agent SDK from installing its own copy of Claude Code; the service
# uses the installed one.
(cd "$root/service" && PATH="$(dirname "$node_bin"):$PATH" npm ci --omit=dev --omit=optional --no-audit --no-fund)

if [[ "$os" == Darwin ]]; then install_launchd; else install_systemd; fi
echo "Open the screen in a browser: http://127.0.0.1:47821/"
