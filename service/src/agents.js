// Polls `claude agents --json`: session names, closed sessions, missed events.
import { execFile } from 'node:child_process';

/**
 * @param {{ store: import('./store.js').Store, intervalMs: number, claudeBin: string, logs: import('./log.js').LogBuffer }} options
 */
export function startAgentsPoll({ store, intervalMs, claudeBin, logs }) {
  let running = false;
  let lastError = '';
  const poll = () => {
    if (running) return;
    running = true;
    execFile(claudeBin, ['agents', '--json'], { timeout: 15_000, maxBuffer: 8 << 20 }, (error, stdout) => {
      running = false;
      if (error) {
        if (error.message !== lastError) logs.warn(`claude agents: ${error.message.split('\n')[0]}`);
        lastError = error.message;
        return;
      }
      lastError = '';
      try {
        store.applyAgents(JSON.parse(stdout));
      } catch (parseError) {
        logs.warn(`claude agents: could not parse the output: ${/** @type {Error} */ (parseError).message}`);
      }
    });
  };
  poll();
  const timer = setInterval(poll, intervalMs);
  timer.unref();
  return { poll };
}
