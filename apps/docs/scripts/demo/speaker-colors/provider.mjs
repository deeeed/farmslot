// The documented browser provider, plus the shared browser recorder.
import { fileURLToPath } from 'node:url';

import { createCdpVideoRecorder } from '@farmslot/recipe-runner';

import {
  createProvider as attach,
  providerCommands,
} from '../../../../../docs/examples/projects/browser-example/provider.mjs';

export { providerCommands };

export function createProvider(context) {
  const cdpPort = Number(context.options?.cdpPort ?? process.env.RECIPE_CDP_PORT);
  process.env.RECIPE_CDP_PORT = String(cdpPort);
  const { runtime } = attach(context);
  const manifest = fileURLToPath(new URL('./action-manifest.json', import.meta.url));
  return {
    runtime: {
      ...runtime,
      actions: { ...runtime.actions, manifestPath: () => manifest },
      recording: {
        target: () => ({
          kind: 'cdp-page',
          host: '127.0.0.1',
          port: cdpPort,
          targetId: process.env.RECIPE_CDP_PAGE_ID,
        }),
        videoRecorder: async () => createCdpVideoRecorder({ cdpPort }),
      },
    },
  };
}
