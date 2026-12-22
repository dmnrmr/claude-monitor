// The page's link to the service: the state stream (server-sent events) and dismissing overlays with a click.

/** The state embedded in the page when it was served, so the screen appears before the first event. */
export function initialView() {
  try {
    return JSON.parse(document.getElementById('initial-view')?.textContent ?? 'null');
  } catch {
    return null;
  }
}

/**
 * Subscribes to the screen state. If the service restarts with a new version of the page,
 * the page reloads itself.
 * @param {{ log?: boolean, onView: (view: any) => void, onLog?: (line: string) => void, onLink?: (ok: boolean) => void }} options
 */
export function connect({ log = false, onView, onLog = () => {}, onLink = () => {} }) {
  let version = document.documentElement.dataset.version ?? '';
  const events = new EventSource(log ? '/events?log=1' : '/events');
  events.addEventListener('hello', (e) => {
    const next = String(JSON.parse(/** @type {MessageEvent} */ (e).data)?.version ?? '');
    if (version && next && next !== version) {
      location.reload();
      return;
    }
    version = next;
    onLink(true);
  });
  events.addEventListener('view', (e) => {
    onView(JSON.parse(/** @type {MessageEvent} */ (e).data));
    onLink(true);
  });
  events.addEventListener('log', (e) => onLog(JSON.parse(/** @type {MessageEvent} */ (e).data)));
  // EventSource reconnects on its own; meanwhile the screen shows "no connection".
  events.addEventListener('error', () => onLink(false));
  return events;
}

/** Someone dismissed the overlay with a click: the service hides it on the board too. @param {string} id */
export function postDismiss(id) {
  fetch('/dismiss', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id }),
  }).catch(() => {
    // The service is unreachable: the overlay comes back when the link recovers.
  });
}
