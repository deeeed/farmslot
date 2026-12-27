// Stand-ins for the runner commands. They speak the real Codex app-server and Claude stream-JSON
// protocols and play the turns in story.mjs, so no account is used and nothing is spent.
import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { COPILOT, FOLLOW_UP, LANES, QUOTA } from './story.mjs';

const TURNS = [...Object.values(LANES).flatMap((lane) => lane.turns), FOLLOW_UP, ...COPILOT];

const SHARED = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2);
const turns = ${JSON.stringify(TURNS)};
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Milliseconds between steps, read on every turn: slower while recording.
const pace = () => Number(fs.readFileSync(path.join(__dirname, 'pace'), 'utf8'));
const stepsFor = (text) => turns.find((turn) => text.includes(turn.ask))?.steps ?? [{ say: 'Done.' }];
const words = (text) => text.match(/\\S+\\s*/g);
let count = 0;
`;

const CODEX = `${SHARED}
if (args.includes('--version')) { console.log('codex-cli 0.200.0'); process.exit(0); }
if (!args.includes('app-server')) process.exit(64);
let threadId, turnId, approved;
const event = (method, params) => send({ method, params: { threadId, turnId, ...params } });
async function item(value, result) {
  const id = 'item-' + process.pid + '-' + ++count;
  event('item/started', { item: { id, ...value } });
  await wait(pace());
  event('item/completed', { item: { id, ...value, ...result, status: 'completed' } });
}
async function play(steps) {
  for (const step of steps) {
    if (step.say) {
      const itemId = 'text-' + process.pid + '-' + ++count;
      for (const delta of words(step.say)) {
        event('item/agentMessage/delta', { itemId, delta });
        if (pace()) await wait(28);
      }
    } else if (step.run) {
      await item({ type: 'commandExecution', command: step.run }, { aggregatedOutput: step.output ?? '' });
    } else if (step.edit) {
      await item({ type: 'fileChange', changes: step.edit.map((file) => ({ path: path.resolve(file), kind: 'update' })) });
    } else if (step.approve) {
      const allowed = new Promise((resolve) => (approved = resolve));
      send({ id: 7, method: 'item/commandExecution/requestApproval', params: { threadId, command: step.approve } });
      const { decision } = await allowed;
      if (!/^accept/.test(decision)) break;
      await item({ type: 'commandExecution', command: step.approve }, { aggregatedOutput: 'Success' });
    }
    await wait(pace());
  }
  event('turn/completed', { turn: { id: turnId, status: 'completed' } });
}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === 7 && !m.method) return approved(m.result);
  if (m.method === 'initialize') send({ id: m.id, result: {} });
  if (m.method === 'thread/start' || m.method === 'thread/resume') {
    threadId = m.params.threadId ?? 'thread-' + process.pid;
    send({ id: m.id, result: { thread: { id: threadId } } });
  }
  if (m.method === 'turn/start') {
    turnId = 'turn-' + m.id;
    send({ id: m.id, result: { turn: { id: turnId } } });
    event('turn/started', { turn: { id: turnId } });
    void play(stepsFor(m.params.input[0].text));
  }
  if (m.method === 'turn/interrupt') send({ id: m.id, result: {} });
});
`;

const CLAUDE = `${SHARED}
if (args.includes('--version')) { console.log('2.1.354 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, email: 'you@example.com', subscriptionType: 'max' })); process.exit(0); }
if (!args.includes('--input-format')) process.exit(64);
const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const session_id = after('--resume') ?? after('--session-id');
const say = (content) => send({ type: 'assistant', session_id, message: { content: [content] } });
async function tool(name, input, output, hold) {
  const id = 'tool-' + process.pid + '-' + ++count;
  say({ type: 'tool_use', id, name, input });
  if (hold) return true;
  await wait(pace());
  send({ type: 'user', session_id, message: { content: [{ type: 'tool_result', tool_use_id: id, content: output }] } });
}
async function play(steps) {
  for (const step of steps) {
    if (step.say) {
      for (const text of words(step.say)) {
        send({ type: 'stream_event', session_id, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
        if (pace()) await wait(28);
      }
      say({ type: 'text', text: step.say });
    }
    else if (step.run) { if (await tool('Bash', { command: step.run }, step.output, step.hold)) return; }
    else for (const file of step.edit) await tool('Edit', { file_path: path.resolve(file) }, 'Updated');
    await wait(pace());
  }
  send({ type: 'result', session_id, subtype: 'success', is_error: false, result: 'ok' });
}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request')
    send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response: {} } });
  if (m.type !== 'user') return;
  send({ ...m, session_id });
  const content = m.message.content;
  void play(stepsFor(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')));
});
`;

const CODEXBAR = `#!${process.execPath}
const provider = process.argv[process.argv.indexOf('--provider') + 1];
const row = ${JSON.stringify(QUOTA)}[provider];
if (!row) process.exit(1);
const [primary, secondary] = row.used.map((usedPercent, index) => ({
  usedPercent,
  windowMinutes: index ? 10080 : 300,
  resetsAt: new Date(Date.now() + row.resetsInHours[index] * 3600e3).toISOString(),
}));
console.log(JSON.stringify([{ provider, source: 'oauth', usage: { accountEmail: 'you@example.com', loginMethod: row.plan, primary, secondary } }]));
`;

const REFUSE = '#!/bin/sh\nexit 64\n';

/** Writes every runner command into `directory`, which leads the PATH of the demo stack. */
export function installRunners(directory) {
  const commands = { codex: CODEX, claude: CLAUDE, codexbar: CODEXBAR };
  for (const name of ['cursor-agent', 'agent', 'agy', 'gemini', 'grok', 'opencode', 'pi'])
    commands[name] = REFUSE;
  for (const [name, body] of Object.entries(commands)) {
    const file = path.join(directory, name);
    writeFileSync(file, body);
    chmodSync(file, 0o700);
  }
  const setPace = (ms) => writeFileSync(path.join(directory, 'pace'), String(ms));
  setPace(250);
  return setPace;
}
