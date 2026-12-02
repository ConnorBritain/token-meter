// The parts of the reporter that have no side effects: read a transcript, find the project, build the report.
// report.mjs does the files and the network. Tests are in reporter/test/.
import { createHmac } from 'node:crypto';
import path from 'node:path';

export const CLIENT_VERSION = '0.3.0';
export const SOURCE = 'claude-code';

const zero = () => ({ input: 0, output: 0, cache_write: 0, cache_read: 0 });

// What the reporter remembers for one session, between runs of the hook.
export function emptyState() {
  return {
    files: {}, // transcript file -> how many bytes were read
    seen: {}, // reply id -> the usage that was counted for it
    totals: {}, // model -> running totals for this session
    lastSentAt: 0,
  };
}

function usageOf(line) {
  const usage = line?.message?.usage;
  if (line?.type !== 'assistant' || !usage) return null;
  const number = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);
  return {
    // The id of the reply. Every line of one reply has the same one. (A line's own `uuid` differs on each line,
    // so it must not be part of this id.) A reply with no id at all is counted by its line.
    id: line.message.id || line.requestId ? `${line.message.id ?? ''}|${line.requestId ?? ''}` : `line:${line.uuid ?? ''}`,
    model: String(line.message.model ?? 'unknown').replace(/[^A-Za-z0-9._:-]/g, '-').slice(0, 60) || 'unknown',
    counts: {
      input: number(usage.input_tokens),
      output: number(usage.output_tokens),
      cache_write: number(usage.cache_creation_input_tokens),
      cache_read: number(usage.cache_read_input_tokens),
    },
  };
}

// Add the new part of one transcript file to the state.
// Claude Code writes one model reply on several lines, each with the same usage numbers (seen on a real transcript:
// up to 10 lines for one reply). So each reply id is counted one time, and only its growth is added.
// Returns how many bytes of `text` were used. A last line with no line end is left for the next run.
export function readChunk(state, text) {
  const end = text.lastIndexOf('\n');
  if (end < 0) return 0;
  for (const raw of text.slice(0, end).split('\n')) {
    if (!raw.includes('"usage"')) continue;
    let line;
    try {
      line = JSON.parse(raw);
    } catch {
      continue;
    }
    const usage = usageOf(line);
    if (!usage || usage.model === '-synthetic-') continue;
    const before = state.seen[usage.id] ?? [0, 0, 0, 0];
    const now = [usage.counts.input, usage.counts.output, usage.counts.cache_write, usage.counts.cache_read];
    state.totals[usage.model] ??= zero();
    const totals = state.totals[usage.model];
    totals.input += Math.max(0, now[0] - before[0]);
    totals.output += Math.max(0, now[1] - before[1]);
    totals.cache_write += Math.max(0, now[2] - before[2]);
    totals.cache_read += Math.max(0, now[3] - before[3]);
    state.seen[usage.id] = now.map((value, index) => Math.max(value, before[index]));
  }
  return Buffer.byteLength(text.slice(0, end + 1));
}

// A short code that stands for a private value. The secret stays on this computer, so the server cannot work the value out.
export function code(secret, value) {
  return createHmac('sha256', secret).update(value).digest('base64url').slice(0, 24);
}

// Find the project for a folder. `tools` gives the two things that touch the computer, so tests can replace them:
//   readProjectFile(folder) -> the text of ".awb-project" in that folder, or null
//   gitCommonDir(folder)    -> the git folder that all worktrees of the repository share, or null
// Returns { off: true } when the member turned reports off for this folder.
export function findProject(folder, tools) {
  for (let at = path.resolve(folder); ; at = path.dirname(at)) {
    const text = tools.readProjectFile(at);
    if (text !== null) {
      const name = text.split('\n')[0].trim();
      if (name.toLowerCase() === 'off') return { off: true };
      if (name) return { off: false, label: name.slice(0, 60), place: `name:${name.toLowerCase()}` };
    }
    if (path.dirname(at) === at) break;
  }
  const common = tools.gitCommonDir(folder);
  if (common) {
    // "/code/my-app/.git" names the repository "my-app". A bare repository "/srv/my-app.git" also gives "my-app".
    const root = path.basename(common) === '.git' ? path.dirname(common) : common.replace(/\.git$/, '');
    return { off: false, label: path.basename(root).slice(0, 60) || 'project', place: `git:${common}` };
  }
  const resolved = path.resolve(folder);
  return { off: false, label: path.basename(resolved).slice(0, 60) || 'project', place: `folder:${resolved}` };
}

// Where this session runs, from variables that Claude Code sets (code.claude.com/docs, read 1 December 2026):
// CLAUDE_CODE_REMOTE is "true" in a cloud session (claude.ai/code, also when started from the mobile app);
// CLAUDE_CODE_BRIDGE_SESSION_ID is set when a local session has Remote Control connected.
// Remote Control can be driven from a phone or from a different computer; nothing here can tell which.
export function surfaceOf(env) {
  if (env.CLAUDE_CODE_REMOTE === 'true') return 'cloud';
  if (env.CLAUDE_CODE_BRIDGE_SESSION_ID) return 'remote_control';
  return 'local';
}

// Build the report. This is the only place that decides what leaves the computer.
// It holds counts, a model name, the private project name, two short codes, and where the session runs. Nothing else:
// no prompt, no reply, no file path, no folder, no repository address, no branch, no email.
export function buildReport({ secret, sessionId, project, totals, surface = 'local' }) {
  const events = Object.entries(totals)
    .filter(([, counts]) => counts.input + counts.output + counts.cache_write + counts.cache_read > 0)
    .map(([model, counts]) => ({
      kind: 'counter',
      session: code(secret, `session:${sessionId}`),
      model,
      project: project.label,
      source_key: code(secret, project.place),
      input: counts.input,
      output: counts.output,
      cache_write: counts.cache_write,
      cache_read: counts.cache_read,
    }));
  return events.length > 0 ? { source: SOURCE, client_version: CLIENT_VERSION, surface, events } : null;
}
