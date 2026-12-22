// The USB link to the board: JSON lines prefixed with @ on top of the board's console.
// It works before the board has Wi-Fi and serves as a fallback if the local network isolates devices.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import tty from 'node:tty';
import { handleBoardMessage, throttleLatest, TICK_MS, tickMessage, VIEW_INTERVAL_MS, viewMessage } from './protocol.js';

const ANSI = /\x1b\[[0-9;]*m/g;
/** How many unsent bytes to queue while the board is not reading; beyond that the link counts as lost. */
const MAX_BACKLOG = 64 << 10;

/**
 * Assembles lines from chunks of bytes. The port delivers chunks of any length, and a multibyte
 * UTF-8 character can arrive in two halves: StringDecoder waits for the second half.
 * @param {(line: string) => void} onLine
 * @returns {(chunk: Buffer) => void}
 */
export function lineReader(onLine) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  return (chunk) => {
    buffer += decoder.write(chunk);
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      onLine(line);
    }
    if (buffer.length > 64 << 10) buffer = '';
  };
}

/**
 * A board message from a console line: the JSON after @. While nobody reads the port, the board
 * drops its output, but a fragment of the last line stays in its buffer and arrives first, before
 * the next message. So look for the message anywhere in the line, not only at its start.
 * @param {string} line
 * @returns {any} the message object or null
 */
export function boardMessage(line) {
  for (let at = line.indexOf('@{'); at >= 0; at = line.indexOf('@{', at + 1)) {
    try {
      const msg = JSON.parse(line.slice(at + 1));
      if (msg && typeof msg === 'object' && typeof msg.t === 'string') return msg;
    } catch {
      // a fragment: look for the next start of a message
    }
  }
  return null;
}

/**
 * @param {{ path: string, store: import('./store.js').Store, logs: import('./log.js').LogBuffer }} options
 */
export function startSerialLink({ path, store, logs }) {
  // Read and write the port through tty.ReadStream: it runs on the event loop without blocking
  // calls. Reading through fs.createReadStream occupies a thread from the libuv pool, and on exit
  // the process waits until the board sends something.
  /** @type {tty.ReadStream | null} */
  let port = null;
  let lastError = '';
  // The port can be handed over to another program for a while, for example to flash the board.
  let pausedUntil = 0;
  /** Callers waiting for the board's replies, by reply type. @type {Map<string, (msg: any) => void>} */
  const waiters = new Map();
  /** @type {NodeJS.Timeout | undefined} */
  let reopenTimer;

  /** @param {number} ms */
  const schedule = (ms) => {
    clearTimeout(reopenTimer);
    reopenTimer = setTimeout(open, Math.max(ms, pausedUntil - Date.now()));
  };

  /** @param {object} msg */
  const send = (msg) => {
    if (!port) return;
    if (port.writableLength > MAX_BACKLOG) return close(new Error('the board is not accepting data'));
    port.write(`@${JSON.stringify(msg)}\n`);
  };

  /** @param {Error} [error] */
  const close = (error) => {
    if (!port) return;
    const old = port;
    port = null;
    old.destroy(); // also closes the file descriptor
    if (Date.now() >= pausedUntil) logs.warn(`USB: lost the link to the board${error ? ` (${error.message})` : ''}`);
    schedule(3000);
  };

  /** @param {string} raw */
  const onLine = (raw) => {
    const line = raw.replace(ANSI, '');
    const msg = boardMessage(line);
    if (msg) {
      const waiter = waiters.get(msg.t);
      if (waiter) {
        waiters.delete(msg.t);
        waiter(msg);
      }
      handleBoardMessage(msg, { store, logs, peer: 'USB', reply: send });
    } else if (line.trim()) {
      logs.debug(`board USB: ${line}`);
    }
  };

  const open = () => {
    if (port) return;
    if (Date.now() < pausedUntil) return schedule(0);
    // raw: no echo and no line processing; -hupcl: leave DTR/RTS alone on close so the board does not reset.
    execFile('stty', ['-F', path, 'raw', '-echo', '-hupcl'], (sttyError) => {
      if (sttyError) return retry(sttyError);
      fs.open(path, fs.constants.O_RDWR | fs.constants.O_NOCTTY, (openError, fd) => {
        if (openError) return retry(openError);
        if (Date.now() < pausedUntil || port) {
          fs.close(fd, () => {});
          return schedule(0);
        }
        /** @type {tty.ReadStream} */
        let stream;
        try {
          stream = new tty.ReadStream(fd);
        } catch (error) {
          fs.close(fd, () => {});
          return retry(/** @type {Error} */ (error));
        }
        // libuv reopens the tty and puts the new file under the fd number, then works with another
        // descriptor itself. The fd number stays ours to close: otherwise every reopen of the port
        // would leak it.
        stream.once('close', () => fs.close(fd, () => {}));
        port = stream;
        lastError = '';
        logs.write(`USB: linked to the board through ${path}`);
        const read = lineReader(onLine);
        stream.on('data', (chunk) => read(/** @type {Buffer} */ (chunk)));
        stream.on('error', (error) => {
          if (port === stream) close(error);
        });
        stream.on('end', () => {
          if (port === stream) close();
        });
        send(viewMessage(store.view()));
      });
    });
  };

  /** @param {Error} error */
  const retry = (error) => {
    const message = String(error.message).split('\n')[0];
    if (message !== lastError) logs.warn(`USB: ${path} is unavailable: ${message}`);
    lastError = message;
    schedule(/EACCES|Permission/.test(message) ? 30_000 : 3000);
  };

  store.on('change', throttleLatest((view) => send(viewMessage(view)), VIEW_INTERVAL_MS));
  setInterval(() => send(tickMessage()), TICK_MS).unref();
  open();

  return {
    /** Closes the port and keeps it closed for ms milliseconds. @param {number} ms */
    release(ms) {
      pausedUntil = Date.now() + ms;
      logs.write(`USB: port handed over to another program for ${Math.round(ms / 1000)} s`);
      close();
      schedule(ms);
    },
    get open() {
      return port !== null;
    },
    /**
     * Sends a request to the board and waits for a reply of the given type; null if the board does not reply.
     * @param {object} msg @param {string} replyType @param {number} timeoutMs @returns {Promise<any>}
     */
    request(msg, replyType, timeoutMs) {
      return new Promise((resolve) => {
        const waiter = (/** @type {any} */ reply) => resolve(reply);
        waiters.set(replyType, waiter);
        send(msg);
        setTimeout(() => {
          if (waiters.get(replyType) === waiter) {
            waiters.delete(replyType);
            resolve(null);
          }
        }, timeoutMs);
      });
    },
    /** Reopens the port without waiting for the pause to end. */
    resume() {
      pausedUntil = 0;
      schedule(port === null ? 500 : 0);
    },
  };
}
