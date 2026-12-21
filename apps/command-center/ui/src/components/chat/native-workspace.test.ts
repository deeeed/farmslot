import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { NativeWorkspaceChangesResult, NativeWorkspaceDiffResult } from '@farmslot/protocol';

import { FakeControllerHost } from '../../testing/fake-controller-host.js';
import { litText } from '../../testing/lit-text.js';
import { DiffTestFilterController } from '../shared/diff-test-filter-controller.js';

// The viewers load @pierre/diffs, which needs a DOM; the gateway client opens sockets.
mock.module('../diff-viewer/pierre-views.js', { namedExports: {} });
mock.module('../../gateway-client.js', { namedExports: { gateway: {} } });
mock.module('./native-workspace/workspace-terminal.js', { namedExports: {} });

const { NativeWorkspace } = await import('./native-workspace.js');
const { WorkspaceDropState } = await import('./native-workspace/workspace-drop-state.js');
const { getLoadedCsvPreviewRenderer } = await import('./native-workspace/workspace-csv-loader.js');

/** The private state and methods the tests drive. */
interface Workspace {
  tab: 'files' | 'changes' | 'terminal';
  changes?: NativeWorkspaceChangesResult;
  selected: string;
  diff?: NativeWorkspaceDiffResult;
  loading: boolean;
  testFilter: DiffTestFilterController;
  api: {
    request: (
      method: string,
      params?: unknown,
      options?: { current?: boolean },
    ) => Promise<unknown>;
  };
  openFile(path: string, display: 'source' | 'diff'): Promise<void>;
  openPath(path: string, line?: number): Promise<void>;
  openExternalPath(path: string, line?: number): Promise<void>;
  openInEditor(): void;
  editorTargetMeta(): { canOpenEditor: boolean };
  refresh(options?: { background?: boolean; force?: boolean }): Promise<void>;
  directory: string;
  externalPath?: string;
  line: number;
  leaveHiddenFile(): void;
  render(): unknown;
}

const testPath = 'src/greeting.test.ts';
const testDiff: NativeWorkspaceDiffResult = { path: testPath, diff: '+SECRET-TEST-LINE' };

// Built from the prototype so no DOM or render cycle is needed; reactive setters stay inert.
function makeWorkspace(request: Workspace['api']['request']): Workspace {
  const element = Object.create(NativeWorkspace.prototype);
  const view = element as Workspace;
  Object.assign(view, {
    requestUpdate: () => undefined,
    drop: new WorkspaceDropState(element),
  });
  Object.assign(view, {
    sessionId: 'session-1',
    executionNodeId: 'local',
    tab: 'changes',
    changes: { files: [{ path: testPath, status: 'M' }] },
    selected: '',
    directory: '.',
    display: 'diff',
    error: '',
    loading: false,
    revision: 0,
    api: { request },
    reads: {
      clear() {},
      releaseMethods() {},
      status: '',
      error: '',
      read: async (
        method: string,
        params: unknown,
        apply: (value: unknown) => void,
        options?: { current?: boolean },
      ) => {
        const value = await request(method, params, options);
        apply(value);
        return value;
      },
    },
  });
  view.testFilter = new DiffTestFilterController(new FakeControllerHost(), {
    onChange: () => view.leaveHiddenFile(),
  });
  view.testFilter.hideTests = false;
  return view;
}

test('hiding tests while a test diff loads drops the selection and the late response', async () => {
  let resolveDiff: (diff: NativeWorkspaceDiffResult) => void = () => undefined;
  const view = makeWorkspace(
    () =>
      new Promise((resolve) => {
        resolveDiff = resolve;
      }),
  );

  const opening = view.openFile(testPath, 'diff');
  view.testFilter.hideTests = true;
  view.leaveHiddenFile();
  resolveDiff(testDiff);
  await opening;

  assert.equal(view.selected, '');
  assert.equal(view.diff, undefined, 'the stale response is dropped');
  assert.equal(view.loading, false);
  const text = litText(view.render());
  assert.match(text, /Only test files changed/);
  assert.doesNotMatch(text, /SECRET-TEST-LINE/);
});

test('a hidden test diff never renders in Changes mode, however it arrived', () => {
  const view = makeWorkspace(async () => testDiff);
  Object.assign(view, { selected: testPath, diff: testDiff });
  view.testFilter.hideTests = true;

  const text = litText(view.render());
  assert.doesNotMatch(text, /SECRET-TEST-LINE/);
  assert.match(text, /Test file hidden/);
});

test('non-git Changes is a quiet empty state and Files remains a selectable view', () => {
  const view = makeWorkspace(async () => ({ files: [], repository: false }));
  view.changes = { files: [], repository: false };
  const text = litText(view.render());
  assert.match(text, /Not a git repository: no file changes to show/);
  assert.match(text, /Files/);
  assert.doesNotMatch(text, /No workspace changes/);
});

test('a file link opens its file in the Files tab at its line, then lists its directory', async () => {
  const requests: { method: string; params: unknown }[] = [];
  const view = makeWorkspace(async (method, params) => {
    requests.push({ method, params });
    return method === 'native.session.workspace.list'
      ? { path: 'src/lib', entries: [{ name: 'app.ts', path: 'src/lib/app.ts', directory: false }] }
      : { path: 'src/lib/app.ts', content: 'line\n'.repeat(50) };
  });

  await view.openPath('src/lib/app.ts', 42);

  assert.equal(view.tab, 'files');
  assert.equal(view.directory, 'src/lib');
  assert.equal(view.selected, 'src/lib/app.ts');
  assert.equal(view.line, 42);
  assert.deepEqual(
    requests.map(({ method, params }) => [method, (params as { path: string }).path]),
    [
      ['native.session.workspace.read', 'src/lib/app.ts'],
      ['native.session.workspace.list', 'src/lib'],
    ],
  );
  // Choosing another file from the list drops the link's line.
  await view.openFile('src/lib/other.ts', 'source');
  assert.equal(view.line, 0);
});

