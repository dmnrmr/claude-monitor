import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectRoot, Store } from '../src/store.js';

const MIN = 60_000;

function setup() {
  const clock = { t: 1_000_000 };
  const store = new Store({ now: () => clock.t, host: 'dev-pc' });
  /** @param {string} event @param {object} [extra] */
  const hook = (event, extra = {}, id = 's1') =>
    store.applyHook({ session_id: id, hook_event_name: event, cwd: '/home/u/projects/frontend', ...extra });
  return { clock, store, hook };
}

test('a session appears on the screen only after a prompt', () => {
  const { store, hook } = setup();
  hook('SessionStart', { source: 'startup' });
  assert.equal(store.view().sessions.length, 0);
  hook('UserPromptSubmit', { prompt: 'secret' });
  const [s] = store.view().sessions;
  assert.equal(s.state, 'working');
  assert.equal(s.project, 'frontend');
  assert.equal(JSON.stringify(store.view()).includes('secret'), false, 'the prompt text never reaches the screen');
});

test('permission: the overlay appears and closes by itself when answered at the computer', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit');
  hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'npm run build\nnpm test' } });
  let v = store.view();
  assert.equal(v.counts.waiting, 1);
  assert.equal(v.alert?.text, 'Allow Bash: npm run build');
  hook('PostToolUse', { tool_name: 'Bash' });
  v = store.view();
  assert.equal(v.alert, null);
  assert.equal(v.sessions[0].state, 'working');
});

test("Claude's question: only the header is shown", () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit');
  hook('PreToolUse', {
    tool_name: 'AskUserQuestion',
    tool_input: { questions: [{ header: 'Library', question: 'Which date library should we use?' }, { header: 'Style' }] },
  });
  assert.equal(store.view().alert?.text, 'Question: Library (+1)');
});

test('plan: the first line without heading marks', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit');
  hook('PreToolUse', { tool_name: 'ExitPlanMode', tool_input: { plan: '\n# Move the order form\n\n1. …' } });
  assert.equal(store.view().alert?.text, 'Plan: Move the order form');
});

test('a question or a plan without a title still reads naturally', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit');
  hook('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: { questions: [{}] } });
  assert.equal(store.view().alert?.text, 'Question');
  hook('PostToolUse', { tool_name: 'AskUserQuestion' });
  hook('PreToolUse', { tool_name: 'ExitPlanMode', tool_input: { plan: '' } });
  assert.equal(store.view().alert?.text, 'Plan to approve');
});

test('DONE: the message stays until tapped; after 30 minutes the session becomes inactive', () => {
  const { clock, store, hook } = setup();
  hook('UserPromptSubmit');
  hook('Stop');
  const first = store.view().notice;
  assert.equal(first?.id, 's1');
  assert.equal(store.view().sessions[0].state, 'done');
  clock.t += 20_000;
  hook('Stop');
  assert.equal(store.view().notice?.since, first?.since, 'a repeated Stop does not restart the message');
  clock.t += 30 * MIN;
  const v = store.view();
  assert.equal(v.sessions.length, 0);
  assert.equal(v.inactive, 1);
  assert.equal(v.last?.project, 'frontend');
  assert.equal(v.notice?.id, 's1', 'the message does not go away by itself');
  clock.t += 10 * 60 * MIN;
  assert.equal(store.view().notice?.id, 's1');
  store.dismiss('s1');
  assert.equal(store.view().notice, null);
});

test('the DONE message survives a service restart', () => {
  const { clock, store, hook } = setup();
  hook('UserPromptSubmit');
  hook('Stop');
  const saved = JSON.parse(JSON.stringify(store.snapshot()));
  const restored = new Store({ now: () => clock.t });
  restored.restore(saved);
  assert.equal(restored.view().notice?.id, 's1');
});

test('closing a session also removes its message', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit');
  hook('Stop');
  hook('SessionEnd');
  assert.equal(store.view().notice, null);
});

