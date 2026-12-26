// Tracks the state of Claude Code sessions and builds the screen state from it.
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { nextCronTime } from './cron.js';
import { clip, describeBackground, describePlan, describeQuestion, describeTool, describeWake, waitText } from './describe.js';

export const DONE_TTL_MS = 30 * 60_000; // a finished session stays on the list for 30 minutes, then counts as inactive
export const REMIND_MS = 5 * 60_000; // a needs-input overlay dismissed with a tap comes back after 5 minutes
const QUIET_MS = 60_000; // how long hooks must stay silent before `claude agents` takes precedence over them
const FORGET_MS = 12 * 60 * 60_000; // forget a session after 12 hours without events
const MISSING_POLLS = 2; // the session is closed if it is missing from this many `claude agents` polls in a row
const IDLE_POLLS = 2; // Claude has finished if `claude agents` reports idle this many polls in a row

/**
 * @typedef {'idle' | 'working' | 'waiting' | 'done' | 'background' | 'sleeping'} SessionState
 * @typedef {'permission' | 'question' | 'plan' | 'input'} WaitKind
 * @typedef {{
 *   id: string, cwd: string, project: string, title: string,
 *   state: SessionState, kind: WaitKind | null, detail: string,
 *   since: number, startedAt: number, lastEventAt: number, visible: boolean,
 *   error: string | null, interrupted: boolean, dismissedAt: number | null, noticeAt: number | null,
 *   seenInAgents: boolean, missingPolls: number, idlePolls: number, pid: number | null,
 *   turnOver: boolean, unanswered: boolean, scheduled: string[], background: string, waitingAgent: string | null
 * }} Session
 * @typedef {{ pct: number, resetsAt: number | null }} LimitWindow
 * @typedef {LimitWindow & { updatedAt: number }} FableWindow with its own update time, because only the /usage report has this limit
 * @typedef {{
 *   fiveHour: LimitWindow | null, sevenDay: LimitWindow | null, fable?: FableWindow | null,
 *   updatedAt: number, source?: 'statusline' | 'usage'
 * }} Limits
 * @typedef {{ project: string, title: string, at: number }} LastSession
 */