test('a file link that cannot open says so briefly and leaves the tree as it was', async () => {
  const methods: string[] = [];
  const view = makeWorkspace(async (method) => {
    methods.push(method);
    throw Object.assign(new Error("ENOENT: no such file or directory, lstat '/w/02-org'"), {
      code: 'NOT_FOUND',
    });
  });
  view.tab = 'files';
  view.directory = 'docs';

  await view.openPath('02-org-adoption/CONTEXT.md');

  assert.deepEqual(methods, ['native.session.workspace.read']);
  assert.equal(view.directory, 'docs');
  assert.equal(Reflect.get(view, 'error'), '02-org-adoption/CONTEXT.md was not found.');
});

test('a stale cached file whose reread is missing keeps the tree where it was', async () => {
  const view = makeWorkspace(async () => {
    throw Object.assign(new Error('Not found in this workspace'), { code: 'NOT_FOUND' });
  });
  const cache = Reflect.get(view, 'getCache').call(view);
  cache.reads.set('src/gone.ts', { path: 'src/gone.ts', content: 'old' }, 0);
  view.tab = 'files';
  view.directory = 'docs';

  await view.openPath('src/gone.ts');

  assert.equal(view.directory, 'docs');
  assert.equal(Reflect.get(view, 'error'), 'src/gone.ts was not found.');
});

test('a second click on a deleted file rereads it and still leaves the tree', async () => {
  const view = makeWorkspace(async () => undefined);
  const cache = Reflect.get(view, 'getCache').call(view);
  cache.reads.set('src/gone.ts', { path: 'src/gone.ts', content: 'old' }, 0);
  let reads = 0;
  // As WorkspaceReads does for a current read: retained bytes paint, then the reread fails.
  Reflect.set(Reflect.get(view, 'reads'), 'read', async (...args: unknown[]) => {
    reads += 1;
    (args[2] as (value: unknown) => void)({ path: 'src/gone.ts', content: 'old' });
    throw Object.assign(new Error('Not found in this workspace'), { code: 'NOT_FOUND' });
  });
  view.tab = 'files';
  view.directory = 'docs';

  for (const click of [1, 2]) {
    await view.openPath('src/gone.ts');
    assert.equal(reads, click, 'each click waits for the current read');
    assert.equal(view.directory, 'docs');
    assert.equal(Reflect.get(view, 'error'), 'src/gone.ts was not found.');
  }
});

test('expected read absence clears native-workspace loading without painting an error', async () => {
  const { WorkspaceReadUnavailableError } = await import('../workspace/workspace-reads.js');
  const view = makeWorkspace(() =>
    Promise.reject(new WorkspaceReadUnavailableError('Native workspace node disconnected')),
  );
  await view.openFile('src/app.ts', 'source');
  assert.equal(view.loading, false);
  assert.equal(Reflect.get(view, 'error'), '');
});

test('refresh still restores a URL-selected file when changes/listing read hits expected absence', async () => {
  const { WorkspaceReadUnavailableError } = await import('../workspace/workspace-reads.js');
  const methods: string[] = [];
  const view = makeWorkspace(async (method) => {
    methods.push(method);
    if (method === 'native.session.workspace.changes') {
      throw new WorkspaceReadUnavailableError('Native workspace node disconnected');
    }
    return { path: 'src/selected.ts', diff: '+restored' };
  });
  view.selected = 'src/selected.ts';
  await Reflect.get(view, 'refresh').call(view);
  assert.deepEqual(methods, ['native.session.workspace.changes', 'native.session.workspace.diff']);
  assert.equal(view.diff?.diff, '+restored');
  assert.equal(view.loading, false);
  assert.equal(Reflect.get(view, 'error'), '');
});

test('LRU cache serves repeated file clicks in 0ms and revalidates quietly after live edit invalidation', async () => {
  let readCount = 0;
  let version = 'v1';
  const view = makeWorkspace(async (method, params) => {
    if (method === 'native.session.workspace.read') {
      readCount++;
      return { path: (params as { path: string }).path, content: version };
    }
    return { files: [] };
  });

  await view.openFile('src/app.ts', 'source');
  assert.equal(readCount, 1);
  assert.equal(Reflect.get(view, 'source')?.content, 'v1');

  // Fresh cache hit renders immediately with zero extra RPCs.
  await view.openFile('src/app.ts', 'source');
  assert.equal(readCount, 1);
  assert.equal(view.loading, false);

  // Live edit marks entries stale without evicting: stale content paints immediately while fresh arrives.
  const cache = Reflect.get(view, 'getCache').call(view);
  cache.invalidateForLiveEdit();
  version = 'v2';
  let sawLoadingDuringSWR = false;
  const origRequest = view.api.request;
  view.api.request = async (method, params) => {
    if (view.loading) sawLoadingDuringSWR = true;
    assert.equal(Reflect.get(view, 'source')?.content, 'v1');
    return origRequest(method, params);
  };
  await view.openFile('src/app.ts', 'source');
  assert.equal(sawLoadingDuringSWR, false);
  assert.equal(readCount, 2);
  assert.equal(Reflect.get(view, 'source')?.content, 'v2');
});

