// The monitor screen in the browser, with the same parts as on the board (firmware/components/ui/ui.c):
// limits, cards or paged rows, limit rings when there are no sessions, and an overlay on top.
// A click works like a tap: it dismisses the overlay or flips pages.
import {
  CARDS_MAX, ROWS_PER_PAGE, clockText, duration, footRight, iconKind, lastText, limitColor, limitPct,
  limitWindow, limitsStale, limitsTitle, linkText, moreText, overlayLines, overlayOf, resetText,
} from './format.js';

/** How long an overlay dismissed with a click stays hidden while waiting for a new state from the service. */
const LOCAL_DISMISS_MS = 3000;
/** A full pulse cycle of the overlay frame, as on the board: 700 ms each way. */
const PULSE_MS = 1400;

const COLORS = { blue: '#5AA9FF', amber: '#FFB020', red: '#FF5A5F' };
const CHECK = { 22: '6.5,11.5 9.5,14.5 15.5,8.5', 16: '4.5,8.5 7,11 11.5,6' };
const CLOCK = { 22: '11,6 11,11 14.5,11', 16: '8,4.5 8,8 10.5,8' }; // minute hand at 12, hour hand at 3
const OVERLAY_TITLE = { waiting: 'NEEDS INPUT', done: 'DONE', replied: 'REPLIED', error: 'ERROR' };

/**
 * @param {string} tag @param {string} [className] @param {string} [text]
 * @returns {HTMLElement}
 */