// background: the turn has ended, but background agents or commands are still running;
// sleeping: the session is waiting for a scheduled run.
const RANK = { waiting: 0, working: 1, background: 1, sleeping: 1, done: 2, idle: 3 };
const FINISHED_TASK = /^(completed?|done|finished|failed|killed|stopped|cancell?ed|error)$/i;
// Who started a turn, from the UserPromptSubmit hook. The Agent SDK declares a `source` field for this,
// but Claude Code 2.1.358 does not send it yet. Until it does, go by how the prompts that Claude Code
// writes itself begin: a background task's report, a message from another session, an autonomous /loop.
const MACHINE_SOURCES = new Set(['system', 'loop_wakeup', 'schedule_wakeup', 'poll_event']);
const MACHINE_PROMPT = /^\s*(?:(?:Another Claude session sent a message:\s*)?<(?:task-notification|agent-message|cross-session-message)\b|# Autonomous loop check\b)/;

/**
 * @param {string} id
 * @param {number} now
 * @returns {Session}
 */
function newSession(id, now) {
  return {
    id, cwd: '', project: '', title: '',
    state: 'idle', kind: null, detail: '',
    since: now, startedAt: now, lastEventAt: now, visible: false,
    error: null, interrupted: false, dismissedAt: null, noticeAt: null,
    seenInAgents: false, missingPolls: 0, idlePolls: 0, pid: null,
    turnOver: false, unanswered: false, scheduled: [], background: '', waitingAgent: null,
  };
}

/**
 * A fingerprint of a prompt, to recognize a scheduled prompt when it arrives without keeping its text.
 * The Stop hook clips scheduled prompts to 1000 characters, so compare only the beginning.
 * @param {unknown} prompt
 */
function fingerprint(prompt) {
  return createHash('sha256').update(String(prompt ?? '').trim().slice(0, 900)).digest('hex').slice(0, 16);
}

/**
 * Fingerprints of the prompts that scheduled runs will submit, from the Stop hook's `session_crons`.
 * @param {unknown} list
 */
function scheduledPrompts(list) {
  return Array.isArray(list) ? list.filter((c) => c?.prompt).map((c) => fingerprint(c.prompt)) : [];
}

/**
 * Whether a person sent this prompt. If Claude Code wrote it itself, the turn starts on its own: a
 * background task reported back, another session sent a message or a scheduled run is due.
 * @param {Session} s @param {any} e a UserPromptSubmit event
 */
function fromPerson(s, e) {
  if (typeof e.source === 'string') return !MACHINE_SOURCES.has(e.source);
  return !MACHINE_PROMPT.test(String(e.prompt ?? '')) && !s.scheduled.includes(fingerprint(e.prompt));
}

/**
 * Background tasks that are still running, from the Stop hook's `background_tasks`.
 * @param {unknown} list
 * @returns {{ type?: unknown, description?: unknown }[]}
 */
function pendingTasks(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((t) => t && typeof t === 'object' && !FINISHED_TASK.test(String(t.status ?? '')));
}

/**
 * The next run from the Stop hook's `session_crons`. A one-time wake-up (`recurring: false`) is a
 * cron expression for a single minute, so look for it in the past too, in case it is late.
 * @param {unknown} list
 * @param {number} now
 * @returns {{ at: number | null, recurring: boolean } | null} null if there are no schedules
 */
function nextWake(list, now) {
  if (!Array.isArray(list)) return null;
  const crons = list.filter((c) => c && typeof c === 'object');
  if (!crons.length) return null;
  /** @type {{ at: number | null, recurring: boolean }} */
  let best = { at: null, recurring: crons[0].recurring !== false };
  for (const c of crons) {
    const recurring = c.recurring !== false;
    const at = nextCronTime(c.schedule, recurring ? now : now - 24 * 60 * 60_000);
    if (at !== null && (best.at === null || at < best.at)) best = { at, recurring };
  }
  return best;
}

/**
 * The folder where the session started. Hooks report the current folder, and Claude may have
 * moved into a subfolder (`cd src/components/cart`). Claude Code encodes the start folder in the
 * session transcript path: `~/.claude/projects/<path with every character except Latin letters and
 * digits replaced by "-">/<id>.jsonl`. Look for the parent of the current folder that encodes the
 * same way; null if there is none.
 * @param {unknown} cwd
 * @param {unknown} transcriptPath
 * @returns {string | null}
 */
export function projectRoot(cwd, transcriptPath) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || typeof transcriptPath !== 'string' || !transcriptPath) return null;
  const encoded = path.basename(path.dirname(transcriptPath));
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    if (dir.replace(/[^a-zA-Z0-9]/g, '-') === encoded) return dir;
    if (dir === path.dirname(dir)) return null;
  }
}

/** @param {Session} s @param {string} dir */
function setFolder(s, dir) {
  s.cwd = dir;
  s.project = path.basename(dir) || dir;
}

/** @param {any} w @returns {LimitWindow | null} */
function limitWindow(w) {
  if (!w || typeof w.used_percentage !== 'number' || !Number.isFinite(w.used_percentage)) return null;
  let resetsAt = null;
  if (typeof w.resets_at === 'number') resetsAt = w.resets_at < 1e12 ? w.resets_at * 1000 : w.resets_at;
  else if (typeof w.resets_at === 'string' && !Number.isNaN(Date.parse(w.resets_at))) resetsAt = Date.parse(w.resets_at);
  return { pct: Math.min(100, Math.max(0, w.used_percentage)), resetsAt };
}

/**
 * A limit window from the /usage report (Agent SDK): `utilization` 0–100, `resets_at` in ISO 8601.
 * @param {any} w @returns {LimitWindow | null}
 */
function usageWindow(w) {
  if (!w || typeof w.utilization !== 'number' || !Number.isFinite(w.utilization)) return null;
  const resetsAt = typeof w.resets_at === 'string' && !Number.isNaN(Date.parse(w.resets_at)) ? Date.parse(w.resets_at) : null;
  return { pct: Math.min(100, Math.max(0, w.utilization)), resetsAt };
}