test('the DONE message closes on a tap or on a new prompt at the computer', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit');
  hook('Stop');
  store.dismiss('s1');
  assert.equal(store.view().notice, null);
  hook('UserPromptSubmit');
  hook('Stop');
  assert.equal(store.view().notice?.id, 's1');
  hook('UserPromptSubmit');
  assert.equal(store.view().notice, null);
});

test('several sessions finished: the message shows the last one and counts the rest; a tap closes all', () => {
  const { clock, store, hook } = setup();
  for (const id of ['a', 'b', 'c']) hook('UserPromptSubmit', {}, id);
  hook('Stop', {}, 'a');
  clock.t += 1000;
  hook('Stop', {}, 'b');
  const v = store.view();
  assert.equal(v.notice?.id, 'b');
  assert.equal(v.notice?.more, 1);
  store.dismiss('b');
  assert.equal(store.view().notice, null);
});

test('API error: the message shows the error', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit');
  hook('StopFailure', { error: 'rate_limit' });
  assert.equal(store.view().notice?.error, 'rate_limit');
  assert.equal(store.view().notice?.text, 'API error: rate_limit');
});

test('an interrupted turn (Esc) shows no message', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit');
  hook('Interrupt');
  assert.equal(store.view().notice, null);
  assert.equal(store.view().sessions[0].state, 'done');
});

test("a needs-input overlay and another session's end-of-turn message arrive together", () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', {}, 'a');
  hook('UserPromptSubmit', {}, 'b');
  hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls' } }, 'a');
  hook('Stop', {}, 'b');
  const v = store.view();
  assert.equal(v.alert?.id, 'a');
  assert.equal(v.notice?.id, 'b');
});

/** The prompts that start or join a turn when a background command or a background agent reports back. */
const COMMAND_REPORT = '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>';
const AGENT_REPORT = '<agent-message from="a1">\n[Subagent hand-back] The text below is the final report of a subagent\n</agent-message>';
const WATCHER = { id: 'b1', type: 'shell', status: 'running', description: 'Watch the dev server log' };

test('the turn ended but a background agent is still running: "background" and REPLIED, then DONE', () => {
  const { clock, store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'Check the docs' });
  hook('Stop', { background_tasks: [{ id: 't1', type: 'subagent', status: 'running', description: 'Read the docs' }], session_crons: [] });
  let [s] = store.view().sessions;
  assert.equal(s.state, 'background');
  assert.equal(s.text, 'Background agent: Read the docs');
  const replied = store.view().notice;
  assert.equal(replied?.state, 'background', 'the state tells the screen that this is not DONE');
  assert.equal(replied?.text, 'Background agent: Read the docs');
  hook('PostToolUse', { tool_name: 'WebFetch', agent_id: 'a1', agent_type: 'general-purpose' });
  [s] = store.view().sessions;
  assert.equal(s.state, 'background', 'agent tools do not turn the session into "working"');
  // The agent reported back: the turn started on its own, so the UserPromptSubmit hook fires.
  clock.t += 5 * MIN;
  hook('UserPromptSubmit', { prompt: AGENT_REPORT });
  assert.equal(store.view().sessions[0].state, 'working');
  assert.equal(store.view().notice?.since, replied?.since, 'nobody has seen the reply yet, so its message stays');
  assert.equal(store.view().notice?.text, '');
  hook('Stop', { background_tasks: [], session_crons: [] });
  assert.equal(store.view().sessions[0].state, 'done');
  assert.equal(store.view().notice?.state, 'done');
  assert.equal(store.view().notice?.since, clock.t);
});

