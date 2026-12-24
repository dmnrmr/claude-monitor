import assert from 'node:assert/strict';
import os from 'node:os';
import { test } from 'node:test';
import { LogBuffer } from '../src/log.js';
import { Store } from '../src/store.js';
import { startUsagePoll } from '../src/usage-poll.js';

const MIN = 60_000;

function setup() {
  const clock = { t: 1000 * MIN };
  const store = new Store({ now: () => clock.t });
  const logs = new LogBuffer(50, { journal: false });
  logs.write = logs.warn = (message) => logs.debug(message);
  const usage = {
    requests: 0,
    /** @type {any} */
    report: {
      rate_limits_available: true,
      rate_limits: {
        five_hour: null,
        seven_day: { utilization: 54, resets_at: null },
        model_scoped: [{ display_name: 'Fable', utilization: 36, resets_at: null }],
      },
    },
  };
  // Stands in for the Agent SDK, so the test never starts Claude Code.
  const query = () => ({
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
      usage.requests += 1;
      return usage.report;
    },
    close() {},
  });
  const { poll } = startUsagePoll({
    store, logs, claudeBin: '/usr/bin/claude', cwd: os.tmpdir(), staleMs: 4 * MIN, checkMs: MIN, loadSdk: async () => ({ query }),
  });
  const statusline = () => store.applyStatusline({ session_id: 'x', rate_limits: { five_hour: { used_percentage: 58 }, seven_day: { used_percentage: 17 } } });
  /** Checks once a minute, as the service does. @param {number} minutes @param {() => void} [before] */
  const run = async (minutes, before = () => {}) => {
    for (let i = 0; i < minutes; i++) {
      clock.t += MIN;
      before();
      await poll();
    }
  };
  return { store, usage, poll, statusline, run };
}

test('the status line is silent: the report supplies all the limits every 4 minutes', async () => {
  const { store, usage, poll, run } = setup();
  await poll();
  assert.equal(usage.requests, 1);
  assert.equal(store.view().limits?.sevenDay?.pct, 54);
  assert.equal(store.view().limits?.fable?.pct, 36);
  await run(3);
  assert.equal(usage.requests, 1);
  await run(1);
  assert.equal(usage.requests, 2);
});

test('the status line is active: the report is still requested every 4 minutes, but only for the Fable limit', async () => {
  const { store, usage, poll, statusline, run } = setup();
  statusline();
  await poll();
  assert.equal(usage.requests, 1);
  await run(8, statusline);
  assert.equal(usage.requests, 3);
  const { limits } = store.view();
  assert.equal(limits?.fable?.pct, 36);
  assert.equal(limits?.fiveHour?.pct, 58);
  assert.equal(limits?.sevenDay?.pct, 17);
});

test('failed requests: a retry every minute while the status line is silent, every 4 minutes while it is active', async () => {
  const { usage, statusline, run } = setup();
  usage.report = { rate_limits_available: false, rate_limits: null };
  await run(4);
  assert.equal(usage.requests, 4);
  await run(8, statusline);
  assert.equal(usage.requests, 6);
});
