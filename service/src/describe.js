// Short labels for the screen: what exactly needs an answer.
import path from 'node:path';

/**
 * A single line of at most max characters.
 * @param {unknown} text
 * @param {number} [max]
 */
export function clip(text, max = 120) {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** @param {unknown} text */
function firstLine(text) {
  return String(text ?? '').split('\n').find((line) => line.trim()) ?? '';
}

/**
 * What the tool that Claude asks permission for will do: "Bash: npm run build".
 * @param {string | undefined} name
 * @param {any} input
 */
export function describeTool(name, input) {
  const i = input ?? {};
  switch (name) {
    case 'Bash':
      return `Bash: ${clip(firstLine(i.command), 100)}`;
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'Read':
    case 'NotebookEdit': {
      const file = i.file_path ?? i.notebook_path;
      return file ? `${name}: ${path.basename(String(file))}` : name;
    }
    case 'WebFetch':
      try {
        return `WebFetch: ${new URL(String(i.url)).host}`;
      } catch {
        return 'WebFetch';
      }
    case 'WebSearch':
      return `WebSearch: ${clip(i.query, 80)}`;
    case 'Task':
    case 'Agent':
      return `Agent: ${clip(i.description ?? i.subagent_type ?? '', 80)}`;
    default:
      if (name?.startsWith('mcp__')) {
        const [, server, ...tool] = name.split('__');
        return `MCP ${server}: ${tool.join('__')}`;
      }
      return name || 'tool';
  }
}

/**
 * The header of Claude's question (AskUserQuestion); "(+N)" when there are several questions.
 * @param {any} input
 */
export function describeQuestion(input) {
  const questions = Array.isArray(input?.questions) ? input.questions : [];
  const first = questions[0] ?? {};
  const head = clip(first.header || first.question || '', 80);
  const more = questions.length > 1 ? `(+${questions.length - 1})` : '';
  return [head, more].filter(Boolean).join(' ');
}

/**
 * The first line of the plan (ExitPlanMode) without the heading markup.
 * @param {any} input
 */
export function describePlan(input) {
  const heading = firstLine(input?.plan).trim().replace(/^#+\s*/, '');
  return clip(heading, 80);
}

/**
 * The full line for the screen, depending on what the session is waiting for.
 * @param {string | null} kind
 * @param {string} detail
 */
export function waitText(kind, detail) {
  switch (kind) {
    case 'permission':
      return detail ? `Allow ${detail}` : 'Permission needed';
    case 'question':
      return detail ? `Question: ${detail}` : 'Question';
    case 'plan':
      return detail ? `Plan: ${detail}` : 'Plan to approve';
    default:
      return detail ? `Input needed: ${detail}` : 'Input needed';
  }
}

/** Names of background tasks from the Stop hook's `background_tasks`: singular and plural. */
const TASK_NAMES = {
  subagent: ['agent', 'agents'],
  shell: ['command', 'commands'],
  monitor: ['monitor', 'monitors'],
  workflow: ['workflow', 'workflows'],
  teammate: ['teammate', 'teammates'],
  'cloud session': ['cloud session', 'cloud sessions'],
  'MCP task': ['MCP task', 'MCP tasks'],
};
const OTHER_TASK = ['task', 'tasks'];

/**
 * What the session runs in the background after its turn ended: "Background agent: Read the docs"
 * or "Background: 2 agents, 1 command".
 * @param {{ type?: unknown, description?: unknown }[]} tasks
 */
export function describeBackground(tasks) {
  const names = (/** @type {unknown} */ type) => TASK_NAMES[/** @type {keyof typeof TASK_NAMES} */ (String(type))] ?? OTHER_TASK;
  if (tasks.length === 1) {
    const what = clip(tasks[0].description, 100);
    return `Background ${names(tasks[0].type)[0]}${what ? `: ${what}` : ''}`;
  }
  /** @type {Map<string[], number>} */
  const counts = new Map();
  for (const t of tasks) counts.set(names(t.type), (counts.get(names(t.type)) ?? 0) + 1);
  const parts = [...counts].sort((a, b) => b[1] - a[1]).map(([forms, n]) => `${n} ${n === 1 ? forms[0] : forms[1]}`);
  return `Background: ${parts.join(', ')}`;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * When the session continues on its own: "Wakes up at 14:37", "Next run tomorrow at 09:00".
 * @param {number | null} at ms since the epoch
 * @param {boolean} recurring a scheduled task rather than a one-time wake-up
 * @param {number} now
 */
export function describeWake(at, recurring, now) {
  if (at === null) return 'Waiting for a scheduled run';
  const when = new Date(at);
  const time = `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`;
  const day = (/** @type {number} */ t) => new Date(t).setHours(0, 0, 0, 0);
  const days = Math.round((day(at) - day(now)) / 86_400_000);
  const date = days <= 0 ? '' : days === 1 ? 'tomorrow ' : days < 7 ? `${WEEKDAYS[when.getDay()]} `
    : `${MONTHS[when.getMonth()]} ${when.getDate()} `;
  return `${recurring ? 'Next run' : 'Wakes up'} ${date}at ${time}`;
}
