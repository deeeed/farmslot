import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { bridgeClaudeTranscript, claudeProjectDirName } from './claude-transcript-bridge.js';

test('bridgeClaudeTranscript atomically copies session JSONL and subagents with 0600 mode', async () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-bridge-'));
  try {
    const cwd = join(root, 'repo');
    const src = join(root, 'src-cfg');
    const dst = join(root, 'dst-cfg');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(src, { recursive: true });
    mkdirSync(dst, { recursive: true });

    const sid = '11111111-2222-4333-8444-555555555555';
    const slug = claudeProjectDirName(cwd);
    const srcProj = join(src, 'projects', slug);
    const srcSub = join(srcProj, sid, 'subagents');
    mkdirSync(srcSub, { recursive: true });
    writeFileSync(join(srcProj, `${sid}.jsonl`), '{"type":"user","content":"hi"}\n');
    writeFileSync(join(srcSub, 'agent-a1.jsonl'), '{"type":"assistant","content":"sub"}\n');

    const res = await bridgeClaudeTranscript({
      sourceConfigDir: src,
      targetConfigDir: dst,
      cwd,
      nativeSessionId: sid,
    });
    assert.equal(res.bridged, true);
    assert.equal(res.subagentsCopied, 1);
    assert.ok(res.targetPath && existsSync(res.targetPath));
    assert.equal(readFileSync(res.targetPath!, 'utf8'), '{"type":"user","content":"hi"}\n');
    assert.equal(statSync(res.targetPath!).mode & 0o777, 0o600);
    const copiedSub = join(dst, 'projects', slug, sid, 'subagents', 'agent-a1.jsonl');
    assert.equal(readFileSync(copiedSub, 'utf8'), '{"type":"assistant","content":"sub"}\n');
    assert.equal(statSync(copiedSub).mode & 0o777, 0o600);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('bridgeClaudeTranscript refuses symlinked source or target transcript files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-bridge-sym-'));
  try {
    const cwd = join(root, 'repo');
    const src = join(root, 'src-cfg');
    const dst = join(root, 'dst-cfg');
    const external = join(root, 'external.jsonl');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(src, { recursive: true });
    mkdirSync(dst, { recursive: true });
    writeFileSync(external, '{"secret":false}\n');
    chmodSync(external, 0o600);

    const sid = '22222222-2222-4333-8444-555555555555';
    const slug = claudeProjectDirName(cwd);
    const srcProj = join(src, 'projects', slug);
    mkdirSync(srcProj, { recursive: true });
    symlinkSync(external, join(srcProj, `${sid}.jsonl`));

    await assert.rejects(
      bridgeClaudeTranscript({
        sourceConfigDir: src,
        targetConfigDir: dst,
        cwd,
        nativeSessionId: sid,
      }),
      /Refusing symlinked Claude transcript source/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
