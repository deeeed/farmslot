import assert from 'node:assert/strict';
import test from 'node:test';

import type { PropertyValues } from 'lit';

import type { NativeWorkspaceReadResult } from '@farmslot/protocol';

import '../../testing/page-globals.js';

import { litBinding, litText } from '../../testing/lit-text.js';
import { WorkspaceReadCancelledError } from '../workspace/workspace-reads.js';

import { NativeInstructionPreview } from './native-instruction-preview.js';

interface Read {
  method: string;
  params: unknown;
  current?: boolean;
  /** A snapshot the cache delivers beside the answer. */
  snapshot(content: string): void;
  resolve(content: string): void;
  reject(error: Error): void;
}

/** The preview over reads the test answers, as the workspace read cache would. */
class Preview extends NativeInstructionPreview {
  readonly opened: Read[] = [];

  constructor() {
    super();
    Object.assign(this, { file: 'AGENTS.md', path: 'CLAUDE.md', cwd: '/dev/app' });
    Object.assign(this, { sessionId: 's1', executionNodeId: 'node-a' });
    Reflect.set(this, 'reads', {
      clear: () => this.opened.at(-1)?.reject(new WorkspaceReadCancelledError()),
      read: (
        method: string,
        params: unknown,
        apply: (result: NativeWorkspaceReadResult) => void,
        options?: { current?: boolean },
      ) =>
        new Promise<NativeWorkspaceReadResult>((resolve, reject) =>
          this.opened.push({
            method,
            params,
            ...options,
            snapshot: (content) => apply({ path: 'CLAUDE.md', content }),
            resolve: (content) => resolve({ path: 'CLAUDE.md', content }),
            reject,
          }),
        ),
    });
  }
  show(key: 'path' | 'sessionId' = 'path') {
    this.willUpdate(new Map([[key, '']]) as PropertyValues<this>);
  }
  async text() {
    await new Promise((resolve) => setImmediate(resolve));
    return litText(this.render()).replace(/\s+/g, ' ');
  }
}

test('the preview reads the file behind the chip and shows its text', async () => {
  const preview = new Preview();
  preview.show();
  assert.match(await preview.text(), /Loading AGENTS\.md/);
  assert.equal(litBinding(preview.render(), '?disabled='), true, 'nothing to copy yet');
  const [{ method, params, current }] = preview.opened;
  assert.equal(method, 'native.session.workspace.read');
  assert.deepEqual(params, { sessionId: 's1', executionNodeId: 'node-a', path: 'CLAUDE.md' });
  assert.equal(current, true, 'never the saved bytes of an earlier read');
  preview.opened[0]!.resolve('# House rules');
  assert.match(await preview.text(), /\/dev\/app\/AGENTS\.md → CLAUDE\.md.*# House rules/);
  assert.equal(litBinding(preview.render(), '?disabled='), false);
});

test('an empty file and a failed read each say so', async () => {
  const empty = new Preview();
  empty.show();
  empty.opened[0]!.resolve('\n');
  assert.match(await empty.text(), /AGENTS\.md is empty\./);
  const gone = new Preview();
  gone.show();
  gone.opened[0]!.reject(Object.assign(new Error('File not found'), { code: 'NOT_FOUND' }));
  assert.match(await gone.text(), /role="alert">AGENTS\.md was not found\./);
  assert.doesNotMatch(await gone.text(), /Loading/);
});

test('saved bytes of an earlier read never show before the file is read again', async () => {
  const preview = new Preview();
  preview.show();
  const [read] = preview.opened;
  read!.snapshot('old rules');
  assert.match(await preview.text(), /Loading AGENTS\.md/);
  assert.doesNotMatch(await preview.text(), /old rules/);
  read!.reject(new Error('Node is offline'));
  assert.match(await preview.text(), /Could not open AGENTS\.md: Node is offline/);
  read!.snapshot('new rules');
  assert.match(await preview.text(), /new rules/, 'a later read replaces the failure');
});

test('another session drops the read of the one before', async () => {
  const preview = new Preview();
  preview.show();
  preview.sessionId = 's2';
  preview.show('sessionId');
  assert.match(await preview.text(), /Loading/, 'a replaced read is not a failure');
  preview.opened[1]!.resolve('second');
  assert.match(await preview.text(), /second/);
});

test('the close button and the backdrop close the dialog, and closing tells the chat', () => {
  const preview = new Preview();
  let closed = 0;
  Object.defineProperty(preview, 'renderRoot', {
    value: { querySelector: () => ({ close: () => closed++ }) },
  });
  const template = preview.render();
  const dialog = {};
  const click = litBinding(template, '@click=') as (event: object) => void;
  click({ target: {}, currentTarget: dialog });
  assert.equal(closed, 0, 'a click inside keeps it open');
  click({ target: dialog, currentTarget: dialog });
  assert.equal(closed, 1);
  let told = 0;
  preview.addEventListener('preview-close', () => told++);
  (litBinding(template, '@close=') as () => void)();
  assert.equal(told, 1);
  let stopped = 0;
  const key = litBinding(template, '@keydown=') as (event: object) => void;
  for (const name of ['a', 'Escape']) key({ key: name, stopPropagation: () => stopped++ });
  assert.equal(stopped, 1, 'Escape stays with the dialog');
});
