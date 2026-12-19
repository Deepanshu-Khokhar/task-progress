// OpenCode plugin for the Task Progress extension.
// Registers the `task_progress` tool, which records progress in a state file
// that the extension's local service reads for the Work Status section.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const STATE_HOME = process.env.TASK_PROGRESS_HOME
  || join(homedir(), '.local', 'state', 'openchamber-task-progress');
const STATE_FILE = join(STATE_HOME, 'state.json');
const MAX_SESSIONS = 64;
const HISTORY_LIMIT = 20;
const GLOBAL_KEY = 'global';

const clampPercent = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(Math.min(100, Math.max(0, n)));
};

const clean = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

const prune = (sessions) => {
  const keys = Object.keys(sessions);
  if (keys.length <= MAX_SESSIONS) return;
  keys.sort((a, b) => (sessions[b]?.updatedAt ?? 0) - (sessions[a]?.updatedAt ?? 0));
  for (const key of keys.slice(MAX_SESSIONS + 1)) delete sessions[key];
};

const readState = async () => {
  try {
    const parsed = JSON.parse(await readFile(STATE_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
      return parsed;
    }
  } catch {
    // Missing or unreadable state starts fresh.
  }
  return { latest: null, sessions: {} };
};

const writeState = async (sessionKey, input) => {
  const percent = clampPercent(input?.percent);
  if (percent === null) throw new Error('percent must be a number from 0 to 100');
  const label = clean(input?.label, 80);
  const note = clean(input?.note, 300);

  await mkdir(STATE_HOME, { recursive: true });
  const state = await readState();
  const previous = state.sessions[sessionKey] ?? {};
  // A changed label means a new task: its high-water mark starts over.
  const sameTask = !label || !previous.label || label === previous.label;
  const peak = sameTask && Number.isFinite(previous.peak)
    ? Math.min(previous.peak, percent)
    : percent;
  const now = Date.now();
  const history = [...(previous.history ?? []), { percent, at: now }];

  state.sessions[sessionKey] = {
    percent,
    peak,
    label: label || previous.label || '',
    note,
    history: history.slice(0, HISTORY_LIMIT),
    updatedAt: now,
  };
  state.latest = sessionKey;
  prune(state.sessions);

  await writeFile(STATE_FILE, JSON.stringify(state), 'utf8');

  return { percent, peak, dropped: percent < peak };
};

const DESCRIPTION = [
  'Report how much of the current task is done, so the user\'s Task Progress bar stays accurate.',
  'Call it when a multi-step task starts (0-10), after each significant step (raise it by the real share done),',
  'and when new work appears: a bug, a failing test, a missed requirement.',
  'When new work appears, lower the percent by the work it adds (30 -> 27) instead of leaving it high;',
  'the bar shows that it moved backward. Call it with 100 only when the task is verified done.',
  'Call it at most once per step, not on every small action.',
].join(' ');

const INPUT_SCHEMA = {
  type: 'object',
  properties: {
    percent: {
      type: 'integer',
      minimum: 0,
      maximum: 100,
      description: 'Whole task completion, 0 to 100. Lower it when new work appears.',
    },
    label: {
      type: 'string',
      description: 'Short name of the task ("Fix login redirect"). Keep it the same across calls; change it when a new task starts.',
    },
    note: {
      type: 'string',
      description: 'One short line on what just happened or what is left; shown under the bar.',
    },
  },
  required: ['percent'],
  additionalProperties: false,
};

const plugin = {
  id: 'task-progress',
  setup: async (ctx) => {
    await ctx.tool.transform((tools) => {
      tools.add({
        name: 'task_progress',
        description: DESCRIPTION,
        options: { codemode: false },
        input: INPUT_SCHEMA,
        async execute(input, context) {
          const sessionID = context && typeof context.sessionID === 'string' && context.sessionID
            ? context.sessionID
            : GLOBAL_KEY;
          const result = await writeState(sessionID, input);
          const parts = [`Task progress: ${result.percent}%`];
          if (result.dropped) parts.push(`(down from ${result.peak}%)`);
          const label = clean(input?.label, 80);
          if (label) parts.push(`- ${label}`);
          return { content: parts.join(' ') };
        },
      });
    });
  },
};

export default plugin;
