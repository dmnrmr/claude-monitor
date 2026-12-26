// Labels and times on the screen, the same as in the firmware (firmware/components/ui/ui.c).
// The browser page and the service tests share this module.

export const CARDS_MAX = 4; // up to this many sessions: large cards
export const ROWS_PER_PAGE = 6; // more sessions: compact rows, one page at a time
export const STALE_LIMITS_MS = 10 * 60_000;

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** @param {number} n */
const pad = (n) => String(n).padStart(2, '0');

/**
 * The singular or plural form for a count: 1 session, 2 sessions.
 * @param {number} n @param {string} one @param {string} other
 */
export function plural(n, one, other) {
  return n === 1 ? one : other;
}

/**
 * A duration: short is "40s", "2m", "1h"; long is "1h 5m";
 * alert is "just now", then like long; past is "just now", "2m ago".
 * @param {number} ms @param {'short' | 'long' | 'alert' | 'past'} kind
 */
export function duration(ms, kind) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if ((kind === 'alert' || kind === 'past') && s < 10) return 'just now';
  const past = kind === 'past' ? ' ago' : '';
  if (s < 60) return `${s}s${past}`;
  if (s < 3600) return `${Math.floor(s / 60)}m${past}`;
  if (kind === 'short' || s >= 24 * 3600) return `${Math.floor(s / 3600)}h${past}`;
  return `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m${past}`;
}

/**
 * Local time. tz is the offset from UTC in minutes; by default, the browser's time zone.
 * @param {number} t @param {number} [tz]
 */
export function localTime(t, tz = -new Date(t).getTimezoneOffset()) {
  const d = new Date(t + tz * 60_000);
  return { wday: d.getUTCDay(), hour: d.getUTCHours(), minute: d.getUTCMinutes() };
}

/** "14:52". @param {number} t @param {number} [tz] */
export function clockText(t, tz) {
  const lt = localTime(t, tz);
  return `${pad(lt.hour)}:${pad(lt.minute)}`;
}

/**
 * When a limit resets: in is "resets in 1:42", day is "resets Fri 09:00".
 * @param {number | null | undefined} resetsAt @param {'in' | 'day'} kind @param {number} now @param {number} [tz]
 */
export function resetText(resetsAt, kind, now, tz) {
  if (!resetsAt) return '';
  const left = resetsAt - now;
  if (left <= 0) return 'was reset';
  if (kind === 'day') {
    const lt = localTime(resetsAt, tz);
    return `resets ${DAYS[lt.wday]} ${pad(lt.hour)}:${pad(lt.minute)}`;
  }
  const minutes = Math.floor((left + 59_999) / 60_000);
  return `resets in ${Math.floor(minutes / 60)}:${pad(minutes % 60)}`;
}

/** The limit color: blue, yellow from 70%, red from 90%. @param {number} pct */
export function limitColor(pct) {
  return pct >= 90 ? 'red' : pct >= 70 ? 'amber' : 'blue';
}

/**
 * A limit window as the screen sees it; null if there is no data.
 * @param {{ pct?: unknown, resetsAt?: unknown } | null | undefined} w
 * @returns {{ pct: number, resetsAt: number } | null}
 */
export function limitWindow(w) {
  if (!w || typeof w.pct !== 'number' || !Number.isFinite(w.pct)) return null;
  return { pct: Math.round(Math.min(100, Math.max(0, w.pct))), resetsAt: typeof w.resetsAt === 'number' ? w.resetsAt : 0 };
}

/** The percentage, or 0 if the window has already reset. @param {{ pct: number, resetsAt: number }} w @param {number} now */
export function limitPct(w, now) {
  return w.resetsAt && w.resetsAt <= now ? 0 : w.pct;
}

/** The limits have not been updated for a while. @param {{ updatedAt: number } | null | undefined} limits @param {number} now */
export function limitsStale(limits, now) {
  return Boolean(limits) && now - /** @type {{ updatedAt: number }} */ (limits).updatedAt > STALE_LIMITS_MS;
}

/** "Claude limits", "Limits updated 25m ago" or "Limits unknown". @param {{ updatedAt: number } | null | undefined} limits @param {number} now */
export function limitsTitle(limits, now) {
  if (!limits) return 'Limits unknown';
  if (limitsStale(limits, now)) return `Limits updated ${duration(now - limits.updatedAt, 'long')} ago`;
  return 'Claude limits';
}

/** "4 sessions · 11:31". @param {number} count @param {number} now @param {number} [tz] */
export function footRight(count, now, tz) {
  return `${count} ${plural(count, 'session', 'sessions')} · ${clockText(now, tz)}`;
}

/** "last: frontend, 12m ago". @param {{ project: string, at: number }} last @param {number} now */
export function lastText(last, now) {
  return `last: ${last.project}, ${duration(now - last.at, 'long')} ago`;
}

/**
 * The link label at the bottom left: the name of the machine that runs the service,
 * "no connection · 2m" and "2 inactive".
 * @param {{ name: string, lost: boolean, lostAt: number, ever: boolean, inactive: number, now: number }} link
 */
export function linkText({ name, lost, lostAt, ever, inactive, now }) {
  if (lost && !ever) return 'no connection to the service';
  if (lost) return `no connection · ${duration(now - lostAt, 'long')}`;
  if (inactive > 0) return `${name} · ${inactive} inactive`;
  return name;
}

/**
 * How the screen shows a session: the icon on the left.
 * @param {{ state: string, error?: unknown }} s
 * @returns {'working' | 'waiting' | 'done' | 'background' | 'sleeping' | 'error'}
 */
export function iconKind(s) {
  if (typeof s.error === 'string' || s.error === true) return 'error';
  if (s.state === 'waiting') return 'waiting';
  if (s.state === 'done') return 'done';
  if (s.state === 'background') return 'background'; // the turn has ended, but something is still running
  if (s.state === 'sleeping') return 'sleeping';
  return 'working';
}

/**
 * Which overlay the screen shows: "needs input" comes before an end-of-turn message. That message is
 * "done" only if the session has finished; if it continues on its own, Claude has just replied.
 * hidden is the id of an overlay that was just dismissed with a click, before the service sent a new state.
 * @param {any} view @param {string} [hidden]
 * @returns {{ kind: 'waiting' | 'done' | 'replied' | 'error', session: any, more: number } | null}
 */
export function overlayOf(view, hidden = '') {
  if (view?.alert && view.alert.id !== hidden) return { kind: 'waiting', session: view.alert, more: view.alert.more ?? 0 };
  if (view?.notice && view.notice.id !== hidden) {
    const error = typeof view.notice.error === 'string' || view.notice.error === true;
    const kind = error ? 'error' : view.notice.state === 'done' ? 'done' : 'replied';
    return { kind, session: view.notice, more: view.notice.more ?? 0 };
  }
  return null;
}

/**
 * The lines of an overlay, the main one first: what needs an answer or how the turn ended, then the
 * session title. In a reply, the title comes first, and what is still running comes second.
 * @param {{ kind: string, session: { text?: string, title?: string } }} overlay
 * @returns {string[]} up to two lines
 */
export function overlayLines({ kind, session: { text = '', title = '' } }) {
  return (kind === 'replied' ? [title, text] : [text, title]).filter(Boolean);
}

/** "2 more waiting" or "1 more unread"; an empty string if there are none. @param {{ kind: string, more: number }} overlay */
export function moreText({ kind, more }) {
  return more > 0 ? `${more} more ${kind === 'waiting' ? 'waiting' : 'unread'}` : '';
}