test('a watcher keeps running: each prompt from a person gets a REPLIED message, turns that start on their own do not', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'Watch the log and fix what breaks' });
  // A command that ran in the background during the turn has finished: its report joins the turn.
  hook('UserPromptSubmit', { prompt: COMMAND_REPORT });
  hook('Stop', { background_tasks: [WATCHER] });
  assert.equal(store.view().notice?.id, 's1', 'the turn still answers the person');
  store.dismiss('s1');
  assert.equal(store.view().notice, null);
  assert.equal(store.view().sessions[0].state, 'background', 'the session stays on the list after a tap');
  for (const prompt of [COMMAND_REPORT, AGENT_REPORT, 'Another Claude session sent a message:\n<cross-session-message from="x">hi</cross-session-message>']) {
    hook('UserPromptSubmit', { prompt });
    hook('PostToolUse', { tool_name: 'Edit' });
    hook('Stop', { background_tasks: [WATCHER] });
    assert.equal(store.view().notice, null, prompt);
  }
  // A person writes while Claude is working on a report.
  hook('UserPromptSubmit', { prompt: COMMAND_REPORT });
  hook('UserPromptSubmit', { prompt: 'And the tests?' });
  hook('Stop', { background_tasks: [WATCHER] });
  assert.equal(store.view().notice?.id, 's1');
  hook('UserPromptSubmit', { prompt: 'Thanks' });
  assert.equal(store.view().notice, null, 'a person at the computer has seen the reply');
});

test('the source field of the hook, when Claude Code sends it, tells who started the turn', () => {
  const { store, hook } = setup();
  const turn = (/** @type {object} */ extra) => {
    hook('UserPromptSubmit', extra);
    hook('Stop', { background_tasks: [WATCHER] });
    const { notice } = store.view();
    store.dismiss('s1');
    return notice !== null;
  };
  for (const source of ['user', 'sdk']) assert.equal(turn({ source, prompt: '<task-notification> what is this tag?' }), true, source);
  for (const source of ['system', 'loop_wakeup', 'schedule_wakeup']) assert.equal(turn({ source, prompt: 'Check CI' }), false, source);
});

test('an interrupted turn leaves no message, even about an earlier reply', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'Watch the log' });
  hook('Stop', { background_tasks: [WATCHER] });
  hook('UserPromptSubmit', { prompt: COMMAND_REPORT });
  hook('Interrupt');
  assert.equal(store.view().notice, null);
});

test('after an API error, the turn that continues the work still answers the person', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'Watch the log' });
  hook('StopFailure', { error: 'rate_limit' });
  hook('UserPromptSubmit', { source: 'system', prompt: 'Continue' });
  assert.equal(store.view().notice, null, 'the error is out of date, and there is no reply yet');
  hook('Stop', { background_tasks: [WATCHER] });
  assert.equal(store.view().notice?.state, 'background');
  assert.equal(store.view().notice?.error, null);
});

test('the REPLIED message survives a service restart', () => {
  const { clock, store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'Watch the log' });
  hook('Stop', { background_tasks: [WATCHER], session_crons: [{ schedule: '0 9 * * *', recurring: true, prompt: 'secret' }] });
  const saved = JSON.stringify(store.snapshot());
  assert.equal(saved.includes('secret'), false, 'scheduled prompts are not saved as text');
  const restored = new Store({ now: () => clock.t });
  restored.restore(JSON.parse(saved));
  assert.equal(restored.view().notice?.state, 'background');
});

test('several background tasks are counted; finished ones are not', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit');
  hook('Stop', {
    background_tasks: [
      { type: 'subagent', status: 'running', description: 'a' },
      { type: 'subagent', status: 'running', description: 'b' },
      { type: 'shell', status: 'running', description: 'npm run build' },
      { type: 'shell', status: 'completed', description: 'ls' },
    ],
  });
  assert.equal(store.view().sessions[0].text, 'Background: 2 agents, 1 command');
});

