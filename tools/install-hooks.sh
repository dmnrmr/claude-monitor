#!/usr/bin/env bash
# Installs the monitor's hooks and status line for all Claude Code sessions by adding
# them to ~/.claude/settings.json.
#
#   tools/install-hooks.sh            add the hooks and the status line
#   tools/install-hooks.sh --remove   remove what this script added
#
# Before changing settings.json, the script saves a copy of it in the same directory. It
# leaves other hooks and status lines alone: if a status line is already configured, the
# script keeps it and says so.
set -euo pipefail

mode=${1:-install}
case "$mode" in
  install | --remove) ;;
  *) echo "Usage: $0 [--remove]" >&2; exit 2 ;;
esac

MODE="$mode" node <<'EOF'
const fs = require('node:fs');
const path = require('node:path');

const SERVICE = 'http://127.0.0.1:47821';
const HOOK = `curl -s -m 1 -o /dev/null -H 'Content-Type: application/json' --data-binary @- ${SERVICE}/hook || true`;
const STATUS = `curl -s -m 1 -H 'Content-Type: application/json' --data-binary @- ${SERVICE}/statusline || true`;
// The events that the service listens to, each with a matcher where one is needed.
const EVENTS = [
  ['SessionStart'], ['UserPromptSubmit'], ['PreToolUse', 'AskUserQuestion|ExitPlanMode'],
  ['PermissionRequest'], ['PermissionDenied'], ['PostToolUse'], ['PostToolUseFailure'],
  ['Notification'], ['Stop'], ['StopFailure'], ['Interrupt'], ['SessionEnd'],
];
const ours = (h) => typeof h?.command === 'string' && h.command.includes(`${SERVICE}/`);

/** Removes our hooks, then any groups and events that are left empty. */
function strip(settings) {
  for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
    const kept = [];
    for (const g of groups) {
      const hooks = (g.hooks ?? []).filter((h) => !ours(h));
      if (hooks.length) kept.push({ ...g, hooks });
    }
    if (kept.length) settings.hooks[event] = kept;
    else delete settings.hooks[event];
  }
  if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
}

function save(file, settings) {
  const backup = `${file}.bak-claude-monitor-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.copyFileSync(file, backup);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, { mode: fs.statSync(file).mode & 0o777 });
  fs.renameSync(tmp, file);
  console.log(`${file}: updated; the previous version is saved as ${backup}`);
}

const globalFile = path.join(process.env.HOME, '.claude', 'settings.json');
const settings = JSON.parse(fs.readFileSync(globalFile, 'utf8'));
strip(settings);

if (process.env.MODE === '--remove') {
  if (settings.statusLine?.command === STATUS) delete settings.statusLine;
  save(globalFile, settings);
  console.log('Removed the monitor hooks and status line. New Claude Code sessions will pick up the change.');
  process.exit(0);
}

settings.hooks ??= {};
for (const [event, matcher] of EVENTS) {
  settings.hooks[event] ??= [];
  settings.hooks[event].push({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: HOOK, async: true }] });
}
if (!settings.statusLine) {
  settings.statusLine = { type: 'command', command: STATUS };
} else if (settings.statusLine.command !== STATUS) {
  console.log('A status line is already configured and was left unchanged. Without the monitor status line, usage limits will come from the fallback source (/usage).');
}
save(globalFile, settings);
console.log('Done. New Claude Code sessions will send events to the monitor; sessions that are already open will pick up the settings on their own or after a restart.');
EOF
