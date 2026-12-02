// The reporter as the hook runs it: the real file, a real transcript on disk, and a small local server as the room.
// Run with: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

const SCRIPT = new URL('../plugins/token-meter/scripts/report.mjs', import.meta.url).pathname;
let server;
let endpoint;
let received = [];
let answer = 200;
let folder;

before(async () => {
  server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      received.push({ url: request.url, key: request.headers.authorization, body: body ? JSON.parse(body) : null });
      response.writeHead(answer, { 'Content-Type': 'application/json' }).end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => {
  received = [];
  answer = 200;
  folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'awb-hook-')));
  fs.mkdirSync(path.join(folder, 'data'));
  fs.mkdirSync(path.join(folder, 'work', 'acme-secret-audit'), { recursive: true });
});

const line = (id, output) =>
  `${JSON.stringify({
    type: 'assistant',
    requestId: `req-${id}`,
    cwd: '/Users/ada/SECRET-PATH',
    message: { id: `msg-${id}`, model: 'claude-test-1', content: [{ type: 'text', text: 'SECRET REPLY' }], usage: { input_tokens: 1, output_tokens: output } },
  })}\n`;
const transcript = () => path.join(folder, 'session-1.jsonl');

// Run the reporter the way a hook does: details on standard input, settings in the environment.
function run({ event = 'Stop', key = 'awb_testkey0_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', args = [], url = endpoint, input, extraEnv = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: { PATH: process.env.PATH, CLAUDE_PLUGIN_DATA: path.join(folder, 'data'), CLAUDE_PLUGIN_OPTION_API_KEY: key, CLAUDE_PLUGIN_OPTION_ENDPOINT: url, ...extraEnv },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end(
      input ??
        JSON.stringify({ session_id: 'session-1', transcript_path: transcript(), cwd: path.join(folder, 'work', 'acme-secret-audit'), hook_event_name: event }),
    );
  });
}

// WHY: the reporter runs inside the member's agent after each tool call. If it printed text, failed loudly or sent private text, it would disturb the agent or break the promise of "counts only".
test('a hook run sends one report with counts only, prints nothing and ends with code 0', async () => {
  fs.writeFileSync(transcript(), line('a', 100) + line('a', 100) + line('b', 40));
  const result = await run();
  assert.deepEqual(result, { code: 0, out: '', err: '' });
  assert.equal(received.length, 1);
  assert.equal(received[0].url, '/ingest/v1/tokens');
  assert.match(received[0].key, /^Bearer awb_testkey0_/);
  const event = received[0].body.events[0];
  assert.deepEqual([event.input, event.output, event.project], [2, 140, 'acme-secret-audit']);
  const sent = JSON.stringify(received[0].body);
  assert.ok(!sent.includes('SECRET') && !sent.includes(folder) && !sent.includes('session-1'));
});

// WHY: a hook runs after every tool call. If each run read the whole file again and sent all of it as new, the totals would be wrong; and a burst of tool calls must not flood the room.
test('a later run sends the new running total, and tool-call runs in the same 3 seconds send nothing', async () => {
  fs.writeFileSync(transcript(), line('a', 100));
  await run({ event: 'PostToolUse' });
  fs.appendFileSync(transcript(), line('b', 50));
  await run({ event: 'PostToolUse' });
  assert.equal(received.length, 1, 'the second tool call is inside 3 seconds');
  // The end of a turn always reports, so the last numbers of a turn arrive.
  await run({ event: 'Stop' });
  assert.equal(received.length, 2);
  assert.equal(received[1].body.events[0].output, 150, 'a running total, not a step');
});

// WHY: the reporter must never break the member's agent. With no network, a bad key, a missing file or bad input, the agent must go on as if the reporter was not there.
test('with no network, a refused key, a missing transcript or bad input, it ends quietly with code 0', async () => {
  fs.writeFileSync(transcript(), line('a', 100));
  assert.deepEqual(await run({ url: 'http://127.0.0.1:9' }), { code: 0, out: '', err: '' }, 'no network');
  assert.deepEqual(await run({ input: 'not json' }), { code: 0, out: '', err: '' }, 'bad input');
  assert.deepEqual(await run({ input: JSON.stringify({ session_id: 's2', transcript_path: '/no/such/file.jsonl', cwd: folder }) }), { code: 0, out: '', err: '' }, 'missing file');

  answer = 401;
  received = [];
  assert.deepEqual(await run(), { code: 0, out: '', err: '' });
  assert.equal(received.length, 1);
  // A key that the room refused is not tried again and again.
  fs.appendFileSync(transcript(), line('b', 10));
  await run();
  assert.equal(received.length, 1, 'no second try with the refused key');
  assert.match((await run({ args: ['--status'] })).out, /refused the key/);
  // A new key is tried.
  answer = 200;
  await run({ key: 'awb_newkey00_yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy' });
  assert.equal(received.length, 2);
});

// WHY: a member must be able to see what leaves their computer, to stop it, and to keep one folder out. These are their only controls on the reporter.
test('preview shows the report and sends nothing; pause and a ".awb-project" file with "off" stop reports', async () => {
  fs.writeFileSync(transcript(), line('a', 100));
  await run();
  received = [];
  const preview = await run({ args: ['--preview'] });
  assert.ok(preview.out.includes('"output": 100') && preview.out.includes('It was not sent.'));
  assert.equal(received.length, 0);

  await run({ args: ['--pause'] });
  fs.appendFileSync(transcript(), line('b', 5));
  await run();
  assert.equal(received.length, 0, 'paused');
  await run({ args: ['--resume'] });
  await run();
  assert.equal(received.length, 1);

  fs.writeFileSync(path.join(folder, 'work', '.awb-project'), 'off\n');
  fs.appendFileSync(transcript(), line('c', 5));
  received = [];
  await run();
  assert.equal(received.length, 0, 'reports are off for this folder and the folders in it');
});

// WHY: a sub-agent's tokens are the member's tokens. Claude Code writes them to a different file; if the reporter read only the main file, fan-out work would not count.
test('the tokens of sub-agents are in the same report as their session', async () => {
  fs.writeFileSync(transcript(), line('a', 100));
  fs.mkdirSync(path.join(folder, 'session-1', 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'session-1', 'subagents', 'agent-x.jsonl'), line('s1', 30) + line('s2', 20));
  await run();
  assert.equal(received[0].body.events[0].output, 150);
  assert.equal(received[0].body.events.length, 1, 'one session, one model, one event');
});

// WHY: a cloud session has no settings dialog, so its key comes from AWB_API_KEY. If that path fails, cloud tokens never reach the room; if the surface is lost, they count as desk work.
test('in a cloud session the key comes from AWB_API_KEY and the report says cloud', async () => {
  fs.writeFileSync(transcript(), line('a', 10));
  const result = await run({ key: '', extraEnv: { AWB_API_KEY: 'awb_cloudkey_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', CLAUDE_CODE_REMOTE: 'true' } });
  assert.equal(result.code, 0);
  assert.equal(received.length, 1);
  assert.match(received[0].key, /^Bearer awb_cloudkey_/);
  assert.equal(received[0].body.surface, 'cloud');
});