/**
 * The weekly Fable limit from the /usage report: `model_scoped` lists the per-model weekly limits,
 * each under the label that the server gives the model.
 * @param {any[]} modelScoped @param {number} now
 * @returns {FableWindow | null} null if the plan has no such limit
 */
function fableWindow(modelScoped, now) {
  const w = usageWindow(modelScoped.find((m) => /^fable\b/i.test(String(m?.display_name ?? ''))));
  return w && { ...w, updatedAt: now };
}

/** @param {unknown} waitingFor @returns {WaitKind} */
function waitingKind(waitingFor) {
  if (waitingFor === 'permission prompt') return 'permission';
  if (waitingFor === 'input needed') return 'question';
  return 'input';
}

/** @param {Session} a @param {Session} b */
function compare(a, b) {
  const order = a.state === 'waiting' ? a.since - b.since // the longest wait goes first
    : a.state === 'done' ? b.since - a.since // the most recently finished goes first
    : a.startedAt - b.startedAt; // working sessions keep their places
  return RANK[a.state] - RANK[b.state] || order || a.id.localeCompare(b.id);
}

/** @param {Session} s */
function publicSession(s) {
  return {
    id: s.id,
    project: s.project || 'no folder',
    title: s.title,
    state: s.state,
    kind: s.kind,
    text: s.state === 'waiting' ? waitText(s.kind, s.detail) : s.state === 'background' || s.state === 'sleeping' ? s.detail : '',
    since: s.since,
    error: s.error,
  };
}

/** @param {ReturnType<Store['view']>} view */
function signature(view) {
  // The limits update time changes with every status line call: the screen needs only minute precision.
  const limits = view.limits && { ...view.limits, updatedAt: Math.floor(view.limits.updatedAt / 60_000) };
  return JSON.stringify({ ...view, now: 0, limits });
}

export class Store extends EventEmitter {
  /** @param {{ now?: () => number, doneTtlMs?: number, remindMs?: number, host?: string }} [options] */
  constructor({ now = Date.now, doneTtlMs = DONE_TTL_MS, remindMs = REMIND_MS, host = '' } = {}) {
    super();
    this.now = now;
    this.doneTtlMs = doneTtlMs;
    this.remindMs = remindMs;
    this.host = host;
    /** @type {Map<string, Session>} */
    this.sessions = new Map();
    /** @type {Limits | null} */
    this.limits = null;
    /** @type {LastSession | null} */
    this.last = null;
    this.signature = '';
  }