test('renders file-tree in Files tab, compact split editor dropdown, quick filter, and sidebar toggle', () => {
  const view = makeWorkspace(async () => ({ files: [] }));
  Object.assign(view, {
    sessionCwd: '/Users/dev/project',
    sessionHost: 'mini.local',
    tab: 'files',
    treeEntries: [
      { name: 'src', path: 'src', type: 'directory' },
      { name: 'README.md', path: 'README.md', type: 'file' },
    ],
  });
  const closedText = litText(view.render());
  assert.match(closedText, /<file-tree/);
  assert.match(closedText, /Open in Cursor/);
  assert.match(closedText, /<sleek-select/);
  assert.match(closedText, /data-testid="workspace-editor-select"/);
  assert.doesNotMatch(closedText, /<select[\s>]/);
  assert.match(closedText, /data-testid="workspace-filter"/);
  assert.match(closedText, /data-testid="workspace-toggle-sidebar"/);
});

test('hover prefetch deduplicates concurrent reads and warms the cache for instant clicks', async () => {
  const { prefetchWorkspaceEntry } = await import('./native-workspace/workspace-io.js');
  const { NativeWorkspaceCache } = await import('./native-workspace/workspace-cache.js');
  const cache = new NativeWorkspaceCache();
  cache.ensureScope('s1\u001flocal\u001f');
  let calls = 0;
  let resolveRead: (value: { path: string; content: string }) => void = () => undefined;
  const deferred = new Promise<{ path: string; content: string }>((resolve) => {
    resolveRead = resolve;
  });
  const reads = {
    clear() {},
    releaseMethods() {},
    drop() {},
    status: '',
    error: '',
    retry: async () => undefined,
    read: <T>() => {
      calls++;
      return deferred as Promise<T>;
    },
  };
  const params = {
    reads,
    cache,
    target: { sessionId: 's1', executionNodeId: 'local' },
    path: 'src/fast.ts',
    display: 'source' as const,
    scopeKey: 's1\u001flocal\u001f',
    currentScope: () => 's1\u001flocal\u001f',
  };

  const first = prefetchWorkspaceEntry(params);
  const second = prefetchWorkspaceEntry(params);
  assert.equal(calls, 1, 'concurrent hover prefetch is deduplicated');
  resolveRead({ path: 'src/fast.ts', content: 'export const fast = true;' });
  await Promise.all([first, second]);

  assert.equal(cache.reads.peek('src/fast.ts')?.value.content, 'export const fast = true;');
  await prefetchWorkspaceEntry(params);
  assert.equal(calls, 1, 'fresh cache hit skips subsequent hover prefetch');
});

test('folder expansion survives a concurrent file open revision bump', async () => {
  const { expandWorkspaceDirectory } = await import('./native-workspace/workspace-io.js');
  let resolveDir: (value: {
    entries: Array<{ path: string; name: string; directory: boolean }>;
    truncated: boolean;
  }) => void = () => undefined;
  const view = makeWorkspace((method, params) => {
    if (method === 'native.session.workspace.list') {
      return new Promise((resolve) => {
        resolveDir = resolve;
      });
    }
    return Promise.resolve({ path: (params as { path: string }).path, content: 'hello' });
  });
  Object.assign(view, {
    tab: 'files',
    directory: '.',
    treeEntries: [{ name: 'src', path: 'src', type: 'directory' }],
  });

  const expanding = expandWorkspaceDirectory(Reflect.get(view, 'ioContext').call(view), 'src');
  // Opening a file bumps revision while directory expansion is still in flight.
  await view.openFile('README.md', 'source');
  resolveDir({
    entries: [{ path: 'src/app.ts', name: 'app.ts', directory: false }],
    truncated: false,
  });
  await expanding;

  const entries = Reflect.get(view, 'treeEntries') as Array<{
    path: string;
    children?: Array<{ path: string }>;
  }>;
  assert.equal(entries[0]?.children?.[0]?.path, 'src/app.ts');
});

test('background live refresh during an uncached file open does not drop the file from preview', async () => {
  let resolveRead: (value: { path: string; content: string }) => void = () => undefined;
  const view = makeWorkspace((method) => {
    if (method === 'native.session.workspace.read') {
      return new Promise((resolve) => {
        resolveRead = resolve;
      });
    }
    return Promise.resolve({ files: [{ path: 'src/live.ts', status: 'M' }] });
  });

  const opening = view.openFile('src/live.ts', 'source');
  assert.equal(view.loading, true);

  // Trigger a background live refresh while the user-initiated read is still pending.
  await Reflect.get(view, 'refresh').call(view, { background: true });
  assert.equal(view.loading, true, 'background refresh must not clear in-flight user loading');

  resolveRead({ path: 'src/live.ts', content: 'export const live = 1;' });
  await opening;

  assert.equal(view.loading, false);
  assert.equal(Reflect.get(view, 'source')?.content, 'export const live = 1;');
});

