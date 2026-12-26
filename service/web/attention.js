// How the page gets attention when the browser window is out of sight: a system notification,
// the tab title and the tab icon color. The board simply sits on the desk, but a browser window
// is usually covered by other windows.

import { moreText, overlayLines } from './format.js';

const KIND_TITLE = { waiting: 'Needs input', done: 'Done', replied: 'Replied', error: 'Error' };
const STATE_COLOR = {
  waiting: '#FFB020', done: '#34C77B', replied: '#34C77B', error: '#FF5A5F', working: '#5AA9FF', idle: '#3A434E', lost: '#3A434E',
};

const supported = () => 'Notification' in window && window.isSecureContext;

export class Attention {
  /** @type {import('./screen.js').Screen | null} */
  #screen = null;
  /** @type {HTMLElement | null} */
  #banner;
  /** @type {HTMLLinkElement | null} */
  #favicon;
  /** @type {Notification | null} */
  #note = null;
  /** The overlay we already know about; undefined until the first state, which never notifies. */
  /** @type {string | undefined} */
  #key = undefined;
  #color = '';

  /** @param {{ banner?: HTMLElement | null, favicon?: HTMLLinkElement | null, onBanner?: () => void }} [options] */
  constructor({ banner = null, favicon = null, onBanner = () => {} } = {}) {
    this.#banner = banner;
    this.#favicon = favicon;
    if (!banner) return;
    const show = () => {
      banner.hidden = !supported() || Notification.permission !== 'default';
      onBanner();
    };
    banner.querySelector('button')?.addEventListener('click', async () => {
      // Ask for permission only on a click: otherwise Safari and Chrome do not show the prompt.
      await Notification.requestPermission();
      show();
    });
    show();
  }

  /** @param {import('./screen.js').Screen} screen */
  attach(screen) {
    this.#screen = screen;
    this.update();
  }

  /** The screen has changed: a new overlay, the link state, the session list. */
  update() {
    const screen = this.#screen;
    if (!screen?.view) return;
    const o = screen.overlay;
    const lost = screen.linkLost;

    document.title = o ? `${KIND_TITLE[o.kind]} · ${o.session.project}` : lost ? 'No connection · Claude Monitor' : 'Claude Monitor';

    const state = o ? o.kind : lost ? 'lost' : screen.view.sessions?.length ? 'working' : 'idle';
    this.#setFavicon(STATE_COLOR[state]);

    // Notify about a new overlay. The 5-minute reminder counts as new too: there was no overlay before it.
    // DONE that turns into REPLIED, because the session continues on its own, is still the same message.
    const key = o ? `${o.kind === 'waiting' ? 'waiting' : 'message'}:${o.session.id}:${o.session.since}` : '';
    if (key === this.#key) return;
    const first = this.#key === undefined;
    this.#key = key;
    this.#note?.close(); // answered, dismissed or replaced: the old notification is no longer needed
    this.#note = null;
    if (o && !first) this.#notify(o);
  }

  /** @param {NonNullable<import('./screen.js').Screen['overlay']>} o */
  #notify(o) {
    if (!supported() || Notification.permission !== 'granted' || document.hasFocus()) return;
    const s = o.session;
    const body = [...overlayLines(o), moreText(o)].filter(Boolean).join('\n'); // as in the overlay
    try {
      const note = new Notification(`${KIND_TITLE[o.kind]} · ${s.project}`, { body, tag: 'claude-monitor', renotify: true });
      note.addEventListener('click', () => {
        window.focus();
        note.close();
      });
      this.#note = note;
    } catch {
      // The browser refused to create a notification: the title and the icon still work.
    }
  }

  /** @param {string} color */
  #setFavicon(color) {
    if (!this.#favicon || color === this.#color) return;
    this.#color = color;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0B0D10"/><circle cx="16" cy="16" r="9" fill="${color}"/></svg>`;
    this.#favicon.href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  }
}