  /**
   * A Claude Code hook event: the JSON that the hook receives on stdin.
   * @param {any} e
   */
  applyHook(e) {
    const id = typeof e?.session_id === 'string' ? e.session_id : '';
    const event = e?.hook_event_name;
    if (!id || typeof event !== 'string') return;
    const now = this.now();
    let s = this.sessions.get(id);
    if (event === 'SessionEnd') {
      if (s) this.#forget(s, now);
      this.#changed();
      return;
    }
    if (!s) {
      s = newSession(id, now);
      this.sessions.set(id, s);
    }
    s.lastEventAt = now;
    s.missingPolls = 0;
    s.idlePolls = 0;
    const root = projectRoot(e.cwd, e.transcript_path);
    if (root) setFolder(s, root);
    else if (!s.cwd && typeof e.cwd === 'string' && e.cwd) setFolder(s, e.cwd);
    switch (event) {
      case 'SessionStart':
        break;
      case 'UserPromptSubmit': {
        // The hook also fires when a turn starts on its own: a scheduled run or a background agent's report.
        // Such a turn leaves the message about the previous one on the screen: nobody may have seen it yet.
        const person = fromPerson(s, e);
        if (person) s.unanswered = true;
        if (person || s.error) s.noticeAt = null;
        s.error = null;
        s.interrupted = false;
        s.turnOver = false;
        s.background = '';
        this.#set(s, 'working', now);
        break;
      }
      case 'PreToolUse':
        if (e.tool_name === 'AskUserQuestion') this.#wait(s, e, now, 'question', describeQuestion(e.tool_input));
        else if (e.tool_name === 'ExitPlanMode') this.#wait(s, e, now, 'plan', describePlan(e.tool_input));
        else if (s.state !== 'waiting') this.#resume(s, e, now);
        break;
      case 'PermissionRequest':
        this.#wait(s, e, now, 'permission', describeTool(e.tool_name, e.tool_input));
        break;
      case 'PostToolUse':
      case 'PostToolUseFailure':
      case 'PermissionDenied':
        this.#resume(s, e, now);
        break;
      case 'Notification': {
        const type = String(e.notification_type ?? '');
        if (type === 'permission_prompt') {
          if (s.state !== 'waiting') this.#wait(s, e, now, 'permission', '');
        } else if (type === 'agent_needs_input' || (type.startsWith('elicitation') && !/complete|result|response|cancel/.test(type))) {
          this.#wait(s, e, now, 'input', clip(e.message, 100));
        }
        break;
      }
      case 'Stop': {
        // The Stop hook lists what is still running: background tasks and scheduled runs.
        // Such a session has not finished: it waits for them and continues on its own, so there is no DONE message.
        // But a watcher can run for hours, so if the turn answered a person's prompt, say so: REPLIED.
        s.turnOver = true;
        const tasks = pendingTasks(e.background_tasks);
        const wake = tasks.length ? null : nextWake(e.session_crons, now);
        s.background = tasks.length ? describeBackground(tasks) : '';
        s.scheduled = scheduledPrompts(e.session_crons);
        const finished = !tasks.length && !wake;
        if (finished ? s.state !== 'done' : s.unanswered) s.noticeAt = now;
        s.unanswered = false;
        if (tasks.length) this.#set(s, 'background', now, null, s.background);
        else if (wake) this.#set(s, 'sleeping', now, null, describeWake(wake.at, wake.recurring, now));
        else this.#set(s, 'done', now);
        break;
      }
      case 'StopFailure':
        s.turnOver = true;
        s.background = '';
        s.error = clip(e.error ?? 'error', 40);
        s.noticeAt = now;
        this.#set(s, 'done', now);
        break;
      case 'Interrupt':
        s.turnOver = true;
        s.unanswered = false;
        s.background = '';
        s.interrupted = true;
        s.noticeAt = null;
        this.#set(s, 'done', now);
        break;
      default:
        break;
    }
    this.#changed();
  }

  /**
   * The JSON that Claude Code passes to the status line command: limits and the session name.
   * @param {any} input
   */
  applyStatusline(input) {
    const now = this.now();
    const s = typeof input?.session_id === 'string' ? this.sessions.get(input.session_id) : undefined;
    const name = clip(input?.session_name, 80);
    if (s && name) s.title = name;
    const rl = input?.rate_limits;
    if (rl && typeof rl === 'object') {
      const fiveHour = limitWindow(rl.five_hour);
      const sevenDay = limitWindow(rl.seven_day);
      // The status line does not report the Fable limit: keep the one from the last /usage report.
      if (fiveHour || sevenDay) this.limits = { fiveHour, sevenDay, fable: this.limits?.fable ?? null, updatedAt: now, source: 'statusline' };
    }
    this.#changed();
  }

  /**
   * Plan usage limits from the /usage report: the only source of the Fable limit, and the
   * fallback source of the 5-hour and weekly limits when the status line is silent.
   * @param {any} rateLimits the `rate_limits` field of the SDK response
   * @param {{ fableOnly?: boolean }} [options] fableOnly: the status line is active, so take only the Fable limit
   */
  applyUsage(rateLimits, { fableOnly = false } = {}) {
    if (!rateLimits || typeof rateLimits !== 'object') return;
    const now = this.now();
    // If `model_scoped` is missing, Claude Code has no data on the per-model limits right now: keep the last value.
    const fable = Array.isArray(rateLimits.model_scoped) ? fableWindow(rateLimits.model_scoped, now) : this.limits?.fable ?? null;
    const fiveHour = usageWindow(rateLimits.five_hour);
    const sevenDay = usageWindow(rateLimits.seven_day);
    if (fableOnly && this.limits) this.limits = { ...this.limits, fable };
    else if (fiveHour || sevenDay) this.limits = { fiveHour, sevenDay, fable, updatedAt: now, source: 'usage' };
    this.#changed();
  }