test('renders raster images on checkerboard canvas, never raw base64, and supports SVG Preview/Source toggle', () => {
  const view = makeWorkspace(async () => ({ files: [] }));

  // Inline base64 PNG preview
  Object.assign(view, {
    tab: 'files',
    selected: 'assets/logo.png',
    display: 'source',
    source: {
      path: 'assets/logo.png',
      content: 'iVBORw0KGgo=',
      encoding: 'base64',
      mimeType: 'image/png',
      mediaKind: 'image',
      sizeBytes: 2048,
      truncated: false,
      totalLines: 0,
    },
    mediaDimensions: { width: 512, height: 256 },
  });
  const pngInitial = litText(view.render());
  assert.match(pngInitial, /data-testid="workspace-image-preview"/);
  assert.match(pngInitial, /data:image\/png;base64,iVBORw0KGgo=/);
  assert.match(pngInitial, /image\/png/);
  assert.match(pngInitial, /2\.0 KB/);
  assert.match(pngInitial, /data-testid=workspace-media-bg-checker/);
  assert.match(pngInitial, /data-testid="workspace-media-zoom-fit"/);
  assert.doesNotMatch(pngInitial, /<pierre-file-view/);

  Reflect.get(view, 'getMediaState').call(view).dimensions = { width: 512, height: 256 };
  assert.match(litText(view.render()), /512 × 256/);

  // SVG defaults to XSS-safe <img src="data:image/svg+xml;base64,..."> preview and toggles to Source
  Object.assign(view, {
    selected: 'assets/icon.svg',
    display: 'source',
    svgView: 'preview',
    source: {
      path: 'assets/icon.svg',
      content: '<svg xmlns="http://www.w3.org/2000/svg"><circle r="8"/></svg>',
      encoding: 'utf8',
      mimeType: 'image/svg+xml',
      mediaKind: 'svg',
      sizeBytes: 60,
      truncated: false,
      totalLines: 1,
    },
  });
  const svgPreview = litText(view.render());
  assert.match(svgPreview, /data-testid="workspace-svg-preview"/);
  assert.match(svgPreview, /data-testid="workspace-svg-source"/);
  assert.match(svgPreview, /data:image\/svg\+xml;base64,/);
  assert.doesNotMatch(svgPreview, /<pierre-file-view/);

  Object.assign(view, { svgView: 'source' });
  const svgSource = litText(view.render());
  assert.match(svgSource, /<pierre-file-view/);
  assert.doesNotMatch(svgSource, /data-testid="workspace-image-preview"/);
});

test('renders audio and video players with playback rate selector and media metadata', () => {
  const view = makeWorkspace(async () => ({ files: [] }));

  Object.assign(view, {
    tab: 'files',
    selected: 'recordings/memo.wav',
    display: 'source',
    source: {
      path: 'recordings/memo.wav',
      content: '',
      mimeType: 'audio/wav',
      mediaKind: 'audio',
      sizeBytes: 5_242_880,
      truncated: false,
      totalLines: 0,
    },
    mediaDuration: 83,
    mediaRate: 1.25,
  });
  const audioText = litText(view.render());
  assert.match(audioText, /data-testid=workspace-audio-player/);
  assert.match(audioText, /<audio/);
  assert.match(audioText, /\/api\/native-workspace-file\?/);
  assert.match(audioText, /audio\/wav/);
  assert.match(audioText, /5\.0 MB/);
  assert.match(audioText, /data-testid=workspace-media-rate-1\.25/);
  assert.doesNotMatch(audioText, /<pierre-file-view/);

  // Once loadedmetadata fires, duration renders cleanly
  Reflect.get(view, 'getMediaState').call(view).duration = 83;
  assert.match(litText(view.render()), /1:23/);

  Object.assign(view, {
    selected: 'recordings/demo.mp4',
    source: {
      path: 'recordings/demo.mp4',
      content: '',
      mimeType: 'video/mp4',
      mediaKind: 'video',
      sizeBytes: 10_485_760,
      truncated: false,
      totalLines: 0,
    },
  });
  Reflect.get(view, 'getMediaState').call(view).rate = 1.5;
  const videoInitial = litText(view.render());
  assert.match(videoInitial, /data-testid=workspace-video-player/);
  assert.match(videoInitial, /<video/);
  assert.match(videoInitial, /video\/mp4/);
  assert.match(videoInitial, /data-testid=workspace-media-rate-1\.5/);

  // Once video loadedmetadata fires, resolution and duration render cleanly
  const media = Reflect.get(view, 'getMediaState').call(view);
  media.dimensions = { width: 1920, height: 1080 };
  media.duration = 125;
  const videoText = litText(view.render());
  assert.match(videoText, /1920 × 1080/);
  assert.match(videoText, /2:05/);
});

test('deduplicates workspace read error so it renders once in alert banner and never in status bar', () => {
  const view = makeWorkspace(async () => ({ files: [] }));
  Object.assign(view, {
    error: 'Binary files cannot be displayed',
    reads: {
      clear() {},
      releaseMethods() {},
      status: 'Binary files cannot be displayed',
      error: 'Binary files cannot be displayed',
      retry: async () => undefined,
      read: async () => undefined,
    },
  });
  const rendered = litText(view.render());
  const matches = rendered.match(/Binary files cannot be displayed/g) ?? [];
  assert.equal(matches.length, 1, 'error message must render only once');
  assert.match(rendered, /class="error" role="alert"/);
  assert.doesNotMatch(rendered, /class="ws-scope" role="status"/);
});

test('waits for signed mediaGrant instead of rendering unauthenticated media src when auth token is active', async () => {
  const { GATEWAY_TOKEN_STORAGE_KEY } = await import('../../gateway-url.js');
  const prevStorage = globalThis.localStorage;
  const store = new Map<string, string>([
    [GATEWAY_TOKEN_STORAGE_KEY, 'fsa_test-person-session-token'],
  ]);
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    },
    configurable: true,
  });
  try {
    const view = makeWorkspace(async () => ({ files: [] }));
    Object.assign(view, {
      tab: 'files',
      selected: 'recordings/memo.wav',
      display: 'source',
      mediaUrl: '',
      source: {
        path: 'recordings/memo.wav',
        content: '',
        mimeType: 'audio/wav',
        mediaKind: 'audio',
        sizeBytes: 1024,
        truncated: false,
        totalLines: 0,
      },
    });
    const pending = litText(view.render());
    assert.match(pending, /Loading audio…/);
    assert.doesNotMatch(pending, /<audio/);

    Reflect.get(view, 'getMediaState').call(view).url =
      '/api/native-workspace-file?sessionId=session-1&path=recordings%2Fmemo.wav&mediaGrant=signed';
    const ready = litText(view.render());
    assert.match(ready, /<audio/);
    assert.match(ready, /mediaGrant=signed/);
  } finally {
    Object.defineProperty(globalThis, 'localStorage', {
      value: prevStorage,
      configurable: true,
    });
  }
});

