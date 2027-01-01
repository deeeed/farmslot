import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { resolve } from 'path';
import { defineConfig } from 'vite';

import { commandCenterDevBind, devGatewayPortDefine } from './src/dev-server-bind.ts';
import { tinyAsrWasm } from './tinyasr-wasm-plugin.ts';

const uiPackage = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')) as {
  version?: string;
};
const appVersion = uiPackage.version ?? 'dev';

/** Recent UI commits `[sha, subject]` for the lazy What's new delta, newest first. */
function readUiCommits(): Array<[string, string]> {
  try {
    const log = execFileSync(
      'git',
      [
        'log',
        '-n',
        '120',
        '--format=%h%x09%s',
        '--abbrev=12',
        '--',
        '.',
        '../../../packages/theme',
      ],
      { cwd: __dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return log
      .split('\n')
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('\t')), line.slice(line.indexOf('\t') + 1)]);
  } catch {
    // A build outside a git checkout (published tarball) has no history; the modal keeps release notes.
    return [];
  }
}
const uiCommits = readUiCommits();
// The eager shell only needs to know whether the lazy release notes have anything to show.
const releaseNotes = JSON.parse(
  readFileSync(resolve(__dirname, 'src/generated/release-notes.json'), 'utf8'),
) as { items?: unknown[] };
const releaseNoteCount = (releaseNotes.items ?? []).filter(
  (item) => typeof item === 'string' && item.length > 0,
).length;

const gatewayPort = Number(process.env.GATEWAY_PORT) || 7777;
const gatewayHost = process.env.GATEWAY_PROXY_HOST || process.env.GATEWAY_HOST || '127.0.0.1';
const vitePort = Number(process.env.VITE_PORT) || 5174;
const gatewayTarget = `http://${gatewayHost}:${gatewayPort}`;
const base = process.env.FARMSLOT_CC_BASE || process.env.VITE_BASE || '/';
const hmr = process.env.FARMSLOT_DEV_UI_HMR !== '0';
const devBind = commandCenterDevBind(process.env);

/**
 * `packages/protocol/src/client-cache` modules to leave out of the `protocol-cache` chunk: the
 * barrel, and code only chat, sessions, plans, diffs or stored artifacts use. Pinning one would load
 * it, and everything it imports, on every page. Unpinned, Rollup keeps it with the views that use it.
 */
const LAZY_CLIENT_CACHE_MODULES = [
  'artifact-response.ts',
  'conformance.ts',
  'diff-apply.ts',
  'execution-plan.ts',
  'fleet-pr-worktrees.ts',
  'index.ts',
  'live-plan-field.ts',
  'live-plan-graph-rows.ts',
  'live-plan-panel.ts',
  'live-plan-pr-facts.ts',
  'live-plan-rows.ts',
  'native-card-keys.ts',
  'native-card-receipt-sync.ts',
  'cache.ts',
  'cache/conversations.ts',
  'delta-coalescer.ts',
  'native-context-meter.ts',
  'native-conversation-events.ts',
  'native-conversation-history.ts',
  'native-conversation-omissions.ts',
  'native-conversation-opening-prompt.ts',
  'native-conversation-reset.ts',
  'native-conversation-window.ts',
  'native-conversation.ts',
  'native-history.ts',
  'native-history-read.ts',
  'native-message-origin.ts',
  'native-profile-read-issue.ts',
  'native-session-bookmarks.ts',
  'native-session-chapters.ts',
  'native-session-outline-client.ts',
  'native-session-outline-fields.ts',
  'native-session-skills.ts',
  'native-session-terms.ts',
  'native-subagent-coalesce.ts',
  'native-turn-usage-equal.ts',
  'pending-dispatches.ts',
  'prefetch-state.ts',
  'prefetch.ts',
  'session-control-plane-view.ts',
  'session-search-view.ts',
  'session-work-link-list.ts',
  'terminal-text.ts',
  'text-diff.ts',
  'text-links.ts',
  'tool-output-delta.ts',
  'work-graph-dismiss.ts',
  'work-graph-goal-form.ts',
  'work-graph-node-views.ts',
  'work-panel-field.ts',
];

