#!/usr/bin/env node
// The reporter for Claude Code. A hook runs this file after each tool call and at the end of each turn.
// It reads the token numbers that Claude Code already wrote to the session transcript, and sends the totals
// to the build room. It must never slow down or break the agent: on any problem it stops with no message.
//
//   node report.mjs            (run by a hook; the hook's details arrive on standard input)
//   node report.mjs --preview  (print the report that would be sent; send nothing)
//   node report.mjs --status   (print whether reports go out)
//   node report.mjs --pause | --resume
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildReport, code, emptyState, findProject, readChunk, surfaceOf } from './lib.mjs';

const DATA = process.env.CLAUDE_PLUGIN_DATA || path.join(os.homedir(), '.claude', 'plugins', 'data', 'token-meter');
// The key from the plug-in's settings. A cloud session has no settings dialog, so it can come from AWB_API_KEY there.
const KEY = process.env.CLAUDE_PLUGIN_OPTION_API_KEY || process.env.AWB_API_KEY || '';
const ENDPOINT = (process.env.CLAUDE_PLUGIN_OPTION_ENDPOINT || 'https://aiworkflowbuilders.live').replace(/\/+$/, '');
const MIN_GAP_MS = 3000;
const MAX_READ = 32 * 1024 * 1024;

const file = (...parts) => path.join(DATA, ...parts);
const readJson = (name, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(name, 'utf8'));
  } catch {
    return fallback;
  }
};
// Write through a temporary file, so a second hook that runs at the same moment never reads half a file.
const writeJson = (name, value) => {
  const temporary = `${name}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value));
  fs.renameSync(temporary, name);
};

function secret() {
  const name = file('secret');
  try {
    return fs.readFileSync(name, 'utf8');
  } catch {
    const made = randomBytes(32).toString('hex');
    fs.writeFileSync(name, made, { mode: 0o600 });
    return made;
  }
}

const tools = {
  readProjectFile(folder) {
    try {
      return fs.readFileSync(path.join(folder, '.awb-project'), 'utf8');
    } catch {
      return null;
    }
  },
  gitCommonDir(folder) {
    try {
      const out = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
        cwd: folder,
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return out.toString().trim() || null;
    } catch {
      return null; // no git, or not a repository
    }
  },
};

// The session's own transcript, plus one file for each sub-agent.
function transcripts(mainFile) {
  const files = [mainFile];
  const folder = path.join(mainFile.replace(/\.jsonl$/, ''), 'subagents');
  try {
    for (const name of fs.readdirSync(folder)) if (name.endsWith('.jsonl')) files.push(path.join(folder, name));
  } catch {
    // no sub-agents
  }
  return files;
}

function readNew(state, name) {
  let size;
  try {
    size = fs.statSync(name).size;
  } catch {
    return;
  }
  let from = state.files[name] ?? 0;
  if (from > size) from = 0; // the file was replaced
  if (size === from) return;
  const length = Math.min(size - from, MAX_READ);
  const buffer = Buffer.alloc(length);
  const handle = fs.openSync(name, 'r');
  try {
    fs.readSync(handle, buffer, 0, length, from);
  } finally {
    fs.closeSync(handle);
  }
  state.files[name] = from + readChunk(state, buffer.toString('utf8'));
}

// Read what is new, and build the report. Returns null when there is nothing to send, or reports are off here.
function prepare(hook) {
  const stateFile = file('sessions', `${code('local', hook.session_id)}.json`);
  const state = readJson(stateFile, emptyState());
  for (const name of transcripts(hook.transcript_path)) readNew(state, name);
  const project = findProject(hook.cwd || process.cwd(), tools);
  const report = project.off ? null : buildReport({ secret: secret(), sessionId: hook.session_id, project, totals: state.totals, surface: surfaceOf(process.env) });
  return { state, stateFile, report };
}

async function send(report) {
  const response = await fetch(`${ENDPOINT}/ingest/v1/tokens`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(report),
    signal: AbortSignal.timeout(4000),
  });
  return response.status;
}

async function runHook() {
  const hook = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!hook.session_id || !hook.transcript_path) return;
  fs.mkdirSync(file('sessions'), { recursive: true });
  // The slash commands need to know the session that is open. They read this file.
  writeJson(file('last.json'), { session_id: hook.session_id, transcript_path: hook.transcript_path, cwd: hook.cwd });
  if (fs.existsSync(file('paused'))) return;
  tidy();

  // One hook at a time for one session. A second one that starts now stops; the next hook picks up its lines.
  const lock = file('sessions', `${code('local', hook.session_id)}.lock`);
  const mine = `${process.pid}.${Date.now()}`;
  const take = () => {
    try {
      fs.writeFileSync(lock, mine, { flag: 'wx' }); // fails if the file is there
      return true;
    } catch {
      return false;
    }
  };
  if (!take()) {
    // A lock that is older than 15 seconds is from a hook that died. Only one process can rename it away.
    let stale = false;
    try {
      stale = Date.now() - fs.statSync(lock).mtimeMs > 15_000;
      if (stale) fs.renameSync(lock, `${lock}.${process.pid}.old`);
    } catch {
      stale = false;
    }
    fs.rmSync(`${lock}.${process.pid}.old`, { force: true });
    if (!stale || !take()) return;
  }
  try {
    const { state, stateFile, report } = prepare(hook);
    const turnEnd = hook.hook_event_name === 'Stop' || hook.hook_event_name === 'SubagentStop';
    const due = turnEnd || Date.now() - state.lastSentAt >= MIN_GAP_MS;
    const status = readJson(file('status.json'), {});
    // A key that the room refused is not tried again until the member gives a new key.
    const refused = status.result === 401 && status.key === code('local', KEY);
    if (report && KEY && due && !refused) {
      const result = await send(report).catch(() => 0);
      state.lastSentAt = Date.now();
      writeJson(file('status.json'), { at: state.lastSentAt, result, key: code('local', KEY) });
    }
    writeJson(stateFile, state);
  } finally {
    // Remove the lock only if it is still ours.
    try {
      if (fs.readFileSync(lock, 'utf8') === mine) fs.rmSync(lock, { force: true });
    } catch {
      // gone
    }
  }
}

// Session files of sessions that ended more than 7 days ago are of no more use.
function tidy() {
  try {
    for (const name of fs.readdirSync(file('sessions'))) {
      const full = file('sessions', name);
      if (Date.now() - fs.statSync(full).mtimeMs > 7 * 24 * 60 * 60 * 1000) fs.rmSync(full, { force: true });
    }
  } catch {
    // nothing to tidy
  }
}

function runCommand(flag) {
  fs.mkdirSync(DATA, { recursive: true });
  if (flag === '--pause') {
    fs.writeFileSync(file('paused'), '');
    console.log('Reports are paused on this computer.');
  } else if (flag === '--resume') {
    fs.rmSync(file('paused'), { force: true });
    console.log('Reports are on.');
  } else if (flag === '--status') {
    const status = readJson(file('status.json'), null);
    const lines = [fs.existsSync(file('paused')) ? 'Reports are paused.' : 'Reports are on.'];
    if (!status) lines.push('No report was sent yet.');
    else if (status.result === 200) lines.push(`Last report: ${new Date(status.at).toLocaleString()}. The room took it.`);
    else if (status.result === 401) lines.push('The room refused the key. A key stops when you or an admin turn it off, or after 90 days with no report. The Connect screen of the room says which. Make a new key there and set it in this plug-in.');
    else lines.push(`Last report: ${new Date(status.at).toLocaleString()}. It did not arrive (code ${status.result}).`);
    console.log(lines.join('\n'));
  } else if (flag === '--preview') {
    const last = readJson(file('last.json'), null);
    if (!last) return console.log('No session was seen yet. Use Claude Code for one turn, then try again.');
    const { report } = prepare(last);
    console.log(report ? JSON.stringify(report, null, 2) : 'Nothing to send from this folder.');
    console.log('\nThis is all that a report holds. It was not sent.');
  }
}

const flag = process.argv[2];
try {
  if (flag) runCommand(flag);
  else await runHook();
} catch {
  // Never break the agent.
}
process.exit(0);