test('openExternalPath previews slot and external files read-only without disturbing the workspace tree', async () => {
  const requests: { method: string; params: unknown }[] = [];
  const view = makeWorkspace(async (method, params) => {
    requests.push({ method, params });
    const req = params as { path: string; allowExternal?: boolean };
    if (method === 'native.session.workspace.read' && req.allowExternal === true) {
      if (req.path.includes('slot-b')) {
        return {
          path: req.path,
          content: '{"trace":true}',
          externalSource: { kind: 'slot', label: 'slot-b', root: '/Users/dev/slot-b' },
        };
      }
      return {
        path: req.path,
        content: 'external log line',
        externalSource: { kind: 'external', label: 'External file' },
      };
    }
    return { path: req.path, content: 'in-workspace' };
  });
  Object.assign(view, {
    tab: 'changes',
    directory: 'src',
    sessionCwd: '/Users/dev/slot-a',
    treeEntries: [{ name: 'index.ts', path: 'src/index.ts', type: 'file' }],
  });

  // Registered slot external preview renders Slot badge, full path, Open in Cursor, Copy, and hides Diff toggle.
  await view.openExternalPath('/Users/dev/slot-b/temp/trace.json', 12);
  assert.equal(view.tab, 'changes');
  assert.equal(view.directory, 'src');
  assert.equal(view.selected, '');
  assert.equal(view.externalPath, '/Users/dev/slot-b/temp/trace.json');
  assert.equal(view.line, 12);
  assert.equal(requests[0]?.method, 'native.session.workspace.read');
  assert.equal((requests[0]?.params as { allowExternal?: boolean }).allowExternal, true);
  const slotHtml = litText(view.render());
  assert.match(slotHtml, /data-testid="workspace-external-badge"/);
  assert.match(slotHtml, /Slot: slot-b/);
  assert.match(slotHtml, /data-testid="workspace-external-open-editor"/);
  assert.match(slotHtml, /data-testid="workspace-copy-path"/);
  assert.doesNotMatch(slotHtml, /data-testid="workspace-diff"/);

  // Layer 2 external file renders External · read-only badge.
  await view.openExternalPath('/tmp/runs/output.log', 0);
  const extHtml = litText(view.render());
  assert.match(extHtml, /External · read-only/);

  // Selecting an in-workspace file clears externalPath and restores Source/Diff controls.
  await view.openFile('src/index.ts', 'source');
  assert.equal(view.externalPath, '');
  assert.equal(view.selected, 'src/index.ts');
  const normalHtml = litText(view.render());
  assert.doesNotMatch(normalHtml, /data-testid="workspace-external-badge"/);
  assert.match(normalHtml, /data-testid="workspace-diff"/);
});

test('editor links use the confined result path and preserve the original preview selection', async (t) => {
  const opened: string[] = [];
  const documentBefore = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const link = {
    href: '',
    style: {},
    click: () => opened.push(link.href),
    remove: () => undefined,
  };
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { createElement: () => link },
  });
  t.after(() => {
    if (documentBefore) Object.defineProperty(globalThis, 'document', documentBefore);
    else Reflect.deleteProperty(globalThis, 'document');
  });

  const confined = '~/project/README.md';
  const external = '/opt/shared/notes.md';
  const view = makeWorkspace(async (_method, params) => {
    const file = (params as { path: string }).path;
    if (file === confined) return { path: 'README.md', content: 'workspace' };
    if (file === external)
      return {
        path: external,
        content: 'shared',
        externalSource: { kind: 'external', label: 'External file' },
      };
    throw new Error('Preview unavailable');
  });
  Object.assign(view, { sessionCwd: '/home/operator/project' });

  await view.openExternalPath(confined, 12);
  assert.equal(view.externalPath, confined);
  assert.equal(view.editorTargetMeta().canOpenEditor, true);
  view.openInEditor();

  await view.openExternalPath(external, 12);
  assert.equal(view.editorTargetMeta().canOpenEditor, true);
  view.openInEditor();

  await view.openExternalPath('~/elsewhere/missing.md', 12);
  assert.equal(view.editorTargetMeta().canOpenEditor, false);
  view.openInEditor();

  assert.deepEqual(opened, [
    'cursor://file/home/operator/project/README.md:12',
    'cursor://file/opt/shared/notes.md:12',
  ]);
});