test('timer wake-up: "Wakes up at …" and REPLIED to the person, nothing after the run itself', () => {
  const { clock, store, hook } = setup();
  clock.t = new Date(2026, 11, 16, 14, 20, 30).getTime();
  const prompt = `check CI ${'and the logs '.repeat(100)}`;
  const clipped = `${prompt.slice(0, 1000)}… [+${prompt.length - 1000} chars]`; // as in the Stop hook
  hook('UserPromptSubmit', { prompt: '/loop check CI' });
  hook('Stop', { background_tasks: [], session_crons: [{ id: 'c1', schedule: '37 14 16 12 *', recurring: false, prompt: clipped }] });
  const [s] = store.view().sessions;
  assert.equal(s.state, 'sleeping');
  assert.equal(s.text, 'Wakes up at 14:37');
  assert.equal(store.view().notice?.state, 'sleeping');
  assert.equal(store.view().notice?.text, 'Wakes up at 14:37');
  assert.equal(store.view().counts.working, 1);
  store.dismiss('s1');
  clock.t = new Date(2026, 11, 16, 14, 37, 5).getTime();
  hook('UserPromptSubmit', { prompt });
  assert.equal(store.view().sessions[0].state, 'working');
  hook('Stop', { session_crons: [{ id: 'c2', schedule: '47 14 16 12 *', recurring: false, prompt: '<<autonomous-loop-dynamic>>' }] });
  assert.equal(store.view().notice, null);
  hook('UserPromptSubmit', { prompt: '# Autonomous loop check\n\nYou are being invoked on a timer' });
  hook('Stop', { session_crons: [{ id: 'c3', schedule: '57 14 16 12 *', recurring: false, prompt: '<<autonomous-loop-dynamic>>' }] });
  assert.equal(store.view().notice, null);
});

test('scheduled tasks: the next run', () => {
  const { clock, store, hook } = setup();
  clock.t = new Date(2026, 11, 16, 23, 58).getTime();
  hook('UserPromptSubmit');
  hook('Stop', { session_crons: [{ schedule: '0 9 * * *', recurring: true }, { schedule: '*/30 * * * *', recurring: true }] });
  assert.equal(store.view().sessions[0].text, 'Next run tomorrow at 00:00');
});

test("a background agent's tool does not close the main conversation's overlay", () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit');
  hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'npm test' } });
  hook('PostToolUse', { tool_name: 'Read', agent_id: 'a1' });
  assert.equal(store.view().alert?.text, 'Allow Bash: npm test');
  hook('PostToolUse', { tool_name: 'Bash' });
  assert.equal(store.view().alert, null);
});

test('an agent asks for permission after the turn ended: an overlay, then "background" again', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit');
  hook('Stop', { background_tasks: [{ type: 'subagent', status: 'running', description: 'Build the report' }] });
  hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'make' }, agent_id: 'a1' });
  assert.equal(store.view().alert?.text, 'Allow Bash: make');
  hook('PostToolUse', { tool_name: 'Bash', agent_id: 'a1' });
  const [s] = store.view().sessions;
  assert.equal(s.state, 'background');
  assert.equal(s.text, 'Background agent: Build the report');
});

test('claude agents does not mark a session that is waiting for background work as finished', () => {
  const { clock, store, hook } = setup();
  hook('UserPromptSubmit');
  hook('Stop', { background_tasks: [{ type: 'subagent', status: 'running' }] });
  clock.t += 5 * MIN;
  const agents = [{ sessionId: 's1', status: 'idle', cwd: '/home/u/projects/frontend' }];
  for (let i = 0; i < 3; i++) store.applyAgents(agents);
  assert.equal(store.view().sessions[0].state, 'background');
  assert.equal(store.view().sessions[0].text, 'Background agent');
});

test('the project is the folder where the session started, even after Claude moved into a subfolder', () => {
  const transcript = '/home/u/.claude/projects/-home-u-projects-webshop/4d08.jsonl';
  assert.equal(projectRoot('/home/u/projects/webshop/src/components/cart', transcript), '/home/u/projects/webshop');
  assert.equal(projectRoot('/home/u/projects/webshop', transcript), '/home/u/projects/webshop');
  assert.equal(projectRoot('/home/u/.local/state/x', '/c/projects/-home-u--local-state/1.jsonl'), '/home/u/.local/state', 'a dot is encoded as a hyphen too');
  assert.equal(projectRoot('/tmp/build', transcript), null);
  assert.equal(projectRoot('/home/u/projects/x', undefined), null);

  const { store, hook } = setup();
  hook('UserPromptSubmit', { cwd: '/home/u/projects/webshop/src/components/cart', transcript_path: transcript });
  assert.equal(store.view().sessions[0].project, 'webshop');
});

