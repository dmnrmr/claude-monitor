// WebSocket for the board: listens on the network and lets in only clients with the token.
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { handleBoardMessage, throttleLatest, TICK_MS, tickMessage, VIEW_INTERVAL_MS, viewMessage } from './protocol.js';

/**
 * @param {string} given
 * @param {string} token
 */
function sameToken(given, token) {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * @param {{ store: import('./store.js').Store, port: number, host: string, token: string, logs: import('./log.js').LogBuffer }} options
 */
export function startBoardServer({ store, port, host, token, logs }) {
  const wss = new WebSocketServer({
    host,
    port,
    maxPayload: 64 << 10,
    verifyClient: ({ req }, done) => {
      const auth = req.headers.authorization ?? '';
      const fromQuery = new URL(req.url ?? '/', 'http://board').searchParams.get('token') ?? '';
      const given = auth.startsWith('Bearer ') ? auth.slice(7) : fromQuery;
      const ok = sameToken(given, token);
      if (!ok) logs.warn(`board: rejected a connection from ${req.socket.remoteAddress}: wrong token`);
      done(ok, 401);
    },
  });
  /** @type {WeakMap<import('ws').WebSocket, boolean>} */
  const alive = new WeakMap();

  /** @param {object} msg */
  const broadcast = (msg) => {
    const data = JSON.stringify(msg);
    for (const ws of wss.clients) if (ws.readyState === ws.OPEN) ws.send(data);
  };

  wss.on('connection', (ws, req) => {
    const peer = req.socket.remoteAddress ?? '?';
    logs.write(`board connected over Wi-Fi: ${peer}`);
    alive.set(ws, true);
    ws.on('pong', () => alive.set(ws, true));
    ws.on('message', (data) => {
      try {
        handleBoardMessage(JSON.parse(String(data)), { store, logs, peer, reply: (msg) => ws.send(JSON.stringify(msg)) });
      } catch {
        logs.warn(`board ${peer}: message is not JSON`);
      }
    });
    ws.on('close', () => logs.write(`board disconnected: ${peer}`));
    ws.send(JSON.stringify(viewMessage(store.view())));
  });
  wss.on('error', (error) => logs.error(`board port ${port}: ${error.message}`));
  wss.on('listening', () => logs.write(`listening for the board on ${host}:${port}`));

  store.on('change', throttleLatest((view) => broadcast(viewMessage(view)), VIEW_INTERVAL_MS));

  const ticks = setInterval(() => broadcast(tickMessage()), TICK_MS);
  ticks.unref();

  // Pings detect a Wi-Fi drop that never closed the connection.
  const timer = setInterval(() => {
    for (const ws of wss.clients) {
      if (!alive.get(ws)) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  }, 15_000);
  timer.unref();
  return wss;
}