test('opening and refreshing an external selection also refreshes the workspace tabs', async () => {
  const requests: Array<{ method: string; params: unknown; current: boolean }> = [];
  const file = '/docs/shared.md';
  const view = makeWorkspace(async (method, params, options) => {
    requests.push({ method, params, current: options?.current === true });
    if (method === 'native.session.workspace.list') return { entries: [], truncated: false };
    if (method === 'native.session.workspace.changes') return { files: [], repository: true };
    return {
      path: file,
      content: 'external content',
      externalSource: { kind: 'external', label: 'External file' },
    };
  });
  Object.assign(view, { selected: file, tab: 'files', line: 12, externalPath: '' });
  await view.refresh();
  assert.deepEqual(
    requests.map(({ method }) => method),
    ['native.session.workspace.list', 'native.session.workspace.read'],
  );
  assert.deepEqual(requests[1]?.params, {
    sessionId: 'session-1',
    executionNodeId: 'local',
    path: file,
    allowExternal: true,
  });
  assert.equal(requests[1]?.current, true);
  assert.equal(view.selected, '');
  assert.equal(view.externalPath, file);
  assert.equal(view.line, 12);

  requests.length = 0;
  view.tab = 'changes';
  await view.refresh({ force: true });
  assert.deepEqual(
    requests.map(({ method }) => method),
    ['native.session.workspace.changes', 'native.session.workspace.read'],
  );
  assert.deepEqual(
    requests.map(({ current }) => current),
    [true, true],
  );
  assert.equal(view.externalPath, file);
  assert.equal(view.line, 12);
});

test('external media URL appends external=1 for /api/native-workspace-file', async () => {
  const { buildNativeWorkspaceMediaUrl } = await import('./native-workspace/workspace-media.js');
  const externalUrl = buildNativeWorkspaceMediaUrl({
    sessionId: 'sess-1',
    executionNodeId: 'local',
    path: '/tmp/runs/capture.mp4',
    external: true,
  });
  assert.match(externalUrl, /\/api\/native-workspace-file\?/);
  assert.match(externalUrl, /external=1/);
  const internalUrl = buildNativeWorkspaceMediaUrl({
    sessionId: 'sess-1',
    executionNodeId: 'local',
    path: 'recordings/clip.mp4',
  });
  assert.doesNotMatch(internalUrl, /external=1/);
});

test('Files tab preserves gitignored metadata from workspace.list into file-tree entries', async () => {
  const { toFileEntries } = await import('./native-workspace/workspace-tree.js');
  const { expandWorkspaceDirectory, fetchWorkspaceDirectory } =
    await import('./native-workspace/workspace-io.js');
  const { litBinding } = await import('../../testing/lit-text.js');

  const mapped = toFileEntries([
    { path: '.task', name: '.task', directory: true, ignored: true },
    { path: 'src', name: 'src', directory: true },
    { path: 'debug.log', name: 'debug.log', directory: false, ignored: true },
    { path: 'README.md', name: 'README.md', directory: false },
  ]);
  assert.deepEqual(mapped, [
    { name: '.task', path: '.task', type: 'directory', ignored: true },
    { name: 'src', path: 'src', type: 'directory' },
    { name: 'debug.log', path: 'debug.log', type: 'file', ignored: true },
    { name: 'README.md', path: 'README.md', type: 'file' },
  ]);

  const view = makeWorkspace(async (_method, params) => {
    const reqPath = (params as { path: string }).path;
    if (reqPath === '.task') {
      return {
        entries: [{ path: '.task/run.json', name: 'run.json', directory: false, ignored: true }],
        truncated: false,
      };
    }
    return {
      entries: [
        { path: '.task', name: '.task', directory: true, ignored: true },
        { path: 'README.md', name: 'README.md', directory: false },
      ],
      truncated: false,
    };
  });
  Object.assign(view, { tab: 'files', directory: '.' });

  const ctx = Reflect.get(view, 'ioContext').call(view);
  await fetchWorkspaceDirectory(ctx, '.');
  await expandWorkspaceDirectory(ctx, '.task');

  const rendered = view.render();
  const treeEntries = litBinding(rendered, '.entries=') as Array<{
    path: string;
    ignored?: boolean;
    children?: Array<{ path: string; ignored?: boolean }>;
  }>;
  assert.equal(treeEntries[0]?.path, '.task');
  assert.equal(treeEntries[0]?.ignored, true);
  assert.equal(treeEntries[0]?.children?.[0]?.path, '.task/run.json');
  assert.equal(treeEntries[0]?.children?.[0]?.ignored, true);
  assert.equal(treeEntries[1]?.path, 'README.md');
  assert.equal(treeEntries[1]?.ignored, undefined);
});

test('workspace header renders truncated sessionCwd with full path title and copy button', () => {
  const view = makeWorkspace(async () => ({ files: [] }));
  Object.assign(view, {
    sessionCwd: '/Users/alex/dev/farmslot',
    copiedCwd: false,
  });

  const idleText = litText(view.render());
  assert.match(idleText, /data-testid="workspace-cwd"/);
  assert.match(idleText, /title=\/Users\/alex\/dev\/farmslot/);
  assert.match(idleText, /~\/dev\/farmslot/);
  assert.match(idleText, /data-testid="workspace-copy-cwd"/);
  assert.match(idleText, />[\s]*Copy[\s]*</);

  Object.assign(view, { copiedCwd: true });
  const copiedText = litText(view.render());
  assert.match(copiedText, /data-testid="workspace-copy-cwd"/);
  assert.match(copiedText, />[\s]*Copied[\s]*</);
});