  /**
   * The output of `claude agents --json`: session names, closed sessions and missed events.
   * @param {any} list
   */
  applyAgents(list) {
    if (!Array.isArray(list)) return;
    const now = this.now();
    /** @type {Map<string, any>} */
    const byId = new Map();
    for (const a of list) if (a && typeof a.sessionId === 'string') byId.set(a.sessionId, a);
    for (const s of [...this.sessions.values()]) {
      const a = byId.get(s.id);
      if (!a) {
        // A session that `claude agents` listed before and no longer lists is closed.
        if ((s.seenInAgents && ++s.missingPolls >= MISSING_POLLS) || now - s.lastEventAt > FORGET_MS) this.#forget(s, now);
        continue;
      }
      s.seenInAgents = true;
      s.missingPolls = 0;
      if (typeof a.pid === 'number') s.pid = a.pid;
      const name = clip(a.name, 80);
      if (name) s.title = name;
      // `claude agents` reports the folder where the session started, not the one Claude moved to later.
      if (typeof a.cwd === 'string' && a.cwd && a.cwd !== s.cwd) setFolder(s, a.cwd);
      const quiet = now - s.lastEventAt > QUIET_MS;
      if (a.status === 'waiting' && s.state !== 'waiting' && s.state !== 'idle') {
        this.#set(s, 'waiting', now, waitingKind(a.waitingFor), '');
        s.waitingAgent = null; // `claude agents` does not say whose request this is
      } else if (a.status === 'idle' && quiet && (s.state === 'working' || s.state === 'waiting')) {
        // The Stop hook may have been lost: if Claude has been silent for a while and `claude agents` reports idle
        // twice in a row, treat the turn as finished.
        if (++s.idlePolls >= IDLE_POLLS) this.#set(s, 'done', now);
      } else {
        s.idlePolls = 0;
      }
    }
    this.#changed();
  }

  /**
   * Someone tapped the overlay. A needs-input overlay hides until the reminder; an end-of-turn
   * message goes away for good, together with the messages of other sessions: the list still shows them.
   * @param {string} id
   */
  dismiss(id) {
    const s = this.sessions.get(id);
    if (s?.state === 'waiting') {
      s.dismissedAt = this.now();
    } else if (s?.noticeAt != null) {
      for (const other of this.sessions.values()) other.noticeAt = null;
    } else {
      return;
    }
    this.#changed();
  }

  /** Recomputes what depends on time: inactive sessions and reminders. */
  tick() {
    this.#changed();
  }

  /** The text for the Claude Code status line. */
  statusText() {
    const l = this.limits;
    if (!l) return '';
    const parts = [];
    if (l.fiveHour) parts.push(`5h ${Math.round(l.fiveHour.pct)}%`);
    if (l.sevenDay) parts.push(`7d ${Math.round(l.sevenDay.pct)}%`);
    if (l.fable) parts.push(`Fable ${Math.round(l.fable.pct)}%`);
    return parts.join(' · ');
  }

