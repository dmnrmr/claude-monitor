// The log: to stdout (journald collects it) and to memory for the debug page.
import { EventEmitter } from 'node:events';
import { fstatSync } from 'node:fs';

/**
 * Whether stdout goes straight to journald. systemd says so through JOURNAL_STREAM
 * ("device:inode"); child processes inherit the variable too, so compare it with
 * stdout itself.
 */
function stdoutIsJournal() {
  const [dev, ino] = String(process.env.JOURNAL_STREAM ?? '').split(':');
  if (!dev || !ino) return false;
  try {
    const stat = fstatSync(1, { bigint: true });
    return stat.dev === BigInt(dev) && stat.ino === BigInt(ino);
  } catch {
    return false;
  }
}

// Syslog levels: under systemd the <N> prefix sets the priority of a line, so
// `journalctl --user -u claude-monitor -p warning` shows only warnings and errors.
const LEVEL = { error: 3, warning: 4, info: 6 };

export class LogBuffer extends EventEmitter {
  /** @param {number} [size] */
  constructor(size = 300, { journal = stdoutIsJournal() } = {}) {
    super();
    this.size = size;
    this.journal = journal;
    /** @type {string[]} */
    this.lines = [];
  }

  /** To stdout and the debug page. @param {string} message */
  write(message) {
    this.#print(LEVEL.info, message);
  }

  /** A failure that the service survives. @param {string} message */
  warn(message) {
    this.#print(LEVEL.warning, message);
  }

  /** A failure that the service cannot recover from. @param {string} message */
  error(message) {
    this.#print(LEVEL.error, message);
  }

  /** To the debug page only, so frequent events do not flood journald. @param {string} message */
  debug(message) {
    const line = `${new Date().toTimeString().slice(0, 8)} ${message}`;
    this.lines.push(line);
    if (this.lines.length > this.size) this.lines.shift();
    this.emit('line', line);
  }

  /** @param {number} level @param {string} message */
  #print(level, message) {
    console.log(this.journal ? message.split('\n').map((line) => `<${level}>${line}`).join('\n') : message);
    this.debug(message);
  }
}
