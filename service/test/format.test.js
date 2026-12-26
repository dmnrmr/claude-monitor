// The web screen labels must match the firmware labels (firmware/components/ui/ui.c).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clockText, duration, footRight, iconKind, lastText, limitPct, limitWindow, limitsTitle, linkText, moreText, overlayLines, overlayOf,
  plural, resetText,
} from '../web/format.js';

const TZ = 120; // UTC+2
const NOW = Date.UTC(2026, 11, 15, 13, 6, 40); // Tue, December 15, 15:06:40 at UTC+2
const MIN = 60_000;

test('durations: short in rows, longer in cards and overlays', () => {
  assert.equal(duration(-5000, 'long'), '0s');
  assert.equal(duration(9_000, 'alert'), 'just now');
  assert.equal(duration(9_000, 'past'), 'just now');
  assert.equal(duration(9_000, 'long'), '9s');
  assert.equal(duration(40_000, 'past'), '40s ago');
  assert.equal(duration(2 * MIN + 5000, 'short'), '2m');
  assert.equal(duration(65 * MIN, 'long'), '1h 5m');
  assert.equal(duration(65 * MIN, 'short'), '1h');
  assert.equal(duration(65 * MIN, 'past'), '1h 5m ago');
  assert.equal(duration(25 * 60 * MIN, 'long'), '25h');
});

test('plural forms', () => {
  const forms = (/** @type {number} */ n) => plural(n, 'session', 'sessions');
  assert.deepEqual([0, 1, 2, 11, 21].map(forms), ['sessions', 'session', 'sessions', 'sessions', 'sessions']);
});

test('limit reset: the remainder rounds up to a minute; the weekly limit shows a day and a time', () => {
  assert.equal(resetText(NOW + 102 * MIN - 30_000, 'in', NOW), 'resets in 1:42');
  assert.equal(resetText(NOW + 38 * MIN, 'in', NOW), 'resets in 0:38');
  assert.equal(resetText(Date.UTC(2026, 11, 18, 20, 6), 'day', NOW, TZ), 'resets Fri 22:06');
  assert.equal(resetText(NOW - 1, 'in', NOW), 'was reset');
  assert.equal(resetText(0, 'in', NOW), '');
  assert.equal(resetText(null, 'day', NOW), '');
});

test('the clock and the footer', () => {
  assert.equal(clockText(NOW, TZ), '15:06');
  assert.equal(footRight(4, NOW, TZ), '4 sessions · 15:06');
  assert.equal(footRight(1, NOW, TZ), '1 session · 15:06');
  assert.equal(lastText({ project: 'frontend', at: NOW - 12 * MIN }, NOW), 'last: frontend, 12m ago');
});

test('limits: the percentage, a window that has reset, stale data', () => {
  assert.deepEqual(limitWindow({ pct: 57.6, resetsAt: NOW + MIN }), { pct: 58, resetsAt: NOW + MIN });
  assert.equal(limitWindow({ pct: 130 })?.pct, 100);
  assert.equal(limitWindow(null), null);
  assert.equal(limitWindow({ pct: 'a lot' }), null);
  assert.equal(limitPct({ pct: 74, resetsAt: NOW - 1 }, NOW), 0, 'the window has already reset');
  assert.equal(limitPct({ pct: 74, resetsAt: 0 }, NOW), 74);
  assert.equal(limitsTitle(null, NOW), 'Limits unknown');
  assert.equal(limitsTitle({ updatedAt: NOW - 5 * MIN }, NOW), 'Claude limits');
  assert.equal(limitsTitle({ updatedAt: NOW - 25 * MIN }, NOW), 'Limits updated 25m ago');
});

test('the link label: the machine name, inactive sessions, no connection', () => {
  const base = { name: 'dev-pc', lost: false, lostAt: 0, ever: true, inactive: 0, now: NOW };
  assert.equal(linkText(base), 'dev-pc');
  assert.equal(linkText({ ...base, inactive: 2 }), 'dev-pc · 2 inactive');
  assert.equal(linkText({ ...base, lost: true, lostAt: NOW - 16 * MIN }), 'no connection · 16m');
  assert.equal(linkText({ ...base, lost: true, ever: false }), 'no connection to the service');
});

test('session icon: a finished turn with background work differs from work; an error outranks the state', () => {
  assert.equal(iconKind({ state: 'working' }), 'working');
  assert.equal(iconKind({ state: 'background' }), 'background');
  assert.equal(iconKind({ state: 'waiting' }), 'waiting');
  assert.equal(iconKind({ state: 'done' }), 'done');
  assert.equal(iconKind({ state: 'sleeping' }), 'sleeping');
  assert.equal(iconKind({ state: 'done', error: 'rate_limit' }), 'error');
});

test('overlay: "needs input" comes before an end-of-turn message; one dismissed with a click stays hidden', () => {
  const alert = { id: 'a', project: 'frontend', more: 1 };
  const notice = { id: 'n', project: 'docs', state: 'done', error: null, more: 0 };
  assert.equal(overlayOf({ alert, notice })?.kind, 'waiting');
  assert.equal(overlayOf({ alert, notice })?.more, 1);
  assert.equal(overlayOf({ alert, notice }, 'a')?.session.id, 'n');
  assert.equal(overlayOf({ alert: null, notice: { ...notice, error: 'overloaded' } })?.kind, 'error');
  assert.equal(overlayOf({ alert: null, notice: null }), null);
});

test('overlay: DONE only if the session has finished; if it continues on its own, REPLIED', () => {
  const kind = (/** @type {string} */ state) => overlayOf({ alert: null, notice: { id: 'n', state, error: null, more: 0 } })?.kind;
  assert.equal(kind('done'), 'done');
  assert.deepEqual(['background', 'sleeping', 'working'].map(kind), ['replied', 'replied', 'replied']);
});

test('overlay lines: what needs an answer comes before the title; in a reply, the title comes first', () => {
  const session = { text: 'Allow Bash: make', title: 'Update the README' };
  assert.deepEqual(overlayLines({ kind: 'waiting', session }), ['Allow Bash: make', 'Update the README']);
  assert.deepEqual(overlayLines({ kind: 'done', session: { ...session, text: '' } }), ['Update the README']);
  const reply = { text: 'Background command: Watch the log', title: 'Update the README' };
  assert.deepEqual(overlayLines({ kind: 'replied', session: reply }), ['Update the README', 'Background command: Watch the log']);
  assert.deepEqual(overlayLines({ kind: 'replied', session: { ...reply, title: '' } }), ['Background command: Watch the log']);
  assert.deepEqual(overlayLines({ kind: 'done', session: {} }), []);
});

test('how many other sessions are waiting or have an unread message', () => {
  assert.equal(moreText({ kind: 'waiting', more: 2 }), '2 more waiting');
  assert.equal(moreText({ kind: 'replied', more: 1 }), '1 more unread');
  assert.equal(moreText({ kind: 'done', more: 0 }), '');
});