test('switching Changes <-> Files keeps open file sticky, loads missing ancestors, and tracks open tabs', async () => {
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const view = makeWorkspace(async (method, params) => {
    const req = (params ?? {}) as Record<string, unknown>;
    requests.push({ method, params: req });
    if (method === 'native.session.workspace.list') {
      if (req.path === '.')
        return { entries: [{ path: 'src', name: 'src', directory: true }], truncated: false };
      if (req.path === 'src')
        return {
          entries: [{ path: 'src/deep', name: 'deep', directory: true }],
          truncated: false,
        };
      if (req.path === 'src/deep')
        return {
          entries: [{ path: 'src/deep/app.ts', name: 'app.ts', directory: false }],
          truncated: false,
        };
    }
    if (method === 'native.session.workspace.changes') {
      return {
        files: [{ path: 'src/deep/app.ts', status: 'M' }],
        scope: 'working-tree',
        availableBaseRefs: ['origin/main', 'main'],
      };
    }
    if (method === 'native.session.workspace.diff') {
      return { path: String(req.path), diff: '@@ -1 +1 @@\n-old\n+new\n' };
    }
    return { path: String(req.path), content: 'export const x = 1;\n' };
  });

  view.changes = {
    files: [{ path: 'src/deep/app.ts', status: 'M' }],
    scope: 'working-tree',
    availableBaseRefs: ['origin/main', 'main'],
  };
  await view.openFile('src/deep/app.ts', 'diff');
  assert.equal(view.selected, 'src/deep/app.ts');
  assert.equal(
    (Reflect.get(view, 'openTabs') as Array<{ path: string }>).map((t) => t.path)[0],
    'src/deep/app.ts',
  );

  // Switching to Files preserves selected + diff and loads ancestors `.` -> `src` -> `src/deep`.
  await (Reflect.get(view, 'switchTab').call(view, 'files') as Promise<void>);
  assert.equal(view.tab, 'files');
  assert.equal(view.selected, 'src/deep/app.ts');
  assert.equal(Reflect.get(view, 'display'), 'diff');
  const listedPaths = requests
    .filter((r) => r.method === 'native.session.workspace.list')
    .map((r) => r.params.path);
  assert.deepEqual(listedPaths, ['.', 'src', 'src/deep']);

  const filesHtml = litText(view.render());
  assert.match(filesHtml, /<tab-bar/);
  assert.match(filesHtml, /data-testid="workspace-open-tabs"/);
  assert.match(filesHtml, /data-testid="workspace-breadcrumbs"/);
  assert.match(filesHtml, /data-testid="workspace-diff-split"/);

  // Switching to an unchanged file in Diff mode falls back cleanly to Source on tab switch.
  await view.openFile('README.md', 'diff');
  await (Reflect.get(view, 'switchTab').call(view, 'changes') as Promise<void>);
  assert.equal(view.selected, 'README.md');
  assert.equal(Reflect.get(view, 'display'), 'source');
});

test('changes tree renders compacted folders with upfront stats, status pills, branch scope picker, and lazy CSV loader', async () => {
  const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const view = makeWorkspace(async (method, params) => {
    const req = (params ?? {}) as Record<string, unknown>;
    rpcCalls.push({ method, params: req });
    if (method === 'native.session.workspace.changes') {
      if (req.scope === 'branch') {
        return {
          files: [
            { path: 'data/daily/stats.csv', status: 'M', additions: 4, deletions: 1 },
            { path: 'notes/todo.md', status: '??' },
          ],
          scope: 'branch',
          baseRef: String(req.baseRef ?? 'origin/main'),
          availableBaseRefs: ['origin/main', 'main'],
        };
      }
      return {
        files: [{ path: 'data/daily/stats.csv', status: 'M', additions: 4, deletions: 1 }],
        scope: 'working-tree',
        availableBaseRefs: ['origin/main', 'main'],
      };
    }
    if (method === 'native.session.workspace.diff') {
      return { path: String(req.path), diff: '@@ -1 +1 @@\n-1\n+2\n' };
    }
    return { path: String(req.path), content: 'day,count\n2026-01-01,10\n2026-01-02,25\n' };
  });

  await view.refresh();
  const initialHtml = litText(view.render());
  assert.match(initialHtml, /data-testid="workspace-change-dir"/);
  assert.match(initialHtml, /data\/daily/);
  // Both the compacted folder row and the file row inside it show upfront +4 / -1 stats in Tree mode.
  assert.equal((initialHtml.match(/\+4/g) ?? []).length, 2);
  assert.equal((initialHtml.match(/-1/g) ?? []).length, 2);
  assert.match(initialHtml, /data-testid=workspace-status-filter-untracked/);
  assert.match(initialHtml, /data-testid="workspace-scope-branch"/);

  // Switch to Branch scope and confirm RPC carries scope: 'branch' (server picks authoritative default baseRef).
  await (Reflect.get(view, 'selectDiffScope').call(view, 'branch') as Promise<void>);
  const branchCall = rpcCalls.find(
    (c) => c.method === 'native.session.workspace.changes' && c.params.scope === 'branch',
  );
  assert.ok(branchCall);
  assert.equal(Reflect.get(view, 'baseRef'), 'origin/main');
  const branchHtml = litText(view.render());
  assert.match(branchHtml, /<sleek-select/);
  assert.match(branchHtml, /data-testid="workspace-base-ref-select"/);
  assert.doesNotMatch(branchHtml, /<select[\s>]/);

  // Opening a CSV file in Source mode triggers the lazy loader through NativeWorkspace.willUpdate -> render().
  await view.openFile('data/daily/stats.csv', 'source');
  if (!getLoadedCsvPreviewRenderer()) {
    let loadedResolve: () => void = () => undefined;
    const loaded = new Promise<void>((resolve) => {
      loadedResolve = resolve;
    });
    Object.assign(view, {
      requestUpdate: () => loadedResolve(),
    });
    Reflect.get(view, 'willUpdate').call(view);
    await loaded;
  }
  const renderedCsv = litText(view.render());
  assert.match(renderedCsv, /data-testid="workspace-csv-table"/);
  assert.match(renderedCsv, /2026-01-01/);
  assert.match(renderedCsv, /class=num/);
});

