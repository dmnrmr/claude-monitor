import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { throttleLatest } from '../src/protocol.js';

test('a burst of changes reaches the board twice: the first at once, the last after a pause', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    /** @type {number[]} */
    const sent = [];
    const send = throttleLatest((/** @type {number} */ v) => sent.push(v), 100);
    send(1);
    send(2);
    send(3);
    assert.deepEqual(sent, [1]);
    mock.timers.tick(100);
    assert.deepEqual(sent, [1, 3]);
    mock.timers.tick(100);
    assert.deepEqual(sent, [1, 3], 'nothing goes out without new changes');
    mock.timers.tick(500);
    send(4);
    assert.deepEqual(sent, [1, 3, 4], 'after a lull, a change goes out at once');
  } finally {
    mock.timers.reset();
  }
});

test('lines from the board port: a character split between chunks stays intact', async () => {
  const { lineReader } = await import('../src/serial-link.js');
  /** @type {string[]} */
  const lines = [];
  const read = lineReader((line) => lines.push(line));
  const bytes = Buffer.from('@{"screen":"link · USB"}\r\nsecond', 'utf8');
  const cut = bytes.indexOf(Buffer.from('·', 'utf8')) + 1; // in the middle of the two-byte "·"
  read(bytes.subarray(0, cut));
  read(bytes.subarray(cut));
  read(Buffer.from(' line\n'));
  assert.deepEqual(lines, ['@{"screen":"link · USB"}', 'second line']);
});

test('a board message is found even after a fragment of an old line', async () => {
  const { boardMessage } = await import('../src/serial-link.js');
  assert.deepEqual(boardMessage('@{"t":"info","uptime_s":5}'), { t: 'info', uptime_s: 5 });
  assert.deepEqual(
    boardMessage('@{"t":"hello","fw":"0.1.0","mac":"02:00:00:00:00:01","link":"usb@{"t":"info","uptime_s":192}'),
    { t: 'info', uptime_s: 192 },
  );
  assert.equal(boardMessage('I (24) boot: ESP-IDF v5.5.7'), null);
  assert.equal(boardMessage('@{"t":"hello","fw":"0.1'), null);
});