  /** What the screen shows. */
  view(now = this.now()) {
    const shown = [...this.sessions.values()].filter((s) => s.visible && s.state !== 'idle');
    /** @type {Session[]} */
    const active = [];
    let inactive = 0;
    /** @type {LastSession | null} */
    let last = this.last;
    for (const s of shown) {
      if (s.state === 'done' && now - s.since >= this.doneTtlMs) {
        inactive += 1;
        if (!last || s.since > last.at) last = { project: s.project, title: s.title, at: s.since };
      } else {
        active.push(s);
      }
    }
    active.sort(compare);
    const waiting = active.filter((s) => s.state === 'waiting');
    const alert = waiting.find((s) => s.dismissedAt === null || now - s.dismissedAt >= this.remindMs);
    // An end-of-turn message stays until someone dismisses it, even after the session becomes
    // inactive or continues on its own: DONE if the session has finished, REPLIED if it has not.
    // Show the session whose turn ended last and count the others. If a needs-input overlay is
    // open at the same time, the screen shows that overlay first.
    const notices = shown
      .filter((s) => s.noticeAt !== null)
      .map((s) => ({ ...publicSession(s), since: /** @type {number} */ (s.noticeAt) }))
      .sort((a, b) => b.since - a.since);
    const count = (/** @type {SessionState} */ state) => active.filter((s) => s.state === state).length;
    return {
      now,
      host: this.host,
      sessions: active.map(publicSession),
      inactive,
      counts: { waiting: waiting.length, working: count('working') + count('background') + count('sleeping'), done: count('done') },
      alert: alert ? { ...publicSession(alert), more: waiting.length - 1 } : null,
      notice: notices.length
        ? { ...notices[0], ...(notices[0].error ? { text: `API error: ${notices[0].error}` } : {}), more: notices.length - 1 }
        : null,
      limits: this.limits,
      last,
    };
  }

  /** For saving the state between restarts. */
  snapshot() {
    return { version: 1, savedAt: this.now(), sessions: [...this.sessions.values()], limits: this.limits, last: this.last };
  }

  /** @param {any} data */
  restore(data) {
    if (data?.version !== 1) return;
    const now = this.now();
    for (const saved of Array.isArray(data.sessions) ? data.sessions : []) {
      if (typeof saved?.id !== 'string') continue;
      this.sessions.set(saved.id, { ...newSession(saved.id, now), ...saved, missingPolls: 0, idlePolls: 0 });
    }
    this.limits = data.limits ?? null;
    this.last = data.last ?? null;
    this.signature = '';
  }

  /**
   * @param {Session} s
   * @param {SessionState} state
   * @param {number} now
   * @param {WaitKind | null} [kind]
   * @param {string} [detail]
   */
  #set(s, state, now, kind = null, detail = '') {
    const episode = s.state !== state || s.kind !== kind;
    if (episode) {
      s.since = now;
      s.dismissedAt = null;
    }
    s.state = state;
    s.kind = kind;
    s.detail = detail;
    s.idlePolls = 0;
    // Whoever responds to this request will see how the last turn ended too.
    if (state === 'waiting') s.noticeAt = null;
    if (state !== 'idle') s.visible = true;
  }

  /**
   * Claude needs input. Remember whose request it is: the main conversation ('') or an agent.
   * @param {Session} s @param {any} e @param {number} now @param {WaitKind} kind @param {string} detail
   */
  #wait(s, e, now, kind, detail) {
    this.#set(s, 'waiting', now, kind, detail);
    s.waitingAgent = typeof e?.agent_id === 'string' ? e.agent_id : '';
  }

  /**
   * A tool has finished. Only an event from the owner of the request closes the needs-input
   * overlay: a background agent runs alongside the main conversation and must not close its overlay.
   * @param {Session} s @param {any} e @param {number} now
   */
  #resume(s, e, now) {
    const agent = typeof e?.agent_id === 'string' ? e.agent_id : '';
    if (s.state === 'waiting' && s.waitingAgent !== null && agent !== s.waitingAgent) return;
    // After the turn ends, only background agents call tools: the session is still waiting for them.
    if (agent && s.turnOver && s.background) this.#set(s, 'background', now, null, s.background);
    else this.#set(s, 'working', now);
  }

  /** @param {Session} s @param {number} now */
  #forget(s, now) {
    if (s.visible) this.last = { project: s.project, title: s.title, at: now };
    this.sessions.delete(s.id);
  }

  #changed() {
    const view = this.view();
    const sig = signature(view);
    if (sig === this.signature) return;
    this.signature = sig;
    this.emit('change', view);
  }
}