export default defineConfig({
  base,
  plugins: [
    tinyAsrWasm(),
    {
      name: 'shell-worker',
      apply: 'build',
      generateBundle: {
        order: 'post',
        handler(_options, bundle) {
          const source = readFileSync(
            resolve(__dirname, 'src/service-worker/shell-worker.js'),
            'utf8',
          );
          // Fingerprinted names change with their content, so they name the build.
          const version = createHash('sha256')
            .update(source)
            .update(Object.keys(bundle).sort().join('\n'))
            .digest('hex')
            .slice(0, 16);
          this.emitFile({
            type: 'asset',
            fileName: 'sw.js',
            source: source.replace('__SHELL_VERSION__', version),
          });
        },
      },
    },
    {
      name: 'operator-ui-reload-policy',
      configureServer(server) {
        if (hmr) return;
        // Chrome queues same-origin WebSockets behind an unfinished HMR handshake.
        server.httpServer?.on('upgrade', (request, socket) => {
          if (request.headers['sec-websocket-protocol'] === 'vite-hmr')
            socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        });
      },
    },
  ],
  root: resolve(__dirname),
  define: {
    __FARMSLOT_APP_VERSION__: JSON.stringify(appVersion),
    __FARMSLOT_BUILD_SHA__: JSON.stringify(uiCommits[0]?.[0] ?? ''),
    __FARMSLOT_UI_COMMITS__: JSON.stringify(uiCommits),
    __FARMSLOT_RELEASE_NOTE_COUNT__: JSON.stringify(releaseNoteCount),
    'import.meta.env.VITE_FARMSLOT_DEV_GATEWAY_PORT': JSON.stringify(
      devGatewayPortDefine(process.env),
    ),
  },
  resolve: {
    alias: {
      '@farmslot/adapter-sdk/evidence': resolve(
        __dirname,
        '../../../packages/adapter-sdk/src/evidence.ts',
      ),
      '@farmslot/recipe-runner/evidence': resolve(
        __dirname,
        '../../../packages/recipe-runner/src/evidence/index.ts',
      ),
      '@farmslot/protocol': resolve(__dirname, '../../../packages/protocol/src'),
      '@farmslot/review-dispatch': resolve(__dirname, '../../../packages/review-dispatch/src'),
      '@farmslot/theme': resolve(__dirname, '../../../packages/theme/src'),
      '@farmslot/local-store': resolve(__dirname, '../../../packages/local-store/src'),
    },
  },
  optimizeDeps: {
    include: ['@siteed/tinyasr.rn'],
    exclude: ['@sqlite.org/sqlite-wasm'],
  },
  worker: { format: 'es' },
  server: {
    ...devBind,
    port: vitePort,
    strictPort: true,
    // Background agents edit UI source in bursts (5–20 files in seconds). Without
    // coalescing, Vite fires a full page reload per save — 76 `@customElement`
    // re-registrations + Monaco re-init stack up and trigger Chrome's
    // "Page Unresponsive" watchdog. `awaitWriteFinish` waits for writes to
    // settle, then reloads once. `hmr.overlay: false` keeps the page interactive
    // so the user can still kill a runaway tab.
    watch: {
      // A served-UI build in progress beside dist/ (scripts/build-ui-atomic.mjs).
      ignored: ['**/.dist-*/**'],
      awaitWriteFinish: { stabilityThreshold: 400, pollInterval: 50 },
    },
    hmr: hmr ? { overlay: false } : false,
    // Vite still opens its reconnect/reload socket with hmr:false.
    ws: hmr ? undefined : false,
    proxy: {
      '/ws': {
        target: gatewayTarget,
        ws: true,
      },
      '/api': {
        target: gatewayTarget,
      },
      '/drops': {
        target: gatewayTarget,
      },
      '/clips': {
        target: gatewayTarget,
      },
    },
  },
  build: {
    outDir: resolve(__dirname, 'dist'),
    emptyOutDir: true,
    manifest: true,
    // Skip per-chunk gzip reporting and serialize Rollup file ops to reduce peak build memory
    // so memory-constrained gateway hosts with swap and cgroup headroom can build in-place.
    reportCompressedSize: false,
    rollupOptions: {
      maxParallelFileOps: 1,
      treeshake: {
        // Internal pure-ESM workspace packages have no module-evaluation side effects;
        // marking them pure prevents Rollup from hoisting unused barrel re-exports
        // (e.g. interactive-cards, review-history, PR rule config) into cold-start chunks.
        moduleSideEffects(id) {
          if (
            id.includes('/packages/protocol/src/') ||
            id.includes('/packages/review-dispatch/src/') ||
            id.includes('/packages/theme/src/')
          ) {
            return false;
          }
          return true;
        },
      },
      output: {
        // Isolate the unconditionally-loaded client-cache runtime into its own
        // cacheable chunk so UI-only deploys preserve its HTTP cache entry and
        // start-*.js stays compact. Keep session-analytics derivation and UI
        // formatting out of protocol-cache so they load lazily with chat views.
        manualChunks(id) {
          if (id.includes('/packages/protocol/src/client-cache/execution-plan-view.ts')) {
            return 'execution-plan-view';
          }
          if (LAZY_CLIENT_CACHE_MODULES.some((file) => id.endsWith(`/client-cache/${file}`))) {
            return undefined;
          }
          if (
            id.includes('/packages/protocol/src/surfaces/view-links-schema.ts') ||
            id.includes('/packages/protocol/src/client-cache/')
          ) {
            return 'protocol-cache';
          }
          if (
            id.includes(
              '/packages/protocol/src/native-session-models/session-analytics-derive.ts',
            ) ||
            id.includes('/packages/protocol/src/native-session-models/session-analytics-format.ts')
          ) {
            return 'native-session-analytics';
          }
          return undefined;
        },
      },
    },
  },
});