function h(tag, className = '', text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

/** The machine name without ".local", which macOS appends. @param {unknown} host */
function shortHost(host) {
  return String(host ?? '').replace(/\.local$/, '');
}

/**
 * The session status icon: an arc means working, "?" needs input, a check mark done, a check mark
 * inside the arc a finished turn with background work still running, a clock waiting for a
 * scheduled run, "!" an error.
 * @param {ReturnType<typeof iconKind>} kind @param {16 | 22} size
 */
function icon(kind, size) {
  const el = h('span', `icon ${kind}`);
  const c = size / 2;
  const r = c - 1;
  const svg = (/** @type {string} */ inner) =>
    `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true">${inner}</svg>`;
  if (kind === 'working' || kind === 'background') {
    const check = kind === 'background' ? `<polyline class="mark" points="${CHECK[size]}"/>` : '';
    el.innerHTML = svg(`<circle class="track" cx="${c}" cy="${c}" r="${r}"/><path class="arc" d="M${c} ${c - r}A${r} ${r} 0 0 1 ${c + r} ${c}"/>${check}`);
  } else if (kind === 'done' || kind === 'sleeping') {
    const points = (kind === 'done' ? CHECK : CLOCK)[size];
    el.innerHTML = svg(`<circle class="ring" cx="${c}" cy="${c}" r="${r}"/><polyline class="mark" points="${points}"/>`);
  } else {
    el.innerHTML = `${svg(`<circle class="ring" cx="${c}" cy="${c}" r="${r}"/>`)}<b>${kind === 'error' ? '!' : '?'}</b>`;
  }
  el.style.width = el.style.height = `${size}px`;
  return el;
}

/** A limit ring: 140×140, 12 px thick, starting at the top. @param {number} pct @param {boolean} known */
function ringSvg(pct, known) {
  const r = 64;
  const length = 2 * Math.PI * r;
  const arc = known && pct > 0
    ? `<circle class="value" cx="70" cy="70" r="${r}" stroke="${COLORS[limitColor(pct)]}" stroke-dasharray="${(length * pct) / 100} ${length}" transform="rotate(-90 70 70)"/>`
    : '';
  return `<svg width="140" height="140" viewBox="0 0 140 140" aria-hidden="true"><circle class="track" cx="70" cy="70" r="${r}"/>${arc}</svg>`;
}

const WARNING_ICON = '<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M7 1.5 13 12.5H1Z" fill="currentColor"/><path d="M7 5.5v3.2M7 10.4v.1" stroke="#0B0D10" stroke-width="1.6" stroke-linecap="round"/></svg>';

export class Screen {
  /** @type {HTMLElement} */
  #root;
  /** @type {(id: string) => void} */
  #onDismiss;
  /** @type {() => void} */
  #onChange;
  /** @type {any} */
  #view = null;
  /** Service clock minus browser clock, ms. */
  #offset = 0;
  #page = 0;
  #link = { lost: false, lostAt: 0, ever: false };
  #hidden = { id: '', at: 0 };
  /** @type {{ el: HTMLElement, text: (now: number) => string }[]} */
  #bindings = [];
  /** @type {HTMLElement | null} */
  #overlayEl = null;
  /** @type {ReturnType<typeof overlayOf>} */
  #overlay = null;
  /** @type {HTMLElement | null} */
  #linkEl = null;
  #resets = '';

  /**
   * @param {HTMLElement} root
   * @param {{ onDismiss?: (id: string) => void, onChange?: () => void }} [options]
   */
  constructor(root, { onDismiss = () => {}, onChange = () => {} } = {}) {
    this.#root = root;
    this.#onDismiss = onDismiss;
    this.#onChange = onChange;
    root.classList.add('screen');
    root.addEventListener('click', (event) => {
      if (this.#overlayEl?.contains(/** @type {Node} */ (event.target))) this.dismissOverlay();
      else this.nextPage();
    });
    this.status('Connecting to the service…');
  }

  /** The latest state from the service. */
  get view() {
    return this.#view;
  }

  /** The overlay on the screen now: NEEDS INPUT, DONE, REPLIED or ERROR. */
  get overlay() {
    return this.#overlay;
  }

  get linkLost() {
    return this.#link.lost;
  }

  /** The time on the service clock. */
  now() {
    return Date.now() + this.#offset;
  }

  /** The startup screen, shown until the first state arrives. @param {string} text @param {string} [detail] */
  status(text, detail = '') {
    if (this.#view) return;
    const box = h('div', 'status');
    box.append(h('div', 'status-title', 'Claude Monitor'), h('div', 'status-text', text), h('div', 'status-detail', detail));
    this.#root.replaceChildren(box);
  }

  /** A new state from the service. @param {any} view */
  show(view) {
    this.#view = view;
    this.#offset = typeof view?.now === 'number' ? view.now - Date.now() : 0;
    this.#rebuild();
  }

  /** The link to the service is up or lost. @param {boolean} ok */
  setLink(ok) {
    const before = this.#link.lost;
    if (ok) {
      this.#link.lost = false;
      this.#link.ever = true;
    } else if (!this.#link.lost) {
      this.#link.lost = true;
      this.#link.lostAt = Date.now();
    }
    if (!this.#view && !ok) this.status('No connection to the service', 'Check that the claude-monitor service is running');
    this.#refreshLink();
    if (before !== this.#link.lost) this.#onChange();
  }

  /** The next page of the list, if the sessions do not fit on one. */
  nextPage() {
    const count = this.#view?.sessions?.length ?? 0;
    const pages = Math.ceil(count / ROWS_PER_PAGE);
    if (count <= CARDS_MAX || pages <= 1) return false;
    this.#page = (this.#page + 1) % pages;
    this.#rebuild();
    return true;
  }

  /** Dismisses the overlay like a tap on the board: hides it at once and tells the service. */
  dismissOverlay() {
    if (!this.#overlayEl || !this.#overlay) return false;
    const id = this.#overlay.session.id;
    this.#hidden = { id, at: Date.now() };
    this.#overlayEl.remove();
    this.#overlayEl = null;
    this.#overlay = null;
    this.#onDismiss(id);
    this.#onChange();
    return true;
  }

  /** Runs once a second: relative times, countdowns, the clock. */
  tick() {
    if (!this.#view) return;
    if (this.#resetsKey() !== this.#resets) {
      this.#rebuild(); // a limit window has reset: the bars and colors change
      return;
    }
    this.#refresh();
  }

  // --- Assembly ------------------------------------------------------------

  #rebuild() {
    const view = this.#view;
    this.#bindings = [];
    this.#linkEl = null;
    const content = h('div', 'content');
    this.#root.replaceChildren(content);
    if (!view.sessions?.length) this.#buildEmpty(content);
    else this.#buildList(content);
    this.#buildOverlay();
    this.#resets = this.#resetsKey();
    this.#refresh();
    this.#onChange();
  }

  /** @param {HTMLElement} el @param {(now: number) => string} text */
  #bind(el, text) {
    this.#bindings.push({ el, text });
    return el;
  }

  #refresh() {
    const now = this.now();
    for (const b of this.#bindings) {
      const text = b.text(now);
      if (b.el.textContent !== text) b.el.textContent = text;
    }
    this.#refreshLink();
  }

  #refreshLink() {
    if (!this.#linkEl || !this.#view) return;
    const text = linkText({
      name: shortHost(this.#view.host) || 'service',
      ...this.#link,
      inactive: this.#view.inactive ?? 0,
      now: Date.now(),
    });
    const label = /** @type {HTMLElement} */ (this.#linkEl.lastElementChild);
    if (label.textContent !== text) label.textContent = text;
    this.#linkEl.classList.toggle('lost', this.#link.lost);
  }

  /** Which limit windows have already reset; when this changes, the screen needs a rebuild. */
  #resetsKey() {
    const now = this.now();
    const limits = this.#view?.limits;
    return ['fiveHour', 'sevenDay', 'fable'].map((k) => (limits?.[k]?.resetsAt && limits[k].resetsAt <= now ? '1' : '0')).join('');
  }

  /** Whether the plan has a Fable limit. If it does, the screen shows a third limit. */
  #hasFable() {
    return limitWindow(this.#view.limits?.fable) !== null;
  }

  /**
   * Whether the data for a limit is out of date. The Fable limit comes from another source, so it
   * has its own update time.
   * @param {'fiveHour' | 'sevenDay' | 'fable'} key @param {number} now
   */
  #stale(key, now) {
    const limits = this.#view.limits;
    return limitsStale(key === 'fable' ? limits?.fable : limits, now);
  }

  /** @param {HTMLElement} parent */
  #limitsHeader(parent) {
    const fable = this.#hasFable();
    const box = h('div', `limits${fable ? ' tight' : ''}`);
    box.append(this.#limitRow('5h', 'fiveHour', false), this.#limitRow('7d', 'sevenDay', true));
    if (fable) box.append(this.#limitRow('Fable', 'fable', true));
    parent.append(box);
  }

  /** @param {string} name @param {'fiveHour' | 'sevenDay' | 'fable'} key @param {boolean} weekly */
  #limitRow(name, key, weekly) {
    const now = this.now();
    const w = limitWindow(this.#view.limits?.[key]);
    const stale = this.#stale(key, now);
    const pct = w ? limitPct(w, now) : 0;
    // Limit exhausted: Claude is blocked until the reset, so the reset time matters most.
    const exhausted = Boolean(w) && pct >= 100 && !stale;
    const row = h('div', 'limit');
    const bar = h('div', 'bar');
    const fill = h('i');
    fill.style.width = `${pct}%`;
    fill.style.background = COLORS[limitColor(pct)];
    bar.append(fill);
    const value = h('span', `limit-value${exhausted ? ' exhausted' : stale ? ' stale' : ''}`, w ? `${pct}%` : '—');
    const reset = h('span', `limit-reset${exhausted ? ' exhausted' : ''}`, w ? '' : 'no data');
    if (w) this.#bind(reset, (t) => resetText(w.resetsAt, weekly ? 'day' : 'in', t));
    row.append(h('span', 'limit-name', name), bar, value, reset);
    return row;
  }

  /** @param {HTMLElement} parent */
  #buildList(parent) {
    const sessions = this.#view.sessions;
    this.#limitsHeader(parent);
    const compact = sessions.length > CARDS_MAX;
    let pages = 1;
    let first = 0;
    let last = sessions.length;
    if (compact) {
      pages = Math.ceil(sessions.length / ROWS_PER_PAGE);
      if (this.#page >= pages) this.#page = 0;
      first = this.#page * ROWS_PER_PAGE;
      last = Math.min(first + ROWS_PER_PAGE, sessions.length);
      this.#countsStrip(parent, sessions.length - last);
    } else {
      this.#page = 0;
      parent.append(h('div', 'separator'));
    }
    const body = h('div', `body${compact ? ' compact' : ''}`);
    for (const s of sessions.slice(first, last)) body.append(compact ? this.#compactRow(s) : this.#card(s));
    parent.append(body);
    this.#footer(parent, pages);
  }

  /** A large card, for up to four sessions. @param {any} s */
  #card(s) {
    const waiting = s.state === 'waiting';
    const card = h('div', `card${waiting ? ' waiting' : ''}`);
    const middle = h('div', 'middle');
    // If the session is waiting for something (an answer, background work, a scheduled run),
    // that matters more than its title.
    middle.append(h('div', 'name', s.project), h('div', 'sub', s.text || s.title || ''));
    // The icon on the left shows the state; the right side shows only how long it has lasted.
    const ago = this.#bind(h('span', 'ago'), (t) => duration(t - s.since, 'long'));
    card.append(icon(iconKind(s), 22), middle, ago);
    return card;
  }

  /** A compact row, for more than four sessions. @param {any} s */
  #compactRow(s) {
    const waiting = s.state === 'waiting';
    const row = h('div', `row${waiting ? ' waiting' : ''}`);
    const ago = this.#bind(h('span', 'ago'), (t) => duration(t - s.since, 'short'));
    row.append(icon(iconKind(s), 16), h('span', 'name', s.project), h('span', 'sub', s.text || s.title || ''), ago);
    return row;
  }

  /** Counters above the rows: how many sessions are waiting, done and working. @param {HTMLElement} parent @param {number} below */
  #countsStrip(parent, below) {
    const counts = this.#view.counts ?? {};
    const strip = h('div', 'counts');
    /** @param {number} n @param {string} kind @param {string} word */
    const item = (n, kind, word) => {
      if (!(n > 0)) return;
      const el = h('span', `count ${kind}`);
      el.append(h('i'), document.createTextNode(`${n} ${word}`));
      strip.append(el);
    };
    item(counts.waiting, 'waiting', 'waiting');
    item(counts.done, 'done', 'done');
    item(counts.working, 'working', 'working');
    if (below > 0) strip.append(h('span', 'below', `${below} more ↓`));
    parent.append(strip);
  }

  /** @param {HTMLElement} parent @param {number} pages */
  #footer(parent, pages) {
    const foot = h('div', 'footer');
    const left = h('div', 'foot-left');
    const warning = h('span', 'link-icon');
    warning.innerHTML = WARNING_ICON;
    left.append(warning, h('span', 'link-label'));
    this.#linkEl = left;
    const right = h('div', 'foot-right');
    if (pages > 1) {
      const dots = h('span', 'dots');
      for (let i = 0; i < pages; i++) dots.append(h('i', i === this.#page ? 'on' : ''));
      right.append(dots);
    }
    const count = this.#view.sessions?.length ?? 0;
    right.append(this.#bind(h('span', 'foot-clock'), (t) => footRight(count, t)));
    foot.append(left, right);
    parent.append(foot);
  }

  /** No sessions: limit rings and the last session. @param {HTMLElement} parent */
  #buildEmpty(parent) {
    const view = this.#view;
    const top = h('div', 'empty-top');
    top.append(
      this.#bind(h('span', 'empty-title'), (t) => limitsTitle(view.limits, t)),
      this.#bind(h('span', 'empty-clock'), (t) => clockText(t)),
    );
    const rings = h('div', 'rings');
    rings.append(this.#ring('fiveHour', '5 hours', true), this.#ring('sevenDay', '7 days', false));
    if (this.#hasFable()) rings.append(this.#ring('fable', 'Fable', false));
    const bottom = h('div', 'empty-bottom');
    bottom.append(h('div', 'empty-none', 'No active sessions'));
    if (view.last) bottom.append(this.#bind(h('div', 'empty-last'), (t) => lastText(view.last, t)));
    parent.append(top, rings, bottom);
    this.#footer(parent, 1);
  }

  /** @param {'fiveHour' | 'sevenDay' | 'fable'} key @param {string} caption @param {boolean} countdown */
  #ring(key, caption, countdown) {
    const now = this.now();
    const w = limitWindow(this.#view.limits?.[key]);
    const pct = w ? limitPct(w, now) : 0;
    const box = h('div', 'ring');
    const holder = h('div', 'ring-holder');
    holder.innerHTML = ringSvg(pct, Boolean(w));
    const center = h('div', 'ring-center');
    center.append(h('div', `ring-value${this.#stale(key, now) ? ' stale' : ''}`, w ? `${pct}%` : '—'), h('div', 'ring-caption', caption));
    holder.append(center);
    const reset = h('div', `ring-reset${pct >= 90 ? ' high' : ''}`, w ? '' : 'no data');
    if (w) this.#bind(reset, (t) => resetText(w.resetsAt, countdown ? 'in' : 'day', t));
    box.append(holder, reset);
    return box;
  }

  /** The needs-input overlay or an end-of-turn message. */
  #buildOverlay() {
    const hidden = Date.now() - this.#hidden.at < LOCAL_DISMISS_MS ? this.#hidden.id : '';
    const o = overlayOf(this.#view, hidden);
    this.#overlay = o;
    this.#overlayEl = null;
    if (!o) return;
    const { kind, session: a } = o;
    const el = h('div', `overlay ${kind}`);
    const frame = h('div', 'frame');
    // Rebuilding the screen does not restart the pulse: the phase follows the shared clock.
    frame.style.animationDelay = `-${Date.now() % PULSE_MS}ms`;
    const card = h('div', 'alert-card');
    const head = h('div', 'alert-head');
    // The needs-input overlay shows how long Claude has been waiting; the end-of-turn message
    // stays until clicked and shows when the turn ended.
    head.append(
      h('span', 'alert-kind', OVERLAY_TITLE[kind]),
      this.#bind(h('span', 'alert-ago'), (t) => duration(t - a.since, kind === 'waiting' ? 'alert' : 'past')),
    );
    card.append(head, h('div', 'alert-project', a.project));
    const [main, second] = overlayLines(o);
    if (main) card.append(h('div', 'alert-text', main));
    if (second) card.append(h('div', 'alert-title', second));
    const hint = h('div', 'alert-hint');
    hint.append(h('span', '', 'Click to dismiss'));
    const more = moreText(o);
    if (more) hint.append(h('span', '', more));
    card.append(hint);
    el.append(frame, card);
    this.#root.append(el);
    this.#overlayEl = el;
  }
}
