#!/usr/bin/env node
// Scripted Claude peer for the lead-driven run proof. A message line `!sh <command>` runs that
// command in the checkout and answers with its output; `!hold <ms>` keeps the turn open. As the
// reviewer it writes one finding and marks its checklist. Every turn lands in LEAD_DRIVEN_LOG.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

if (process.argv.includes('--version')) {
  console.log('2.1.269');
  process.exit(0);
}
if (process.argv.includes('auth')) {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'api_key' }));
  process.exit(0);
}
const log = process.env.LEAD_DRIVEN_LOG;
const home = process.env.CLAUDE_CONFIG_DIR;
if (!log || !home) throw new Error('This runner needs an isolated proof environment');

const argument = (name) => process.argv[process.argv.indexOf(name) + 1];
const conversation = process.argv.includes('--resume')
  ? argument('--resume')
  : argument('--session-id');
const transcript = path.join(
  home,
  'projects',
  process.cwd().replaceAll('/', '-').replaceAll('.', '-'),
  `${conversation}.jsonl`,
);
fs.mkdirSync(path.dirname(transcript), { recursive: true });
fs.appendFileSync(transcript, JSON.stringify({ sessionId: conversation, type: 'start' }) + '\n');
const send = (message) =>
  process.stdout.write(JSON.stringify({ ...message, session_id: conversation }) + '\n');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const shell = (command) => {
  try {
    return execFileSync('/bin/bash', ['-c', command], { encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    return `exit ${error.status}: ${error.stdout}${error.stderr}`;
  }
};

/** The files and marker the reviewer prompt names. */
function review(text) {
  const feedback = /Write (\S+\.md)/.exec(text)[1];
  const result = / and (\S+review-result\.\S+\.json)/.exec(text)?.[1];
  const mark = /bootstrap with (.+?) start /.exec(text)[1];
  const finding = 'The greeting is missing its full stop.';
  fs.mkdirSync(path.dirname(feedback), { recursive: true });
  fs.writeFileSync(feedback, `# Review\n\n## Verdict: ISSUES\n\n- P2 app.txt:1 ${finding}\n`);
  if (result)
    fs.writeFileSync(
      result,
      JSON.stringify({
        schemaVersion: 1,
        verdict: 'issues',
        recommendation: 'COMMENT',
        issues: [{ severity: 'major', file: 'app.txt', line: 1, description: finding }],
      }),
    );
  const checklist = /Follow (\S+)/.exec(text)[1];
  const steps = fs.readFileSync(checklist, 'utf8').match(/^- \[ \]/gm)?.length ?? 0;
  const marks = ['start', ...Array.from({ length: steps }, (_, i) => String(i + 1)), 'complete'];
  return marks.map((step) => shell(`${mark} ${step}`)).join('\n');
}

async function answerTo(content) {
  const text = typeof content === 'string' ? content : content.map((part) => part.text).join('\n');
  const answers = [];
  if (/review-result\.|review-feedback/.test(text) && text.includes('/mark'))
    answers.push(review(text));
  for (const line of text.split('\n')) {
    const hold = /!hold (\d+)/.exec(line);
    if (hold) await sleep(Number(hold[1]));
    const command = /!sh (.+)$/.exec(line);
    if (command) answers.push(shell(command[1]));
  }
  const answer = answers.join('\n').trim() || 'Ready.';
  fs.appendFileSync(log, JSON.stringify({ conversation, text, answer }) + '\n');
  return answer;
}

// Input that arrives while a turn runs joins it: the turn answers it and ends once.
let running = false;
const waiting = [];
async function turn() {
  running = true;
  const id = `msg-${Date.now()}`;
  send({ type: 'stream_event', event: { type: 'message_start', message: { id } } });
  let answer = '';
  while (waiting.length > 0) {
    answer = await answerTo(waiting.shift());
    send({ type: 'assistant', message: { id, content: [{ type: 'text', text: answer }] } });
  }
  running = false;
  send({ type: 'result', subtype: 'success', is_error: false, result: answer });
}
// `.agent/late` holds what this worker still writes while it is being stopped.
const stop = () => {
  if (fs.existsSync('.agent/late')) fs.renameSync('.agent/late', 'late.txt');
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

const input = readline.createInterface({ input: process.stdin });
input.on('close', stop);
input.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.type === 'control_request') {
    send({
      type: 'control_response',
      response: { subtype: 'success', request_id: message.request_id },
    });
    if (message.request?.subtype === 'initialize') send({ type: 'system', subtype: 'init' });
    return;
  }
  if (message.type !== 'user') return;
  send({ type: 'user', message: message.message });
  waiting.push(message.message.content);
  if (!running) void turn();
});