test('URL bindings persist nativeDiffScope/nativeBaseRef and uncached scope switch keeps scope controls visible while ordering concurrent reads', async () => {
  const { workspaceFields } = await import('./native-workspace/workspace-effects.js');
  const params = new URLSearchParams();
  workspaceFields.diffScope.write(params, 'working-tree');
  assert.equal(params.has('nativeDiffScope'), false, 'default working-tree must be omitted');
  workspaceFields.diffScope.write(params, 'branch');
  workspaceFields.baseRef.write(params, 'origin/main');
  assert.equal(params.get('nativeDiffScope'), 'branch');
  assert.equal(params.get('nativeBaseRef'), 'origin/main');
  assert.equal(workspaceFields.diffScope.read(params), 'branch');
  assert.equal(workspaceFields.baseRef.read(params), 'origin/main');

  // Uncached Branch switch clears stale working-tree rows immediately while keeping availableBaseRefs
  // so the Working tree toggle stays visible during slow/pending reads; out-of-order responses drop.
  const resolvers: Array<(value: NativeWorkspaceChangesResult) => void> = [];
  const view = makeWorkspace(async (method, raw) => {
    const req = (raw ?? {}) as Record<string, unknown>;
    if (method === 'native.session.workspace.changes') {
      if (req.scope === 'branch') {
        return new Promise<NativeWorkspaceChangesResult>((resolve) => {
          resolvers.push(resolve);
        });
      }
      return {
        files: [{ path: 'dirty.ts', status: 'M', additions: 1, deletions: 0 }],
        scope: 'working-tree',
        availableBaseRefs: ['origin/main', 'main'],
      };
    }
    return { path: String(req.path), content: '' };
  });

  await view.refresh();
  assert.equal(view.changes?.files.length, 1);

  const firstBranch = Reflect.get(view, 'selectDiffScope').call(view, 'branch') as Promise<void>;
  // While the first branch request is pending, stale working-tree rows are cleared but scope controls stay rendered.
  assert.equal(view.changes?.files.length, 0);
  assert.deepEqual(view.changes?.availableBaseRefs, ['origin/main', 'main']);
  const pendingHtml = litText(view.render());
  assert.match(pendingHtml, /data-testid="workspace-scope-working"/);
  assert.match(pendingHtml, /Loading changes/);

  // Trigger a second same-scope refresh before the first resolves; resolve the newer one first.
  const secondBranch = view.refresh({ force: true });
  assert.equal(resolvers.length, 2);
  resolvers[1]({
    files: [{ path: 'newer.ts', status: 'A', additions: 5, deletions: 0 }],
    scope: 'branch',
    baseRef: 'origin/main',
    availableBaseRefs: ['origin/main', 'main'],
  });
  await secondBranch;
  assert.deepEqual(
    view.changes?.files.map((f) => f.path),
    ['newer.ts'],
  );

  // Late resolution of the older request must not overwrite the newer list.
  resolvers[0]({
    files: [{ path: 'older-stale.ts', status: 'M', additions: 1, deletions: 0 }],
    scope: 'branch',
    baseRef: 'origin/main',
    availableBaseRefs: ['origin/main', 'main'],
  });
  await firstBranch;
  assert.deepEqual(
    view.changes?.files.map((f) => f.path),
    ['newer.ts'],
  );
});

test('workspace markdown preview delegates rendered view to shared markdown-document-preview and raw view to pierre-file-view', async (t) => {
  const DOMPurify = (await import('dompurify')).default;
  const previousSanitize = DOMPurify.sanitize;
  Reflect.set(DOMPurify, 'sanitize', (value: string) => value);
  t.after(() => {
    Reflect.set(DOMPurify, 'sanitize', previousSanitize);
  });

  const view = makeWorkspace(async () => ({ files: [] }));
  Object.assign(view, {
    tab: 'files',
    selected: 'docs/NOTES.md',
    display: 'source',
    markdownView: 'rendered',
    source: { path: 'docs/NOTES.md', content: '# Guide\n' },
  });

  const renderedHtml = litText(view.render());
  assert.match(renderedHtml, /class="md-doc-body md-doc-rendered"/);
  assert.match(renderedHtml, /data-testid="workspace-markdown"/);
  assert.doesNotMatch(renderedHtml, /<pierre-file-view/);

  Object.assign(view, { markdownView: 'raw' });
  const rawHtml = litText(view.render());
  assert.match(rawHtml, /<pierre-file-view/);
  assert.doesNotMatch(rawHtml, /data-testid="workspace-markdown"/);
});

test('the Terminal tab shows the chat panes without a file read, and a file link leaves it', async () => {
  const methods: string[] = [];
  const view = makeWorkspace(async (method) => {
    methods.push(method);
    return method === 'native.session.workspace.list'
      ? { path: 'src', entries: [] }
      : { path: 'src/app.ts', content: 'x' };
  });
  Object.assign(view, { sessionCwd: '/work/app' });
  await Reflect.get(view, 'switchTab').call(view, 'terminal');
  assert.equal(view.tab, 'terminal');
  assert.deepEqual(methods, []);
  const text = litText(view.render());
  assert.match(text, /<workspace-terminal/);
  assert.match(text, /Changes[^]*Files[^]*Terminal/);
  assert.doesNotMatch(text, /tree-pane/);

  await view.openPath('src/app.ts');
  assert.equal(view.tab, 'files');
  view.tab = 'terminal';
  await view.openExternalPath('/etc/hosts');
  assert.equal(view.tab, 'changes');
});
