// The reporter for Claude Code: what it counts, what it sends, and how it finds the project.
// Run with: npm test
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildReport, CLIENT_VERSION, emptyState, findProject, readChunk, surfaceOf } from '../plugins/token-meter/scripts/lib.mjs';

// One line of a Claude Code transcript, in the shape seen on a real computer on 1 Dec 2026.
const reply = (id, usage, extra = {}) =>
  JSON.stringify({
    type: 'assistant',
    uuid: `uuid-${Math.random()}`,
    requestId: `req-${id}`,
    sessionId: 'session-1',
    cwd: '/Users/ada/clients/acme-secret-audit',
    gitBranch: 'feature/secret-branch',
    message: {
      id: `msg-${id}`,
      model: 'claude-test-1',
      content: [{ type: 'text', text: 'SECRET REPLY TEXT about the acme merger' }],
      usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, ...usage },
    },
    ...extra,
  });
const userLine = JSON.stringify({ type: 'user', message: { content: 'SECRET PROMPT TEXT: here is my password hunter2' } });
const noTools = { readProjectFile: () => null, gitCommonDir: () => null };

// WHY: Claude Code writes one model reply on several lines with the same numbers (up to 10 on a real transcript). A reporter that adds each line reports about 3 times the real tokens, and the room's total is false.
test('one reply that is written on many lines is counted one time', () => {
  const state = emptyState();
  const lines = [
    userLine,
    reply('a', { input_tokens: 10, output_tokens: 200, cache_creation_input_tokens: 30, cache_read_input_tokens: 4000 }),
    reply('a', { input_tokens: 10, output_tokens: 200, cache_creation_input_tokens: 30, cache_read_input_tokens: 4000 }),
    reply('a', { input_tokens: 10, output_tokens: 200, cache_creation_input_tokens: 30, cache_read_input_tokens: 4000 }),
    reply('b', { input_tokens: 5, output_tokens: 100 }),
  ];
  readChunk(state, `${lines.join('\n')}\n`);
  assert.deepEqual(state.totals, { 'claude-test-1': { input: 15, output: 300, cache_write: 30, cache_read: 4000 } });
});

// WHY: the hook runs many times in one session. If it read the file from the start each time, or lost a half-written last line, the total would be wrong or would never settle.
test('reading the file in parts gives the same totals as reading it in one go', () => {
  const lines = [
    reply('a', { output_tokens: 200 }),
    reply('b', { output_tokens: 300 }),
    reply('b', { output_tokens: 300 }),
    reply('c', { output_tokens: 50, cache_read_input_tokens: 9 }),
  ];
  const whole = emptyState();
  readChunk(whole, `${lines.join('\n')}\n`);

  const parts = emptyState();
  const text = `${lines.join('\n')}\n`;
  // The first read ends in the middle of the third line: that line must wait for the next read.
  const cut = text.indexOf(lines[2]) + 20;
  const used = readChunk(parts, text.slice(0, cut));
  assert.equal(used, Buffer.byteLength(`${lines[0]}\n${lines[1]}\n`), 'only whole lines are used');
  readChunk(parts, text.slice(used));
  // A third read of lines that were already counted (a copied history) adds nothing.
  readChunk(parts, text);
  assert.deepEqual(parts.totals, whole.totals);
  assert.deepEqual(whole.totals['claude-test-1'], { input: 0, output: 550, cache_write: 0, cache_read: 9 });
});

// WHY: the promise to each member is "counts only". If one prompt, reply, path or branch name left the computer, that promise is broken and cannot be taken back.
test('a report holds counts and names only, from a transcript that is full of private text', () => {
  const state = emptyState();
  readChunk(state, `${[userLine, reply('a', { input_tokens: 10, output_tokens: 20 }), '{"usage": broken json'].join('\n')}\n`);
  const project = findProject('/Users/ada/clients/acme-secret-audit', {
    readProjectFile: () => null,
    gitCommonDir: () => '/Users/ada/clients/acme-secret-audit/.git',
  });
  const report = buildReport({ secret: 'local-secret', sessionId: 'session-1', project, totals: state.totals });
  const sent = JSON.stringify(report);

  for (const secret of ['SECRET', 'hunter2', 'merger', '/Users', 'clients', '.git', 'feature/', 'session-1', 'uuid-', 'msg-', 'req-']) {
    assert.ok(!sent.includes(secret), `the report must not hold "${secret}"`);
  }
  assert.deepEqual(Object.keys(report), ['source', 'client_version', 'surface', 'events']);
  assert.deepEqual(Object.keys(report.events[0]), [
    'kind', 'session', 'model', 'project', 'source_key', 'input', 'output', 'cache_write', 'cache_read',
  ]);
  // The folder name is the one private name that is sent. The server shows it to the member only.
  assert.equal(report.events[0].project, 'acme-secret-audit');
});

// WHY: the version in the report tells the room which reporter sent it. If it drifts from the plug-in's own version, a fault cannot be traced to a release.
test('the version in the report is the version of the plug-in', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../plugins/token-meter/.claude-plugin/plugin.json', import.meta.url), 'utf8'));
  assert.equal(CLIENT_VERSION, manifest.version);
  assert.equal(buildReport({ secret: 's', sessionId: 'x', project: findProject('/code/my-app', noTools), totals: {} }), null, 'nothing to send gives no report');
});

