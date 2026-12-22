import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextCronTime } from '../src/cron.js';

/** Local time: Claude Code also evaluates schedules in local time. */
const at = (/** @type {number[]} */ ...a) => new Date(/** @type {[number, number]} */ (/** @type {unknown} */ (a))[0], a[1] ?? 0, a[2] ?? 1, a[3] ?? 0, a[4] ?? 0, a[5] ?? 0).getTime();

test('every 5 minutes', () => {
  assert.equal(nextCronTime('*/5 * * * *', at(2026, 11, 16, 14, 37, 30)), at(2026, 11, 16, 14, 40));
});

test('strictly after the given moment', () => {
  assert.equal(nextCronTime('40 14 * * *', at(2026, 11, 16, 14, 40)), at(2026, 11, 17, 14, 40));
});

test('a one-time wake-up: one minute of one day', () => {
  assert.equal(nextCronTime('37 14 16 12 *', at(2026, 11, 15, 14, 38)), at(2026, 11, 16, 14, 37));
});

test('day of week: the next Monday', () => {
  // December 16, 2026, is a Wednesday.
  assert.equal(nextCronTime('0 9 * * 1', at(2026, 11, 16, 10)), at(2026, 11, 21, 9));
  assert.equal(nextCronTime('0 8 * * 7', at(2026, 11, 16)), at(2026, 11, 20, 8), '7 is Sunday too');
});

test('both day of month and day of week are set: either one matches', () => {
  assert.equal(nextCronTime('0 12 1 * 5', at(2026, 11, 16, 13)), at(2026, 11, 18, 12));
});

test('lists, ranges and steps', () => {
  assert.equal(nextCronTime('15,45 9-17/4 * * *', at(2026, 11, 16, 13, 50)), at(2026, 11, 16, 17, 15));
});

test('unparseable or impossible expressions give null', () => {
  for (const expr of ['', '* * * *', '61 * * * *', 'a b c d e', '*/0 * * * *', '5-1 * * * *', '0 0 30 2 *']) {
    assert.equal(nextCronTime(expr, at(2026, 0, 1)), null, expr);
  }
});
