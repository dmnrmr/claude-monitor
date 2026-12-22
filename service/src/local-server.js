// HTTP on 127.0.0.1: hook events, the status line, the web screen and the debug page.
import http from 'node:http';
import { loadWebAssets } from './web-assets.js';

const MAX_BODY = 32 << 20; // PostToolUse can send a large tool_response
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Whether the request is addressed to this machine. This protects against DNS rebinding: a
 * malicious site that resolves its name to 127.0.0.1 still sends its own name in Host. Any port
 * is fine, so the page also opens through an SSH tunnel on another local port.
 * @param {string | undefined} host
 */
function loopbackHost(host) {
  return LOOPBACK.has(String(host ?? '').replace(/:\d+$/, '').toLowerCase());
}

/**
 * The page with the version and the initial state filled in, so the screen appears at once,
 * without waiting for the event stream.
 * @param {Buffer} template @param {string} version @param {unknown} view
 */
function page(template, version, view) {
  const initial = JSON.stringify(view).replace(/</g, '\\u003c');
  return template.toString('utf8').replace('__VERSION__', () => version).replace('__INITIAL_VIEW__', () => initial);
}

/**
 * @param {http.IncomingMessage} req
 * @returns {Promise<any>}
 */
function readJson(req) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('request too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('not JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/**
 * A debug page log line about a hook: the event, the tool, who called it and the folder; for
 * Stop, also how many background tasks and scheduled runs remain.
 * @param {any} body
 */
function hookLine(body) {
  const parts = [`hook ${body?.hook_event_name ?? '?'}${body?.tool_name ? ` ${body.tool_name}` : ''}${body?.agent_id ? ' (agent)' : ''}`];
  if (body?.hook_event_name === 'Stop') {
    const count = (/** @type {unknown} */ list) => (Array.isArray(list) ? String(list.length) : 'n/a');
    parts.push(`background tasks: ${count(body.background_tasks)}, scheduled: ${count(body.session_crons)}`);
  }
  parts.push(String(body?.cwd ?? '').split('/').pop());
  return parts.join(' · ');
}

/**
 * @param {{ store: import('./store.js').Store, port: number, log: (line: string) => void, logs: import('./log.js').LogBuffer,
 *   serial?: { release: (ms: number) => void, resume: () => void, request: (msg: object, replyType: string, timeoutMs: number) => Promise<any>, open: boolean } | null,
 *   web?: ReturnType<typeof loadWebAssets> }} options
 */
export function startLocalServer({ store, port, log, logs, serial = null, web = loadWebAssets() }) {
  /** Event stream subscribers; log marks the debug page, which also needs the log. @type {Map<http.ServerResponse, { log: boolean }>} */
  const listeners = new Map();

  /** @param {http.ServerResponse} res @param {string} event @param {unknown} data */
  const send = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  /** @param {unknown} view */
  const onChange = (view) => {
    for (const res of listeners.keys()) send(res, 'view', view);
  };
  /** @param {string} line */
  const onLine = (line) => {
    for (const [res, { log: wantsLog }] of listeners) if (wantsLog) send(res, 'log', line);
  };
  store.on('change', onChange);
  logs.on('line', onLine);

  const server = http.createServer(async (req, res) => {
    if (!loopbackHost(req.headers.host)) {
      res.writeHead(421).end();
      return;
    }
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    try {
      if (req.method === 'POST') {
        // Hooks and the status line send JSON with curl and no Origin; the monitor page sends its own
        // address. A browser request from another site fails because its Origin differs.
        const origin = req.headers.origin;
        if ((origin !== undefined && origin !== `http://${req.headers.host}`) || !String(req.headers['content-type']).startsWith('application/json')) {
          res.writeHead(403).end();
          return;
        }
        const body = await readJson(req);
        if (url.pathname === '/dismiss') {
          // Someone dismissed the overlay with a click on the page: the same as a tap on the board.
          if (typeof body?.id !== 'string') {
            res.writeHead(400).end();
            return;
          }
          res.writeHead(204).end();
          store.dismiss(body.id);
          logs.debug('overlay dismissed on the page');
          return;
        }
        if (url.pathname === '/hook') {
          res.writeHead(204).end();
          store.applyHook(body);
          logs.debug(hookLine(body));
          return;
        }
        if (url.pathname === '/serial/release' || url.pathname === '/serial/resume') {
          if (!serial) {
            res.writeHead(404).end();
            return;
          }
          if (url.pathname === '/serial/release') {
            const seconds = Math.min(600, Math.max(1, Number(body?.seconds) || 60));
            serial.release(seconds * 1000);
          } else {
            serial.resume();
          }
          res.writeHead(204).end();
          return;
        }
        if (url.pathname === '/board/config') {
          // Wi-Fi settings for the board over USB (tools/provision-wifi.sh). The password is never written to the log.
          if (!serial?.open) {
            res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' }).end('the board is not connected over USB\n');
            return;
          }
          /** @type {Record<string, unknown>} */
          const msg = { t: body?.query ? 'config?' : 'config' };
          for (const key of ['ssid', 'password', 'host', 'token']) {
            if (typeof body?.[key] === 'string') msg[key] = body[key];
          }
          if (Number.isInteger(body?.port)) msg.port = body.port;
          const reply = await serial.request(msg, 'config', 4000);
          if (!reply) {
            res.writeHead(504, { 'content-type': 'text/plain; charset=utf-8' }).end('the board did not respond\n');
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
          return;
        }
        if (url.pathname === '/statusline') {
          store.applyStatusline(body);
          logs.debug(`status line · ${String(body?.workspace?.current_dir ?? body?.cwd ?? '').split('/').pop()}${body?.rate_limits ? ', with limits' : ''}`);
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(store.statusText());
          return;
        }
      } else if (req.method === 'GET') {
        if (url.pathname === '/' || url.pathname === '/debug') {
          // The web screen and the debug page: the same screen; the debug page adds the log and the JSON.
          const template = /** @type {{ body: Buffer }} */ (web.files.get(url.pathname === '/' ? '/index.html' : '/debug.html')).body;
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(page(template, web.version, store.view()));
          return;
        }
        const asset = url.pathname.endsWith('.html') ? undefined : web.files.get(url.pathname);
        if (asset) {
          res.writeHead(200, { 'content-type': asset.type, 'cache-control': 'no-cache' }).end(asset.body);
          return;
        }
        if (url.pathname === '/view') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(store.view()));
          return;
        }
        if (url.pathname === '/board/info') {
          // Board details over USB: firmware, reset reason, screen, touches, memory.
          if (!serial?.open) {
            res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' }).end('the board is not connected over USB\n');
            return;
          }
          const reply = await serial.request({ t: 'info?' }, 'info', 3000);
          if (!reply) {
            res.writeHead(504, { 'content-type': 'text/plain; charset=utf-8' }).end('the board did not respond\n');
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
          return;
        }
        if (url.pathname === '/health') {
          res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
          return;
        }
        if (url.pathname === '/events') {
          // The stream for the page: the version, the screen state and its changes; the debug page also gets the log.
          const wantsLog = url.searchParams.get('log') === '1';
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
          res.write('retry: 2000\n\n');
          send(res, 'hello', { version: web.version });
          send(res, 'view', store.view());
          if (wantsLog) for (const line of logs.lines) send(res, 'log', line);
          listeners.set(res, { log: wantsLog });
          req.on('close', () => listeners.delete(res));
          return;
        }
      }
      res.writeHead(404).end();
    } catch (error) {
      const status = /** @type {any} */ (error).status ?? 500;
      if (!res.headersSent) res.writeHead(status).end();
      if (status === 500) logs.warn(`request ${url.pathname} failed: ${/** @type {Error} */ (error).message}`);
    }
  });
  // Keep SSE connections alive.
  const ping = setInterval(() => {
    for (const res of listeners.keys()) res.write(': ping\n\n');
  }, 20_000);
  ping.unref();
  server.on('close', () => {
    clearInterval(ping);
    store.off('change', onChange);
    logs.off('line', onLine);
  });
  server.listen(port, '127.0.0.1', () => {
    const { port: actual } = /** @type {import('node:net').AddressInfo} */ (server.address());
    log(`listening on 127.0.0.1:${actual} for hooks and the status line; screen at http://127.0.0.1:${actual}/`);
  });
  return server;
}
