// Service settings: defaults, the file ~/.config/claude-monitor/config.json and environment variables.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = os.homedir();
const env = process.env;

export const CONFIG_DIR = env.CLAUDE_MONITOR_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'claude-monitor');
export const STATE_DIR = env.CLAUDE_MONITOR_STATE_DIR || path.join(env.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'claude-monitor');

const DEFAULTS = {
  /** Port for hooks, the status line and the web screen; listens on 127.0.0.1 only. */
  localPort: 47821,
  /** Port for the board over Wi-Fi; open to the network, token required. 0 keeps it closed, for machines without a board. */
  boardPort: 47822,
  boardHost: '0.0.0.0',
  /** The board's serial port for a USB link, for example /dev/serial/by-id/usb-Espressif_…-if00. */
  serialPort: '',
  agentsPollMs: 10_000,
  claudeBin: 'claude',
  /** The /usage report through the Agent SDK: the Fable limit, and the other limits when the status line is silent. */
  usageFallback: true,
  /** Ask for the report when the other limits have not been updated for this long, and at least this often for the Fable limit. */
  usageStaleMs: 4 * 60_000,
  usageCheckMs: 60_000,
};

/** @param {string | undefined} value */
function num(value) {
  const n = Number(value);
  return value && Number.isFinite(n) ? n : undefined;
}

/**
 * Reads the settings; on the first run creates a token for the board and saves it with mode 0600.
 */
export function loadConfig() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const file = path.join(CONFIG_DIR, 'config.json');
  /** @type {Record<string, any>} */
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
  }
  if (typeof saved.token !== 'string' || saved.token.length < 16) {
    saved.token = crypto.randomBytes(16).toString('hex');
    fs.writeFileSync(file, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 });
  }
  return {
    ...DEFAULTS,
    ...saved,
    localPort: num(env.CLAUDE_MONITOR_LOCAL_PORT) ?? saved.localPort ?? DEFAULTS.localPort,
    boardPort: num(env.CLAUDE_MONITOR_BOARD_PORT) ?? saved.boardPort ?? DEFAULTS.boardPort,
    serialPort: env.CLAUDE_MONITOR_SERIAL ?? saved.serialPort ?? DEFAULTS.serialPort,
    host: os.hostname(),
    configFile: file,
    statePath: path.join(STATE_DIR, 'state.json'),
  };
}
