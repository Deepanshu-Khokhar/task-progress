// Host service for the Task Progress extension.
// GET /health  - readiness for the host
// GET /status  - rows for the Work Status section (sessionId in the query)
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PORT = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const TOKEN = process.env.OPENCHAMBER_SERVICE_TOKEN || '';
const STATE_HOME = process.env.TASK_PROGRESS_HOME
  || join(homedir(), '.local', 'state', 'openchamber-task-progress');
const STATE_FILE = join(STATE_HOME, 'state.json');

if (!Number.isInteger(PORT) || PORT <= 0) {
  console.error('OPENCHAMBER_SERVICE_PORT is missing');
  process.exit(1);
}
if (!TOKEN) {
  console.error('OPENCHAMBER_SERVICE_TOKEN is missing');
  process.exit(1);
}

const cut = (value, max) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : '');
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

// Read by the agent in every session, so the bar starts without being asked.
// Plain fetch to the host instead of the SDK helper (createServiceHost.setInstructions
// sends the same POST /service/call { method: 'instructions.set', input }).
const INSTRUCTION = [
  'Task progress: the user watches the Task Progress bar in Work Status. For every multi-step task, call the task_progress tool when the task starts (percent 0-10), after each significant step (raise it to the share actually finished), when new work appears (lower it, e.g. 30 -> 27, for a bug, a failing test or a missed requirement), and set 100 only when the work is verified done. Keep label the same across calls for one task and change it when a new task starts. One call per step.',
  'A bar left at 0, or one that never moves, reads to the user as a stalled task.',
].join(' ');
const CALLBACK = (process.env.OPENCHAMBER_HOST_CALLBACK_URL || '').replace(/\/+$/, '');
let instructionsPublished = false;
let lastInstructionAttempt = 0;

const publishInstructions = async () => {
  if (instructionsPublished || !CALLBACK) return;
  if (Date.now() - lastInstructionAttempt < 30_000) return;
  lastInstructionAttempt = Date.now();
  try {
    const response = await fetch(`${CALLBACK}/service/call`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'instructions.set', input: { directory: null, text: INSTRUCTION } }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await response.json().catch(() => null);
    if (response.ok && body?.result !== undefined) {
      instructionsPublished = true;
      return;
    }
    console.error(`instructions.set refused: HTTP ${response.status}`, body?.error?.message || '');
  } catch (error) {
    console.error('instructions.set unreachable:', error?.message || error);
  }
};

const readState = async () => {
  try {
    const parsed = JSON.parse(await readFile(STATE_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
      return parsed;
    }
  } catch {
    // No state yet, or the file is mid-write on another path: show the empty bar.
  }
  return { sessions: {} };
};

const ago = (timestamp) => {
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 100);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
};

const pickEntry = (state, sessionId) => {
  if (sessionId) {
    if (state.sessions[sessionId]) return state.sessions[sessionId];
    // The plugin records under "global" when OpenCode gives it no session id.
    return state.sessions.global ?? null;
  }
  return state.sessions.global
    ?? (state.latest ? state.sessions[state.latest] ?? null : null);
};

const emptyView = () => ({
  rows: [
    {
      kind: 'line',
      id: 'progress',
      label: 'Task progress',
      content: { kind: 'bar', value: 0, tone: 'muted' },
      value: '0%',
      valueTone: 'muted',
    },
    {
      kind: 'note',
      id: 'hint',
      text: 'No progress reported yet. The agent sets it with the task_progress tool.',
      tone: 'muted',
    },
  ],
});

const viewFor = (state, sessionId) => {
  const entry = pickEntry(state, sessionId);
  if (!entry || !Number.isFinite(entry.percent)) return emptyView();

  const percent = Math.round(clamp(entry.percent, 0, 100));
  const peak = Number.isFinite(entry.peak) ? Math.round(clamp(entry.peak, 0, 100)) : percent;
  const dropped = percent < peak;
  const tone = percent >= 100 ? 'success' : dropped ? 'warning' : 'accent';

  const line = {
    kind: 'line',
    id: 'progress',
    label: cut(entry.label, 60) || 'Task progress',
    content: { kind: 'bar', value: percent, tone },
    value: `${percent}%`,
    valueTone: tone,
  };
  const note = cut(entry.note, 300);
  if (note) line.tooltip = cut(note, 200);
  if (dropped) line.badge = { label: `\u2193 from ${peak}%`, tone: 'warning' };

  const parts = [];
  if (note) parts.push(note);
  if (Number.isFinite(entry.updatedAt)) parts.push(`updated ${ago(entry.updatedAt)}`);
  const detail = cut(parts.join(' \u00b7 '), 300) || 'Reported by the agent.';

  return {
    rows: [
      line,
      { kind: 'note', id: 'detail', text: detail, tone: dropped ? 'warning' : 'muted' },
    ],
  };
};

const server = createServer(async (req, res) => {
  const send = (status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(text),
    });
    res.end(text);
  };

  if (!req.headers.authorization?.startsWith('Bearer ')) {
    send(401, { message: 'Unauthorized' });
    return;
  }

  let url;
  try {
    url = new URL(req.url || '/', 'http://127.0.0.1');
  } catch {
    send(400, { message: 'Bad request' });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    send(200, { ok: true });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/status') {
    void publishInstructions();
    const state = await readState();
    send(200, viewFor(state, url.searchParams.get('sessionId') || ''));
    return;
  }

  send(404, { message: 'Not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`task-progress service on 127.0.0.1:${PORT}`);
  void publishInstructions();
  // The capability may be approved after this process started: retry until it lands.
  setInterval(() => { void publishInstructions(); }, 30_000).unref();
});
