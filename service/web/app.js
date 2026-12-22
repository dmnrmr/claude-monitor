// The monitor page: the screen fills the window; notifications; keyboard shortcuts.
import { Attention } from './attention.js';
import { connect, initialView, postDismiss } from './link.js';
import { Screen } from './screen.js';

const stage = /** @type {HTMLElement} */ (document.getElementById('stage'));
const el = /** @type {HTMLElement} */ (document.getElementById('screen'));

/** Scales the 480×320 screen to fill the window, keeping its proportions. */
function fit() {
  const k = Math.min(stage.clientWidth / 480, stage.clientHeight / 320);
  el.style.setProperty('--k', String(k > 0 ? k : 1));
}

const attention = new Attention({
  banner: document.getElementById('banner'),
  favicon: /** @type {HTMLLinkElement | null} */ (document.getElementById('favicon')),
  onBanner: fit,
});
const screen = new Screen(el, { onDismiss: postDismiss, onChange: () => attention.update() });
const initial = initialView();
if (initial) screen.show(initial);
attention.attach(screen);

connect({
  onView: (view) => screen.show(view),
  onLink: (ok) => screen.setLink(ok),
});
setInterval(() => screen.tick(), 1000);

new ResizeObserver(fit).observe(stage);
fit();

// Keys: Esc, Enter, or Space dismisses the overlay; Right Arrow, Down Arrow, and Page Down turn the page.
addEventListener('keydown', (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (['Escape', 'Enter', ' '].includes(event.key)) {
    if (screen.dismissOverlay()) event.preventDefault();
  } else if (['ArrowRight', 'ArrowDown', 'PageDown'].includes(event.key)) {
    if (screen.nextPage()) event.preventDefault();
  }
});
