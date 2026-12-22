// Messages between the service and the board: the same over WebSocket and USB.

/**
 * The screen state for the board. tz is the local time offset from UTC in minutes.
 * @param {ReturnType<import('./store.js').Store['view']>} view
 */
export function viewMessage(view) {
  return { t: 'view', tz: -new Date(view.now).getTimezoneOffset(), ...view };
}

/** A heartbeat every 20 seconds: the board syncs its clock and knows the service is alive. */
export function tickMessage() {
  return { t: 'tick', now: Date.now(), tz: -new Date().getTimezoneOffset() };
}

export const TICK_MS = 20_000;

/** The board rebuilds the screen in about 0.1 s, so sending the state more often is pointless. */
export const VIEW_INTERVAL_MS = 100;

/**
 * Calls fn right away and merges further calls within ms into one call with the latest value.
 * A burst of changes then costs the board two screen rebuilds instead of ten.
 * @template T @param {(value: T) => void} fn @param {number} ms @returns {(value: T) => void}
 */
export function throttleLatest(fn, ms) {
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  /** @type {T} */
  let pending;
  let hasPending = false;
  const flush = () => {
    if (!hasPending) {
      timer = null;
      return;
    }
    hasPending = false;
    fn(pending);
    timer = setTimeout(flush, ms);
  };
  return (value) => {
    pending = value;
    hasPending = true;
    if (!timer) flush();
  };
}

/** Board reset reasons (the reset field of hello) that mean a failure. */
const CRASH_RESETS = new Set(['firmware crash', 'watchdog', 'brownout']);

/**
 * A message from the board.
 * @param {any} msg
 * @param {{ store: import('./store.js').Store, logs: import('./log.js').LogBuffer, peer: string, reply: (msg: object) => void }} context
 */
export function handleBoardMessage(msg, { store, logs, peer, reply }) {
  if (!msg || typeof msg !== 'object') return;
  switch (msg.t) {
    case 'hello': {
      const line = `board ${peer}: firmware ${String(msg.fw ?? '?').slice(0, 40)}, ${String(msg.mac ?? '').slice(0, 20)}${msg.reset ? `, reset: ${String(msg.reset).slice(0, 40)}` : ''}`;
      // A restart after a failure is a warning in the log.
      if (CRASH_RESETS.has(msg.reset)) logs.warn(line);
      else logs.write(line);
      reply(viewMessage(store.view()));
      break;
    }
    case 'config':
      // The board's reply to network settings: it contains no secrets, only flags that they are set.
      logs.write(`board ${peer}: Wi-Fi "${String(msg.ssid ?? '').slice(0, 40)}", ${msg.state ?? '?'}${msg.ip ? `, address ${msg.ip}` : ''}`);
      break;
    case 'dismiss':
      if (typeof msg.id === 'string') store.dismiss(msg.id);
      break;
    case 'log':
      logs.write(`board ${peer}: ${String(msg.msg ?? '').slice(0, 300)}`);
      break;
    default:
      break;
  }
}
