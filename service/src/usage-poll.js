// Limits from the /usage report through the TypeScript Agent SDK.
// The main source is the status line, but the VS Code extension does not run it, and the Fable
// limit is only in the report. So ask Claude Code with the get_usage control request: it goes to
// the claude.ai usage service, not to the model, and uses no tokens. The SDK method is
// experimental; if it disappears or breaks, the limits simply stay unknown.
import fs from 'node:fs';
import path from 'node:path';

/**
 * @param {{
 *   store: import('./store.js').Store,
 *   logs: import('./log.js').LogBuffer,
 *   claudeBin: string,
 *   cwd: string,
 *   staleMs: number,
 *   checkMs: number,
 *   loadSdk?: () => Promise<any>,
 * }} options
 */
export function startUsagePoll({ store, logs, claudeBin, cwd, staleMs, checkMs, loadSdk = () => import('@anthropic-ai/claude-agent-sdk') }) {
  let running = false;
  let lastPoll = 0;
  let lastError = '';
  /** @type {Promise<any> | null} */
  let sdk = null;

  const poll = async () => {
    const now = store.now();
    const silent = now - (store.limits?.updatedAt ?? 0) >= staleMs;
    // While the status line keeps the other limits up to date, only the Fable limit needs the report.
    if (running || (!silent && now - lastPoll < staleMs)) return;
    running = true;
    lastPoll = now;
    try {
      sdk ??= loadSdk();
      const { query } = await sdk;
      const report = await requestUsage(query, resolveBin(claudeBin), cwd);
      if (!report?.rate_limits_available) throw new Error('no plan usage limits: signed in with an API key or without the required access');
      store.applyUsage(report.rate_limits, { fableOnly: !silent });
      if (lastError) logs.write('limits from /usage are arriving again');
      lastError = '';
    } catch (error) {
      const message = String(/** @type {Error} */ (error)?.message ?? error).split('\n')[0];
      if (message !== lastError) logs.warn(`limits from /usage: ${message}`);
      lastError = message;
    } finally {
      running = false;
    }
  };

  fs.mkdirSync(cwd, { recursive: true });
  setTimeout(poll, 10_000).unref();
  setInterval(poll, checkMs).unref();
  return { poll };
}

/**
 * One request: start Claude Code without saving the session or loading any settings (so without
 * hooks), ask for the limits, and close it right away.
 * @param {any} query @param {string} claudeBin @param {string} cwd
 */
async function requestUsage(query, claudeBin, cwd) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 30_000);
  // Send no messages to the model: the input stream just waits to be closed.
  async function* noPrompt() {
    await new Promise((resolve) => abort.signal.addEventListener('abort', resolve, { once: true }));
  }
  const q = query({
    prompt: noPrompt(),
    options: {
      pathToClaudeCodeExecutable: claudeBin,
      persistSession: false,
      settingSources: [],
      abortController: abort,
      cwd,
    },
  });
  try {
    return await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
  } finally {
    clearTimeout(timer);
    abort.abort();
    q.close();
  }
}

/** The SDK needs a path to the executable, but the settings may hold just a name. @param {string} bin */
function resolveBin(bin) {
  if (bin.includes('/')) return bin;
  for (const dir of (process.env.PATH ?? '').split(':')) {
    const candidate = path.join(dir, bin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return bin;
}
