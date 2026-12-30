// ADR-071 Amendment 2: the only modules that may fetch over HTTP. Artifact text and diffs may not.
export const HTTP_FILES = new Map([
  [
    'apps/command-center/ui/src/artifact-response.ts',
    'content store: verifies bytes, then stores them',
  ],
  [
    'apps/companion/src/lib/artifact-response.ts',
    'content store: verifies bytes, then stores them',
  ],
  ['apps/companion/src/lib/gateway-http-auth.ts', 'connection: the authenticated gateway fetch'],
  ['apps/companion/src/lib/held-content.ts', 'content store: verifies bytes, then stores them'],
  ['apps/companion/src/components/MediaViewer.tsx', 'large media fetched on open'],
  ['apps/companion/src/farmslot/recipe-bridge-relay.ts', 'local recipe runner, not the gateway'],
  ['apps/companion/src/lib/native-update-check.ts', 'public GitHub release tags, not the gateway'],
  [
    'apps/command-center/ui/src/utils/gateway-origin.ts',
    'connection: the authenticated gateway fetch',
  ],
  ['apps/command-center/ui/src/local-network-access-check.ts', 'connection: LNA probe'],
  [
    'apps/command-center/ui/src/service-worker/shell-worker.js',
    "the app's own page and build files, never gateway data",
  ],
  [
    'apps/command-center/ui/src/content-prefetch.ts',
    'content store: verifies bytes, then stores them',
  ],
  [
    'apps/command-center/ui/src/components/chat/voice/tinyasr-model.ts',
    'public speech model pinned by SHA-256 and kept in Cache storage, not the gateway',
  ],
  [
    'apps/command-center/ui/src/components/shared/gateway-media-src.ts',
    'large media fetched on open',
  ],
  ['apps/command-center/ui/src/components/shared/media-lightbox.ts', 'large media fetched on open'],
]);
