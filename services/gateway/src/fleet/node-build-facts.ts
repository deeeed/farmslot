import type { NodeBuildProvenance, NodeNativeHostState } from '@farmslot/protocol';

/** A full commit id (SHA-1 or SHA-256): never a branch or other ref git would resolve. */
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** The runtime build is a SHA-256 content digest. */
const DIGEST = /^[0-9a-f]{64}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const RELEASE = /^\d+\.\d+\.\d+(?:[-+][\w.-]{1,64})?$/;

const matching = (pattern: RegExp, value: unknown) =>
  typeof value === 'string' && pattern.test(value) ? value : undefined;

/** The build a node reported, keeping only well-formed values; the rest is dropped, not trusted. */
export function nodeBuildFacts(value: {
  buildSha?: unknown;
  builtAt?: unknown;
  runtimeBuild?: unknown;
}): NodeBuildProvenance {
  const builtAt = matching(TIMESTAMP, value.builtAt);
  const buildSha = matching(COMMIT, value.buildSha);
  const runtimeBuild = matching(DIGEST, value.runtimeBuild);
  return {
    ...(buildSha ? { buildSha } : {}),
    ...(builtAt && Number.isFinite(Date.parse(builtAt)) ? { builtAt } : {}),
    ...(runtimeBuild ? { runtimeBuild } : {}),
  };
}

/** A node's native host state, from `node.connect` or its `node.native.host` push. */
export function nodeNativeHostFacts(value: unknown): NodeNativeHostState {
  if (!value || typeof value !== 'object' || !('nativeHostSkew' in value)) return {};
  if (value.nativeHostSkew !== true) return {};
  const version =
    'nativeHostRuntimeVersion' in value
      ? matching(RELEASE, value.nativeHostRuntimeVersion)
      : undefined;
  return { nativeHostSkew: true, ...(version ? { nativeHostRuntimeVersion: version } : {}) };
}
