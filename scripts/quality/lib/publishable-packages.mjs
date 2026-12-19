import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** What each published package must document, ship and export. */
export const packages = [
  {
    name: '@farmslot/protocol',
    dir: 'packages/protocol',
    publicDoc: 'https://farmslot.io/docs/reference/recipe-protocol-v1',
    requiredFiles: ['README.md', 'LICENSE', 'src/index.ts', 'src/recipe/index.ts'],
    packRequiredFiles: ['README.md', 'LICENSE', 'dist/index.js', 'dist/index.d.ts'],
    importCheck:
      "const m = await import('./packages/protocol/dist/index.js'); if (!m.PROTOCOL_VERSION) throw new Error('missing PROTOCOL_VERSION export');",
  },
  {
    name: '@farmslot/review-dispatch',
    dir: 'packages/review-dispatch',
    publicDoc: 'https://farmslot.io/docs/reference/review-modes-warm-cold',
    requiredFiles: ['README.md', 'LICENSE', 'src/index.ts'],
    packRequiredFiles: ['README.md', 'LICENSE', 'dist/index.js', 'dist/index.d.ts'],
    importCheck:
      "const m = await import('./packages/review-dispatch/dist/index.js'); if (typeof m.ReviewDispatchViewModel !== 'function' || typeof m.parseReviewSequence !== 'function') throw new Error('missing shared review picker exports');",
  },
  {
    name: '@farmslot/recipe-runner',
    dir: 'packages/recipe-runner',
    publicDoc: 'https://farmslot.io/docs/architecture/recipe-runner',
    requiredFiles: ['README.md', 'LICENSE', 'src/index.ts', 'src/core/runner.ts'],
    packRequiredFiles: [
      'README.md',
      'LICENSE',
      'dist/index.js',
      'dist/index.d.ts',
      'dist/cli/index.js',
    ],
    importCheck:
      "const m = await import('./packages/recipe-runner/dist/cli/index.js'); if (typeof m.runRecipeRunnerCli !== 'function') throw new Error('missing runRecipeRunnerCli export');",
  },
  {
    name: '@farmslot/recipe-cli',
    dir: 'packages/recipe-cli',
    publicDoc: 'https://farmslot.io/docs/reference/recipe-discovery',
    requiredFiles: ['README.md', 'LICENSE', 'src/index.ts', 'src/cli.ts', 'src/harness/index.ts'],
    packRequiredFiles: [
      'README.md',
      'LICENSE',
      'dist/index.js',
      'dist/index.d.ts',
      'dist/cli.js',
      'dist/harness/index.js',
      'dist/harness/index.d.ts',
    ],
    importCheck:
      "const m = await import('./packages/recipe-cli/dist/index.js'); if (typeof m.runRecipeCli !== 'function') throw new Error('missing runRecipeCli export'); const h = await import('./packages/recipe-cli/dist/harness/index.js'); if (typeof h.configureHarnessHost !== 'function') throw new Error('missing harness configureHarnessHost export');",
  },
  {
    name: '@farmslot/adapter-sdk',
    dir: 'packages/adapter-sdk',
    publicDoc: 'https://farmslot.io/docs/reference/adapter-sdk',
    requiredFiles: ['README.md', 'LICENSE', 'src/index.ts', 'src/registry.ts', 'src/types.ts'],
    packRequiredFiles: ['README.md', 'LICENSE', 'dist/index.js', 'dist/index.d.ts'],
    importCheck:
      "const m = await import('./packages/adapter-sdk/dist/index.js'); if (typeof m.createAdapterRegistry !== 'function') throw new Error('missing createAdapterRegistry export');",
  },
  {
    name: '@farmslot/evidence-viewer',
    dir: 'packages/evidence-viewer',
    publicDoc: 'https://farmslot.io/docs/reference/evidence-viewer',
    requiredFiles: ['README.md', 'LICENSE', 'src/index.ts', 'src/review-page.ts', 'src/publish.ts'],
    packRequiredFiles: ['README.md', 'LICENSE', 'dist/index.js', 'dist/index.d.ts'],
    importCheck:
      "const m = await import('./packages/evidence-viewer/dist/index.js'); if (typeof m.renderEvidenceReviewPage !== 'function' || typeof m.publishEvidence !== 'function') throw new Error('missing evidence viewer exports');",
  },
  {
    name: '@farmslot/adapter-web',
    dir: 'packages/adapter-web',
    publicDoc: 'https://farmslot.io/docs/reference/adapter-web',
    requiredFiles: [
      'README.md',
      'LICENSE',
      'src/browser-cdp.cjs',
      'src/browser-resolver.cjs',
      'src/web-dapp/index.mjs',
    ],
    packRequiredFiles: [
      'README.md',
      'LICENSE',
      'src/browser-cdp.cjs',
      'src/browser-resolver.cjs',
      'src/network-observer.cjs',
      'src/performance-observer.cjs',
      'src/web-dapp/index.mjs',
      'src/web-dapp/launch.mjs',
      'src/web-dapp/wallet-host.mjs',
      'dist/browser-cdp.d.cts',
      'dist/network-observer.d.cts',
      'dist/performance-observer.d.cts',
      'dist/web-dapp/index.d.mts',
    ],
    // performance-observer loads recipe-runner's trace engine on use; the
    // last check loads it the way adapter-web resolves it.
    importCheck:
      "const m = await import('./packages/adapter-web/src/browser-cdp.cjs'); if (typeof m.default.connectBrowserCdp !== 'function') throw new Error('missing connectBrowserCdp export'); const n = await import('./packages/adapter-web/src/network-observer.cjs'); if (typeof n.default.createExtensionNetworkObserver !== 'function') throw new Error('missing createExtensionNetworkObserver export'); const p = await import('./packages/adapter-web/src/performance-observer.cjs'); if (typeof p.default.createExtensionPerformanceBackend !== 'function') throw new Error('missing createExtensionPerformanceBackend export'); const { createRequire } = await import('node:module'); const t = createRequire(new URL('./packages/adapter-web/package.json', import.meta.url))('@farmslot/recipe-runner/runtime/cdp-trace'); if (typeof t.createCdpTraceCollector !== 'function') throw new Error('adapter-web cannot load createCdpTraceCollector'); const w = await import('./packages/adapter-web/src/web-dapp/index.mjs'); if (typeof w.createWebDappAdapter !== 'function') throw new Error('missing createWebDappAdapter export');",
  },
  {
    name: '@farmslot/adapter-node',
    dir: 'packages/adapter-node',
    publicDoc: 'https://farmslot.io/docs/reference/adapter-node',
    requiredFiles: [
      'README.md',
      'LICENSE',
      'src/index.ts',
      'src/node-adapter.ts',
      'scripts/cleanup.sh',
    ],
    packRequiredFiles: [
      'README.md',
      'LICENSE',
      'dist/index.js',
      'dist/index.d.ts',
      'scripts/cleanup.sh',
    ],
    importCheck:
      "const m = await import('./packages/adapter-node/dist/index.js'); if (typeof m.createNodeAdapter !== 'function') throw new Error('missing createNodeAdapter export');",
  },
  {
    name: '@farmslot/agent-runtime',
    dir: 'packages/agent-runtime',
    publicDoc: 'https://farmslot.io/docs/reference/agent-runtime',
    requiredFiles: [
      'README.md',
      'LICENSE',
      'bin/farmslot-agent.mjs',
      'src/index.ts',
      'scripts/mark-checklist-step.cjs',
      'scripts/worker-terminal-contract.cjs',
      'scripts/check-task-artifact-contract.mjs',
      'scripts/acceptance-ledger.cjs',
      'scripts/acceptance-cli.cjs',
      'scripts/acceptance-contract.cjs',
      'scripts/acceptance-contract.d.cts',
      'scripts/review-coverage.cjs',
      'scripts/review-coverage.d.cts',
      'scripts/context-compaction.cjs',
      'scripts/context-compaction.d.cts',
    ],
    packRequiredFiles: [
      'README.md',
      'LICENSE',
      'bin/farmslot-agent.mjs',
      'dist/index.js',
      'dist/index.d.ts',
      'scripts/mark-checklist-step.cjs',
      'scripts/worker-terminal-contract.cjs',
      'scripts/check-task-artifact-contract.mjs',
      'scripts/acceptance-ledger.cjs',
      'scripts/acceptance-cli.cjs',
      'scripts/acceptance-contract.cjs',
      'scripts/acceptance-contract.d.cts',
      'scripts/review-coverage.cjs',
      'scripts/review-coverage.d.cts',
      'scripts/context-compaction.cjs',
      'scripts/context-compaction.d.cts',
    ],
    importCheck:
      "const m = await import('./packages/agent-runtime/dist/index.js'); if (m.AGENT_RUNTIME_PACKAGE !== '@farmslot/agent-runtime') throw new Error('missing agent-runtime root export'); const c = await import('@farmslot/agent-runtime/scripts/context-compaction.cjs'); const r = await import('@farmslot/agent-runtime/scripts/review-coverage.cjs'); if (typeof c.claudeCompactionArgs !== 'function' || typeof r.composeReviewArtifacts !== 'function') throw new Error('missing review helper exports');",
  },
  {
    name: '@farmslot/adapter-rn',
    dir: 'packages/adapter-rn',
    publicDoc: 'https://farmslot.io/docs/guides/adapter-rn',
    requiredFiles: [
      'README.md',
      'LICENSE',
      'bin/farmslot-adapter-rn.mjs',
      'src/index.ts',
      'src/performance-observer.ts',
      'templates/scripts/agentic/recipe/recipes/expo.config.recipe.json',
    ],
    packRequiredFiles: [
      'README.md',
      'LICENSE',
      'bin/farmslot-adapter-rn.mjs',
      'dist/index.js',
      'dist/index.d.ts',
      'dist/cli.js',
      'dist/performance-observer.js',
      'dist/performance-observer.d.ts',
      'templates/scripts/agentic/recipe/recipes/expo.config.recipe.json',
    ],
    importCheck:
      "const m = await import('./packages/adapter-rn/dist/cli.js'); if (typeof m.runAdapterRnCli !== 'function') throw new Error('missing runAdapterRnCli export'); const p = await import('./packages/adapter-rn/dist/performance-observer.js'); if (typeof p.createAndroidGfxinfoPerformanceBackend !== 'function' || typeof p.createReactNativeTracePerformanceBackend !== 'function') throw new Error('missing performance-observer exports');",
  },
  {
    name: '@farmslot/skills',
    dir: 'packages/skills',
    publicDoc: 'https://farmslot.io/docs/guides/recipe-skills-adoption',
    requiredFiles: [
      'README.md',
      'LICENSE',
      'bin/farmslot-skills.mjs',
      'src/index.ts',
      'skills/recipe-cook/SKILL.md',
      'skills/recipe-quality/SKILL.md',
      'skills/recipe-doctor/SKILL.md',
      'skills/recipe-harness/SKILL.md',
      'skills/project-adopt/SKILL.md',
      'schemas/recipe-cook-learning.schema.json',
      'scripts/lib.cjs',
      'scripts/prepare-cooking-run.cjs',
      'scripts/run-cooking-lane.cjs',
      'scripts/record-validator-run.cjs',
    ],
    packRequiredFiles: [
      'README.md',
      'LICENSE',
      'bin/farmslot-skills.mjs',
      'dist/index.js',
      'dist/index.d.ts',
      'skills/recipe-cook/SKILL.md',
      'skills/recipe-quality/SKILL.md',
      'skills/recipe-doctor/SKILL.md',
      'skills/recipe-harness/SKILL.md',
      'skills/project-adopt/SKILL.md',
      'schemas/recipe-cook-learning.schema.json',
      'scripts/lib.cjs',
      'scripts/prepare-cooking-run.cjs',
      'scripts/run-cooking-lane.cjs',
      'scripts/record-validator-run.cjs',
    ],
    importCheck:
      "const m = await import('./packages/skills/dist/index.js'); if (!m.FARMSLOT_SKILL_NAMES?.includes('recipe-cook')) throw new Error('missing recipe-cook export');",
  },
  {
    name: '@farmslot/capabilities',
    dir: 'packages/capabilities',
    publicDoc: 'https://farmslot.io/docs/reference/capabilities',
    requiredFiles: [
      'README.md',
      'LICENSE',
      'src/index.ts',
      'src/fs-watch.ts',
      'src/screen-frame.ts',
      'src/screen-h264.ts',
    ],
    packRequiredFiles: [
      'README.md',
      'LICENSE',
      'dist/index.js',
      'dist/index.d.ts',
      'dist/fs-watch.js',
      'dist/screen-frame.js',
      'dist/screen-h264.js',
    ],
    importCheck:
      "const m = await import('./packages/capabilities/dist/fs-watch.js'); if (typeof m.expandTilde !== 'function') throw new Error('missing expandTilde export');",
  },
  {
    name: '@farmslot/handoff',
    dir: 'packages/handoff',
    publicDoc: 'https://farmslot.io/docs/guides/learning-package',
    requiredFiles: [
      'README.md',
      'LICENSE',
      'src/index.ts',
      'src/bin/handoff.ts',
      'schemas/manifest.schema.json',
      'schemas/index-row.schema.json',
      'templates/task-default.md',
    ],
    packRequiredFiles: [
      'README.md',
      'LICENSE',
      'dist/index.js',
      'dist/index.d.ts',
      'dist/bin/handoff.js',
      'schemas/manifest.schema.json',
      'schemas/index-row.schema.json',
      'templates/task-default.md',
    ],
    importCheck:
      "const m = await import('./packages/handoff/dist/index.js'); if (typeof m.assembleLearningPackage !== 'function' || m.SCHEMA_VERSION !== 1) throw new Error('missing handoff root exports');",
  },
  {
    name: '@farmslot/capture-helper',
    dir: 'packages/capture-helper',
    publicDoc: 'https://farmslot.io/docs/architecture/resource-management-and-streaming',
    requiredFiles: [
      'README.md',
      'LICENSE',
      'CHANGELOG.md',
      'Package.swift',
      'bin/capture-helper.js',
      'bin/backend.js',
      'bin/platforms/linux.js',
      'scripts/postinstall.js',
      'scripts/lib/native-binary.js',
      'src/linux/x11-grabber.c',
    ],
    packRequiredFiles: [
      'README.md',
      'LICENSE',
      'CHANGELOG.md',
      'Package.swift',
      'bin/capture-helper.js',
      'bin/backend.js',
      'bin/platforms/linux.js',
      'scripts/postinstall.js',
      'scripts/lib/native-binary.js',
      'src/linux/x11-grabber.c',
    ],
    strictPublishRequiredFiles: ['native/capture-helper', 'native/capture-helper.sha256'],
    strictPublishCheck: (pkg) => {
      if (process.platform !== 'darwin') {
        return `${pkg.name} strict publish must run on macOS so the signed universal native binary is bundled.`;
      }
      const binaryPath = path.join('packages/capture-helper', 'native/capture-helper');
      const checksumPath = path.join('packages/capture-helper', 'native/capture-helper.sha256');
      if (!existsSync(binaryPath) || !existsSync(checksumPath)) {
        return `${pkg.name} strict publish requires built native/capture-helper and native/capture-helper.sha256.`;
      }
      const expectedHash = readFileSync(checksumPath, 'utf8').trim().split(/\s+/)[0];
      if (!/^[0-9a-f]{64}$/i.test(expectedHash)) {
        return `${pkg.name} native/capture-helper.sha256 must contain a valid 64-char SHA256 digest.`;
      }
      const actualHash = createHash('sha256').update(readFileSync(binaryPath)).digest('hex');
      if (actualHash !== expectedHash.toLowerCase()) {
        return `${pkg.name} native/capture-helper.sha256 (${expectedHash}) does not match native/capture-helper (${actualHash}).`;
      }
      const archs = spawnSync('lipo', ['-archs', binaryPath], { encoding: 'utf8' });
      const archText = archs.status === 0 ? archs.stdout.trim() : '';
      if (!archText.includes('arm64') || !archText.includes('x86_64')) {
        return `${pkg.name} native/capture-helper must be a universal binary (arm64 + x86_64), got: ${archText || 'unknown'}.`;
      }
      const ver = spawnSync(binaryPath, ['version', '--json'], {
        encoding: 'utf8',
        timeout: 15_000,
      });
      if (ver.status !== 0) {
        return `${pkg.name} native/capture-helper version --json failed: ${ver.stderr || ver.stdout}`;
      }
      let parsed;
      try {
        parsed = JSON.parse(ver.stdout);
      } catch {
        return `${pkg.name} native/capture-helper version --json returned invalid JSON.`;
      }
      if (parsed.version !== pkg.version) {
        return `${pkg.name} native/capture-helper reports version ${parsed.version}, expected ${pkg.version} (sync BuildInfo.swift before publishing).`;
      }
      return null;
    },
    importCheck:
      "const m = await import('./packages/capture-helper/scripts/lib/native-binary.js'); if (typeof m.decidePostinstallOutcome !== 'function' || typeof m.isMonorepoWorkspace !== 'function') throw new Error('missing capture-helper native-binary exports');",
  },
];