test('the folder from claude agents fixes a project known only by its subfolder', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', { cwd: '/home/u/projects/shop/src/components/cart' });
  assert.equal(store.view().sessions[0].project, 'cart');
  store.applyAgents([{ sessionId: 's1', status: 'busy', cwd: '/home/u/projects/shop' }]);
  assert.equal(store.view().sessions[0].project, 'shop');
});

test('waiting sessions come first, the longest wait at the very top', () => {
  const { clock, store, hook } = setup();
  for (const id of ['a', 'b', 'c']) hook('UserPromptSubmit', {}, id);
  hook('Stop', {}, 'c');
  clock.t += 1000;
  hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls' } }, 'b');
  clock.t += 1000;
  hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'pwd' } }, 'a');
  const v = store.view();
  assert.deepEqual(v.sessions.map((s) => s.id), ['b', 'a', 'c']);
  assert.equal(v.alert?.id, 'b');
  assert.equal(v.alert?.more, 1);
});

test('an overlay dismissed with a tap comes back after 5 minutes', () => {
  const { clock, store, hook } = setup();
  hook('UserPromptSubmit');
  hook('PermissionRequest', { tool_name: 'Write', tool_input: { file_path: '/x/y/app.ts' } });
  store.dismiss('s1');
  assert.equal(store.view().alert, null);
  clock.t += 4 * MIN;
  assert.equal(store.view().alert, null);
  clock.t += 1 * MIN;
  assert.equal(store.view().alert?.text, 'Allow Write: app.ts');
});

test('changes go out only when the screen actually changes', () => {
  const { clock, store, hook } = setup();
  let changes = 0;
  store.on('change', () => changes++);
  hook('UserPromptSubmit');
  hook('PreToolUse', { tool_name: 'Read' });
  hook('PostToolUse', { tool_name: 'Read' });
  assert.equal(changes, 1);
  clock.t += 10_000;
  store.tick();
  assert.equal(changes, 1);
});

test('limits from the status line', () => {
  const { store } = setup();
  store.applyStatusline({
    session_id: 'x',
    rate_limits: { five_hour: { used_percentage: 58.4, resets_at: 1_800_000_000 }, seven_day: { used_percentage: 17, resets_at: 1_800_500_000 } },
  });
  const l = store.view().limits;
  assert.equal(l?.fiveHour?.pct, 58.4);
  assert.equal(l?.fiveHour?.resetsAt, 1_800_000_000_000);
  assert.equal(store.statusText(), '5h 58% · 7d 17%');
});

test('the session title comes from claude agents and the status line', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit');
  store.applyAgents([{ sessionId: 's1', name: 'Refactor the order form', status: 'busy', pid: 42, cwd: '/x', kind: 'interactive' }]);
  assert.equal(store.view().sessions[0].title, 'Refactor the order form');
  store.applyStatusline({ session_id: 's1', session_name: 'New title' });
  assert.equal(store.view().sessions[0].title, 'New title');
});

test('a closed session disappears after two polls without it', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit');
  store.applyAgents([{ sessionId: 's1', status: 'busy' }]);
  store.applyAgents([]);
  assert.equal(store.view().sessions.length, 1);
  store.applyAgents([]);
  assert.equal(store.view().sessions.length, 0);
  assert.equal(store.view().last?.project, 'frontend');
});

test('sessions without our hooks (for example, steps of a `claude -p` pipeline) stay off the screen', () => {
  const { store } = setup();
  store.applyAgents([{ sessionId: 'p-1', status: 'busy', cwd: '/tmp/pipeline/1', name: 'step-1' }]);
  assert.equal(store.view().sessions.length, 0);
});

