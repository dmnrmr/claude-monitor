// The next fire time of a five-field cron expression (minute, hour, day of month, month,
// day of week) in local time. Claude Code describes scheduled tasks and one-time wake-ups
// this way in the Stop hook (`session_crons`).

/** @type {[number, number][]} */
const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const SEARCH_DAYS = 400;

/**
 * Parses one field: `*`, `5`, `1-5`, `*\/15`, `10-50/10` and comma-separated lists of them.
 * @param {string} field @param {number} min @param {number} max
 * @returns {Set<number> | null} null if the field cannot be parsed
 */
function parseField(field, min, max) {
  const values = new Set();
  for (const part of field.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    let from = min;
    let to = max;
    if (m[1] !== '*') {
      from = Number(m[2]);
      to = m[3] === undefined ? (m[4] === undefined ? from : max) : Number(m[3]);
    }
    const step = m[4] === undefined ? 1 : Number(m[4]);
    if (from < min || to > max || from > to || step < 1) return null;
    for (let v = from; v <= to; v += step) values.add(v);
  }
  return values;
}

/**
 * The first fire time strictly after `from` (ms since the epoch), at most 400 days ahead.
 * @param {string} expr @param {number} from
 * @returns {number | null} ms since the epoch, or null if the expression cannot be parsed
 */
export function nextCronTime(expr, from) {
  const fields = String(expr ?? '').trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const parsed = fields.map((f, i) => parseField(f, RANGES[i][0], RANGES[i][1]));
  if (parsed.some((p) => p === null)) return null;
  const [minutes, hours, days, months, weekdays] = /** @type {Set<number>[]} */ (parsed);
  if (weekdays.has(7)) weekdays.add(0);
  // As in cron: if both the day of month and the day of week are restricted, either one matches.
  const anyDay = fields[2] === '*';
  const anyWeekday = fields[4] === '*';
  const dayMatches = (/** @type {Date} */ d) => {
    const dom = days.has(d.getDate());
    const dow = weekdays.has(d.getDay());
    if (anyDay && anyWeekday) return true;
    if (anyDay) return dow;
    if (anyWeekday) return dom;
    return dom || dow;
  };

  const start = new Date(from);
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);
  const day = new Date(start);
  day.setHours(0, 0, 0, 0);
  for (let i = 0; i < SEARCH_DAYS; i++) {
    if (months.has(day.getMonth() + 1) && dayMatches(day)) {
      for (let h = 0; h < 24; h++) {
        if (!hours.has(h)) continue;
        for (let m = 0; m < 60; m++) {
          if (!minutes.has(m)) continue;
          const t = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m).getTime();
          if (t >= start.getTime()) return t;
        }
      }
    }
    day.setDate(day.getDate() + 1);
  }
  return null;
}
