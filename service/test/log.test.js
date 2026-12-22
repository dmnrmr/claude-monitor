import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { LogBuffer } from '../src/log.js';

/** @param {LogBuffer} logs @param {(logs: LogBuffer) => void} fn */
function printed(logs, fn) {
  const log = mock.method(console, 'log', () => {});
  try {
    fn(logs);
    return log.mock.calls.map((call) => call.arguments[0]);
  } finally {
    log.mock.restore();
  }
}

test('under journald, lines get a syslog priority; the debug page shows them without it', () => {
  const logs = new LogBuffer(10, { journal: true });
  const out = printed(logs, (l) => {
    l.write('started');
    l.warn('USB: lost the link to the board');
    l.error('local port is busy\nsecond line');
  });
  assert.deepEqual(out, ['<6>started', '<4>USB: lost the link to the board', '<3>local port is busy\n<3>second line']);
  assert.match(logs.lines[1], /^\d\d:\d\d:\d\d USB: lost the link to the board$/);
});

test('without journald, lines go out as they are', () => {
  const logs = new LogBuffer(10, { journal: false });
  assert.deepEqual(printed(logs, (l) => l.warn('limits from /usage: no response')), ['limits from /usage: no response']);
});

test('debug writes to the debug page only', () => {
  const logs = new LogBuffer(2, { journal: true });
  assert.deepEqual(printed(logs, (l) => ['a', 'b', 'c'].forEach((m) => l.debug(m))), []);
  assert.equal(logs.lines.length, 2);
});
