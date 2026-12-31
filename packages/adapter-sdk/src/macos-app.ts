// macos-app.ts: a ProjectRuntime for one native Mac app, driven through the computer-use lease.
import type { RecordingTarget } from '@farmslot/recipe-runner';
import {
  computerUseLeaseStatus,
  createComputerUseTransport,
  type CreateComputerUseTransportOptions,
} from '@farmslot/recipe-runner/runtime/computer-use';

import { defineAdapter } from './registry.js';
import type {
  ActionCatalog,
  AdapterDetect,
  AdapterHarness,
  AdapterHints,
  AdapterRun,
  AdapterRuntimeStatus,
  ProjectRuntime,
} from './types.js';

export interface MacosAppAdapterConfig extends CreateComputerUseTransportOptions {
  /** Registry key and the value of `--adapter`. */
  id: string;
  hints: AdapterHints;
  /** The project's action manifest and any actions it ships beyond the standard ones. */
  actions: Pick<ActionCatalog, 'manifestPath' | 'manifestPaths' | 'adapters' | 'inputFindings'> &
    Partial<Pick<ActionCatalog, 'semantic'>>;
  harness: AdapterHarness;
  detect?: AdapterDetect;
  run?: AdapterRun;
}

const NOT_LEASED =
  'Ask Farmslot for the project’s computer-use capability; `farmslot doctor --nodes` lists what a Mac still needs.';

async function leaseStatus(target: string): Promise<AdapterRuntimeStatus> {
  try {
    const { expiresAt } = await computerUseLeaseStatus(target);
    return {
      decision: 'ready',
      reasonCode: 'computer-use-leased',
      reasons: [`This checkout holds the Mac's screen until ${expiresAt}.`],
    };
  } catch (error) {
    return {
      decision: 'acquire',
      reasonCode: 'computer-use-not-leased',
      reasons: [error instanceof Error ? error.message : String(error)],
      nextAction: NOT_LEASED,
    };
  }
}

export function createMacosAppAdapter(config: MacosAppAdapterConfig): ProjectRuntime {
  const { id, hints, bundleId, windowTitle } = config;
  const transport = createComputerUseTransport({
    bundleId,
    ...(windowTitle === undefined ? {} : { windowTitle }),
  });
  const noServer = `${id} drives an installed Mac app; it has no dev server.`;
  return defineAdapter<ProjectRuntime>({
    id,
    sdkVersion: 1,
    headless: false,
    resolveSlotPorts() {
      // The app is found by bundle id; it has no port or device to resolve.
    },
    runtimeStatus: leaseStatus,
    devServer: {
      label: 'dev-server',
      describe: () => 'no dev server (Mac app)',
      stop: () => ({ kind: 'headless', message: noServer, userAction: hints.relaunch }),
    },
    logSources: () => [],
    appLogSource: () => null,
    hints,
    ...(config.detect ? { detect: config.detect } : {}),
    launch: async ({ usage }) =>
      usage(`${id} opens its app when a recipe runs.`, 'run a recipe while a run holds the lease'),
    actions: {
      semantic: [],
      cdpTarget: { transport: 'none', probePath: '' },
      ...config.actions,
      ui: () => ({ base: transport }),
    },
    harness: config.harness,
    runtimeContext: { forbiddenFields: ['cdpPort', 'watcherPort', 'metroPort', 'simulator'] },
    recording: {
      async target({ projectRoot }): Promise<RecordingTarget> {
        const { windowId } = await transport.window(projectRoot);
        return { kind: 'window-id', windowId: String(windowId) };
      },
    },
    readiness: {
      async liveChecks(target) {
        const status = await leaseStatus(target);
        const ready = status.decision === 'ready';
        return [
          {
            id: 'computer-use',
            status: ready ? 'pass' : 'fail',
            required: false,
            message: status.reasons.join(' '),
            ...(ready ? {} : { userAction: NOT_LEASED }),
          },
        ];
      },
    },
    failurePatterns: {
      environment: {
        // The transport prefixes every failure with its code; these are the Mac's state, not the app's.
        pattern:
          /computer use: (?:COMPUTER_USE_[A-Z_]+|SCREEN_LOCKED|FOCUS_MOVED|DRIVER_EXITED|screen_locked\w*)/,
        message:
          'The Mac could not be driven: its screen, lease or permissions stopped the recipe.',
        userAction: NOT_LEASED,
      },
    },
    ...(config.run ? { run: config.run } : {}),
  });
}
