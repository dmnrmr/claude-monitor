import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { startLocalServer } from '../src/local-server.js';
import { LogBuffer } from '../src/log.js';
import { Store } from '../src/store.js';

async function setup() {
  const store = new Store({ host: 'dev-pc' });
  const logs = new LogBuffer(50, { journal: false });
  logs.write = logs.warn = logs.error = (message) => logs.debug(message);
  const server = startLocalServer({ store, port: 0, log: () => {}, logs });
  await once(server, 'listening');
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  return { store, logs, port, close };
}

/**
 * @param {number} port
 * @param {{ method?: string, path?: string, headers?: Record<string, string>, body?: string }} [options]
 * @returns {Promise<{ status: number, type: string, body: string }>}
 */
function request(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** An event stream: collects the text until closed. @param {number} port @param {string} path */
function stream(port, path) {
  const state = { text: '' };
  const req = http.get({ host: '127.0.0.1', port, path, headers: { host: `127.0.0.1:${port}` } }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      state.text += chunk;
    });
  });
  req.on('error', () => {});
  /** @param {(text: string) => boolean} done */
  const until = async (done) => {
    for (let i = 0; i < 100 && !done(state.text); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    return state.text;
  };
  return { state, until, close: () => req.destroy() };
}

/** @param {Store} store */
function waitingSession(store) {
  store.applyHook({ session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/home/u/projects/frontend' });
  store.applyHook({ session_id: 's1', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm test' }, cwd: '/home/u/projects/frontend' });
}

test('web screen: the page with the embedded state, the page files, the debug page', async () => {
  const { store, port, close } = await setup();
  try {
    waitingSession(store);
    const page = await request(port);
    assert.equal(page.status, 200);
    assert.match(page.type, /^text\/html/);
    assert.match(page.body, /"project":"frontend"/);
    assert.doesNotMatch(page.body, /__INITIAL_VIEW__|__VERSION__/);
    assert.match(page.body, /data-version="[0-9a-f]{12}"/);

    const debug = await request(port, { path: '/debug' });
    assert.equal(debug.status, 200);
    assert.match(debug.body, /debug\.js/);

    const script = await request(port, { path: '/screen.js' });
    assert.equal(script.status, 200);
    assert.match(script.type, /^text\/javascript/);
    assert.equal((await request(port, { path: '/fonts/inter-500.woff2' })).type, 'font/woff2');
    assert.equal((await request(port, { path: '/index.html' })).status, 404, 'the page template is served only with the state filled in');
    assert.equal((await request(port, { path: '/nope.js' })).status, 404);
  } finally {
    close();
  }
});

test('session data cannot break the page: "<" in a title is escaped', async () => {
  const { store, port, close } = await setup();
  try {
    store.applyHook({ session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/home/u/projects/frontend' });
    store.applyStatusline({ session_id: 's1', session_name: '</script><b>x' });
    assert.equal(store.view().sessions[0].title, '</script><b>x');
    const page = await request(port);
    assert.equal(page.body.split('</script>').length - 1, 2, 'only the two script tags of the page itself');
    assert.match(page.body, /\\u003c\/script>\\u003cb>x/);
  } finally {
    close();
  }
});

test('any other name in Host is rejected; 127.0.0.1 and localhost on any port are accepted', async () => {
  const { port, close } = await setup();
  try {
    assert.equal((await request(port, { path: '/health', headers: { host: `evil.example:${port}` } })).status, 421);
    assert.equal((await request(port, { path: '/health', headers: { host: 'localhost:5555' } })).status, 200, 'for example, through an SSH tunnel');
    assert.equal((await request(port, { path: '/health' })).status, 200);
  } finally {
    close();
  }
});

test('the page itself can dismiss the overlay, but another site cannot', async () => {
  const { store, port, close } = await setup();
  try {
    waitingSession(store);
    const json = { 'content-type': 'application/json' };
    const body = JSON.stringify({ id: 's1' });
    assert.equal((await request(port, { method: 'POST', path: '/dismiss', headers: { ...json, origin: 'http://evil.example' }, body })).status, 403);
    assert.equal((await request(port, { method: 'POST', path: '/dismiss', headers: { origin: `http://127.0.0.1:${port}`, 'content-type': 'text/plain' }, body })).status, 403);
    assert.equal(store.view().alert?.id, 's1', 'the overlay is still there');

    const bad = await request(port, { method: 'POST', path: '/dismiss', headers: { ...json, origin: `http://127.0.0.1:${port}` }, body: '{"id":5}' });
    assert.equal(bad.status, 400);

    const ok = await request(port, { method: 'POST', path: '/dismiss', headers: { ...json, origin: `http://127.0.0.1:${port}` }, body });
    assert.equal(ok.status, 204);
    assert.equal(store.view().alert, null, 'the overlay is closed on the board too');

    // curl sends hooks without Origin, and they are still accepted.
    const hook = await request(port, { method: 'POST', path: '/hook', headers: json, body: JSON.stringify({ session_id: 's2', hook_event_name: 'UserPromptSubmit', cwd: '/home/u/projects/api' }) });
    assert.equal(hook.status, 204);
    assert.equal(store.view().sessions.length, 2);
  } finally {
    close();
  }
});

test('event stream: the version and the state at once, changes later, the log for the debug page only', async () => {
  const { store, logs, port, close } = await setup();
  const plain = stream(port, '/events');
  const debug = stream(port, '/events?log=1');
  try {
    const first = await plain.until((t) => t.includes('event: view'));
    assert.match(first, /^retry: 2000\n\nevent: hello\ndata: \{"version":"[0-9a-f]{12}"\}\n\nevent: view\n/);
    await debug.until((t) => t.includes('event: view'));

    waitingSession(store);
    await plain.until((t) => t.includes('"alert":{"id":"s1"'));
    assert.match(plain.state.text, /"alert":\{"id":"s1"/);

    logs.write('a log line');
    await debug.until((t) => t.includes('a log line'));
    assert.match(debug.state.text, /event: log\ndata: ".*a log line"/);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.doesNotMatch(plain.state.text, /event: log/, 'the screen does not need the log');
  } finally {
    plain.close();
    debug.close();
    close();
  }
});