// WHY: some lines of one reply could show a smaller number first (a reply still being written). The reporter must end on the largest number, not on the sum of the lines.
test('a reply whose numbers grow from line to line is counted at its largest', () => {
  const state = emptyState();
  readChunk(state, `${[reply('a', { output_tokens: 10 }), reply('a', { output_tokens: 250 }), reply('a', { output_tokens: 250 })].join('\n')}\n`);
  assert.deepEqual(state.totals['claude-test-1'], { input: 0, output: 250, cache_write: 0, cache_read: 0 });
});

// WHY: Connor runs 100 agents in 100 worktrees of one repository. Each worktree must report as the same place, or one product becomes 100 projects.
test('all worktrees of one repository give one project; a folder with no git gives its own', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'awb-git-')));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  const repo = path.join(base, 'my-app-sites');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  git(repo, '-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'start');
  git(repo, 'worktree', 'add', '-q', path.join(base, 'my-app-sites-buy'));
  const plain = path.join(base, 'scratch notes');
  fs.mkdirSync(plain);

  const tools = {
    readProjectFile: (folder) => {
      try {
        return fs.readFileSync(path.join(folder, '.awb-project'), 'utf8');
      } catch {
        return null;
      }
    },
    gitCommonDir: (folder) => {
      try {
        return git(folder, 'rev-parse', '--path-format=absolute', '--git-common-dir');
      } catch {
        return null;
      }
    },
  };
  const main = findProject(repo, tools);
  const worktree = findProject(path.join(base, 'my-app-sites-buy'), tools);
  const inside = findProject(path.join(repo), tools);
  assert.equal(main.label, 'my-app-sites');
  assert.deepEqual(worktree, main, 'the worktree is the same project as its repository');
  assert.deepEqual(inside, main);

  const folder = findProject(plain, tools);
  assert.equal(folder.label, 'scratch notes');
  assert.notEqual(folder.place, main.place);

  // The two codes that leave the computer: the same for both worktrees, and different for the folder.
  const keyOf = (project) => buildReport({ secret: 's', sessionId: 'x', project, totals: { m: { input: 1, output: 0, cache_write: 0, cache_read: 0 } } }).events[0].source_key;
  assert.equal(keyOf(worktree), keyOf(main));
  assert.notEqual(keyOf(folder), keyOf(main));
  fs.rmSync(base, { recursive: true, force: true });
});

// WHY: a member must be able to keep one folder out of the room (client work), and to name a project with no git. This file is their one control.
test('a ".awb-project" file names the project, or turns reports off for that folder and the folders in it', () => {
  const files = { '/work/client': 'off\n', '/work/games': 'Dungeon game\nextra line' };
  const tools = { readProjectFile: (folder) => files[folder] ?? null, gitCommonDir: () => '/work/games/.git' };
  assert.deepEqual(findProject('/work/client/deep/inside', tools), { off: true });
  assert.deepEqual(findProject('/work/games/src', tools), { off: false, label: 'Dungeon game', place: 'name:dungeon game' });
  assert.equal(findProject('/work/other', { ...tools, gitCommonDir: () => null }).label, 'other');
});

// WHY: the session code and the source code must not let the server, or a person who reads the database, work out a path or a session id.
test('the codes for the session and the place need the secret that stays on the computer', () => {
  const totals = { m: { input: 1, output: 0, cache_write: 0, cache_read: 0 } };
  const project = { off: false, label: 'x', place: 'git:/Users/ada/clients/acme/.git' };
  const first = buildReport({ secret: 'secret-one', sessionId: 'session-1', project, totals }).events[0];
  const second = buildReport({ secret: 'secret-two', sessionId: 'session-1', project, totals }).events[0];
  const again = buildReport({ secret: 'secret-one', sessionId: 'session-1', project, totals }).events[0];
  assert.notEqual(first.source_key, second.source_key);
  assert.notEqual(first.session, second.session);
  assert.deepEqual(again, first, 'the same computer gives the same codes each time');
  assert.match(first.source_key, /^[A-Za-z0-9_-]{24}$/);
});

// WHY: Connor wants the tokens from agents driven away from the desk. If the reporter reads the wrong variable, every cloud or Remote Control session is counted as desk work.
test('the reporter says where the session runs: cloud, Remote Control, or this computer', () => {
  assert.equal(surfaceOf({ CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_BRIDGE_SESSION_ID: 'x' }), 'cloud');
  assert.equal(surfaceOf({ CLAUDE_CODE_BRIDGE_SESSION_ID: 'bridge-1' }), 'remote_control');
  assert.equal(surfaceOf({ CLAUDE_CODE_REMOTE: 'false' }), 'local');
  assert.equal(surfaceOf({}), 'local');
  const totals = { m: { input: 1, output: 0, cache_write: 0, cache_read: 0 } };
  assert.equal(buildReport({ secret: 's', sessionId: 'x', project: findProject('/code/my-app', noTools), totals, surface: 'cloud' }).surface, 'cloud');
});
