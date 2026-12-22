#!/usr/bin/env node
// The claude-monitor service: collects the state of Claude Code sessions and serves it to the screen.
import fs from 'node:fs';
import path from 'node:path';
import { startAgentsPoll } from './agents.js';
import { startBoardServer } from './board-server.js';
import { loadConfig, STATE_DIR } from './config.js';
import { startLocalServer } from './local-server.js';
import { LogBuffer } from './log.js';
import { startSerialLink } from './serial-link.js';
import { Store } from './store.js';
import { startUsagePoll } from './usage-poll.js';

const config = loadConfig();
const logs = new LogBuffer();
const store = new Store({ host: config.host });

try {
  store.restore(JSON.parse(fs.readFileSync(config.statePath, 'utf8')));
  logs.write(`state restored: ${store.sessions.size} ${store.sessions.size === 1 ? 'session' : 'sessions'}`);
} catch (error) {
  if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') logs.warn(`could not read ${config.statePath}: ${/** @type {Error} */ (error).message}`);
}

/** @type {NodeJS.Timeout | null} */
let saveTimer = null;
const save = () => {
  saveTimer = null;
  fs.mkdirSync(path.dirname(config.statePath), { recursive: true });
  const tmp = `${config.statePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store.snapshot()));
  fs.renameSync(tmp, config.statePath);
};
store.on('change', () => {
  saveTimer ??= setTimeout(save, 1000);
});

const serial = config.serialPort ? startSerialLink({ path: config.serialPort, store, logs }) : null;
const local = startLocalServer({ store, port: config.localPort, log: (line) => logs.write(line), logs, serial });
local.on('error', (error) => {
  logs.error(`local port ${config.localPort}: ${error.message}`);
  process.exit(1);
});
// The board port for Wi-Fi; 0 means there is no board (on a Mac, for example), so keep it closed.
if (config.boardPort) startBoardServer({ store, port: config.boardPort, host: config.boardHost, token: config.token, logs });
else logs.write('board port disabled: the screen is in the browser only');
startAgentsPoll({ store, intervalMs: config.agentsPollMs, claudeBin: config.claudeBin, logs });
if (config.usageFallback) {
  startUsagePoll({
    store,
    logs,
    claudeBin: config.claudeBin,
    cwd: path.join(STATE_DIR, 'usage-probe'),
    staleMs: config.usageStaleMs,
    checkMs: config.usageCheckMs,
  });
}
setInterval(() => store.tick(), 5000);

for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM'])) {
  process.on(signal, () => {
    try {
      save();
    } catch {
      // The state is not critical: hooks and `claude agents` rebuild it after a restart.
    }
    process.exit(0);
  });
}
