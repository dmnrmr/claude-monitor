// The debug page: the same screen, the event log and the state as JSON.
import { connect, initialView, postDismiss } from './link.js';
import { Screen } from './screen.js';

const MAX_LOG_LINES = 2000;

const raw = /** @type {HTMLElement} */ (document.getElementById('raw'));
const log = /** @type {HTMLElement} */ (document.getElementById('log'));
const screen = new Screen(/** @type {HTMLElement} */ (document.getElementById('screen')), { onDismiss: postDismiss });

/** @param {any} view */
function show(view) {
  screen.show(view);
  raw.textContent = JSON.stringify(view, null, 2);
}

/** @param {string} line */
function append(line) {
  const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 4;
  log.append(`${line}\n`);
  while (log.childNodes.length > MAX_LOG_LINES) log.firstChild?.remove();
  if (atBottom) log.scrollTop = log.scrollHeight;
}

const initial = initialView();
if (initial) show(initial);
connect({ log: true, onView: show, onLog: append, onLink: (ok) => screen.setLink(ok) });
setInterval(() => screen.tick(), 1000);