test('a lost Stop: idle in claude agents after a minute of silence means DONE', () => {
  const { clock, store, hook } = setup();
  hook('UserPromptSubmit');
  clock.t += 2 * MIN;
  store.applyAgents([{ sessionId: 's1', status: 'idle' }]);
  assert.equal(store.view().sessions[0].state, 'working');
  store.applyAgents([{ sessionId: 's1', status: 'idle' }]);
  assert.equal(store.view().sessions[0].state, 'done');
});

test('saving and restoring the state', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit');
  hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'make' } });
  const copy = new Store({ now: store.now });
  copy.restore(JSON.parse(JSON.stringify(store.snapshot())));
  assert.equal(copy.view().alert?.text, 'Allow Bash: make');
});

test('limits from the /usage report when the status line is silent', () => {
  const { store } = setup();
  store.applyUsage({
    five_hour: null,
    seven_day: { utilization: 11, utilization_precise: 10.9, resets_at: '2026-12-21T21:00:00.990442+00:00' },
  });
  const { limits } = store.view();
  assert.equal(limits?.fiveHour, null);
  assert.deepEqual(limits?.sevenDay, { pct: 11, resetsAt: Date.parse('2026-12-21T21:00:00.990Z') });
  assert.equal(limits?.source, 'usage');
  store.applyUsage({ five_hour: null, seven_day: null });
  assert.equal(store.view().limits?.sevenDay?.pct, 11, 'an empty report does not erase known limits');
});

/** A `model_scoped` entry from the /usage report. @param {number} utilization */
const fableEntry = (utilization) => ({ display_name: 'Fable', utilization, utilization_precise: utilization - 0.1, resets_at: '2026-12-21T21:00:00+00:00' });

test('the Fable limit comes from the /usage report, and status line updates keep it', () => {
  const { clock, store } = setup();
  store.applyUsage({
    five_hour: { utilization: 20, resets_at: '2026-12-16T18:00:00+00:00' },
    seven_day: { utilization: 54, resets_at: '2026-12-21T21:00:00+00:00' },
    model_scoped: [{ display_name: 'Opus', utilization: 5, resets_at: null }, fableEntry(36)],
  });
  const fable = { pct: 36, resetsAt: Date.parse('2026-12-21T21:00:00Z'), updatedAt: clock.t };
  assert.deepEqual(store.view().limits?.fable, fable);
  assert.equal(store.statusText(), '5h 20% · 7d 54% · Fable 36%');
  clock.t += MIN;
  store.applyStatusline({ session_id: 'x', rate_limits: { seven_day: { used_percentage: 55, resets_at: 1_800_500_000 } } });
  assert.equal(store.view().limits?.updatedAt, clock.t);
  assert.deepEqual(store.view().limits?.fable, fable, 'with the time of the report, not of the status line');
});

test('while the status line is active, the /usage report updates only the Fable limit', () => {
  const { store } = setup();
  store.applyStatusline({
    session_id: 'x',
    rate_limits: { five_hour: { used_percentage: 58.4, resets_at: 1_800_000_000 }, seven_day: { used_percentage: 17, resets_at: 1_800_500_000 } },
  });
  store.applyUsage({ five_hour: null, seven_day: { utilization: 18, resets_at: null }, model_scoped: [fableEntry(36)] }, { fableOnly: true });
  const { limits } = store.view();
  assert.equal(limits?.fiveHour?.pct, 58.4, 'the report can lack the 5-hour window');
  assert.equal(limits?.sevenDay?.pct, 17);
  assert.equal(limits?.source, 'statusline');
  assert.equal(limits?.fable?.pct, 36);
});

test('the Fable limit goes away only when the report lists the per-model limits without it', () => {
  const { store } = setup();
  const seven_day = { utilization: 54, resets_at: null };
  store.applyUsage({ seven_day });
  assert.equal(store.view().limits?.fable, null);
  store.applyUsage({ seven_day, model_scoped: [fableEntry(36)] });
  store.applyUsage({ seven_day });
  assert.equal(store.view().limits?.fable?.pct, 36, 'no list means that nothing is known about it right now');
  store.applyUsage({ seven_day, model_scoped: [] });
  assert.equal(store.view().limits?.fable, null);
});
