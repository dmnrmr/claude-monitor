import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import WebSocket from 'ws';
import { startBoardServer } from '../src/board-server.js';
import { LogBuffer } from '../src/log.js';
import { Store } from '../src/store.js';

const TOKEN = '0123456789abcdef0123456789abcdef';

async function setup() {
  const store = new Store({ host: 'dev-pc' });
  const logs = new LogBuffer(50, { journal: false });
  logs.write = logs.warn = logs.error = (message) => logs.debug(message);
  const wss = startBoardServer({ store, port: 0, host: '127.0.0.1', token: TOKEN, logs });
  await once(wss, 'listening');
  const { port } = /** @type {import('node:net').AddressInfo} */ (wss.address());
  return { store, logs, wss, url: `ws://127.0.0.1:${port}/` };
}

/** @param {WebSocket} ws */
function nextMessage(ws) {
  return once(ws, 'message').then(([data]) => JSON.parse(String(data)));
}

test('a board with the right token gets the screen state at once, then the changes', async () => {
  const { store, wss, url } = await setup();
  try {
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
    const first = await nextMessage(ws);
    assert.equal(first.t, 'view');
    assert.equal(first.sessions.length, 0);

    const next = nextMessage(ws);
    store.applyHook({ session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/home/u/projects/frontend' });
    const view = await next;
    assert.equal(view.t, 'view');
    assert.equal(view.sessions[0].project, 'frontend');

    // A tap on the board dismissed the overlay: the service learns about it over WebSocket.
    store.applyHook({ session_id: 's1', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(store.view().alert?.id, 's1');
    ws.send(JSON.stringify({ t: 'dismiss', id: 's1' }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(store.view().alert, null);
    ws.close();
  } finally {
    wss.close();
  }
});

test('a board without the token or with a wrong one is rejected', async () => {
  const { logs, wss, url } = await setup();
  try {
    for (const headers of [{}, { Authorization: 'Bearer wrong-token' }]) {
      const ws = new WebSocket(url, { headers });
      ws.on('error', () => {}); // terminate() before the handshake reports an error, which is expected
      const [, res] = await once(ws, 'unexpected-response');
      assert.equal(res.statusCode, 401);
      ws.terminate();
    }
    assert.ok(logs.lines.some((line) => line.includes('wrong token')));
  } finally {
    wss.close();
  }
});
