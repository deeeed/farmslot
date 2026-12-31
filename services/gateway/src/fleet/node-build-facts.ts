import { isRecord, type NodeBuildProvenance, type NodeNativeHostState } from '@farmslot/protocol';

/** A full commit id (SHA-1 or SHA-256): never a branch or other ref git would resolve. */
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** The runtime build is a SHA-256 content digest. */
const DIGEST = /^[0-9a-f]{64}$/;
const TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
/** A semver release, with an optional prerelease and build: 1.2.3-rc.1+abc. */
const RELEASE = /^\d+\.\d+\.\d+(?:-[\w.-]{1,64})?(?:\+[\w.-]{1,64})?$/;

const matching = (pattern: RegExp, value: unknown) =>
  typeof value === 'string' && pattern.test(value) ? value : undefined;

/** An ISO timestamp naming a real day and hour: Date.parse rolls 2026-02-30 over to March 2. */
function timestamp(value: unknown): string | undefined {
  const parts = typeof value === 'string' ? TIMESTAMP.exec(value) : null;
  if (!parts || !Number.isFinite(Date.parse(parts[0]))) return undefined;
  const [year = 0, month = 0, day = 0, hour = 24] = parts.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return hour < 24 && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? parts[0]
    : undefined;
}

/** The build a node reported, keeping only well-formed values; the rest is dropped, not trusted. */
export function nodeBuildFacts(value: {
  buildSha?: unknown;
  builtAt?: unknown;
  runtimeBuild?: unknown;
}): NodeBuildProvenance {
  const builtAt = timestamp(value.builtAt);
  const buildSha = matching(COMMIT, value.buildSha);
  const runtimeBuild = matching(DIGEST, value.runtimeBuild);
  return {
    ...(buildSha ? { buildSha } : {}),
    ...(builtAt ? { builtAt } : {}),
    ...(runtimeBuild ? { runtimeBuild } : {}),
  };
}

/** The runtime build and eval capsule version a native host reported, when well-formed. */
export function nativeHostBuildFacts(build: unknown, evalCapsuleVersion: unknown) {
  return {
    build: matching(DIGEST, build),
    evalCapsuleVersion:
      typeof evalCapsuleVersion === 'number' &&
      Number.isSafeInteger(evalCapsuleVersion) &&
      evalCapsuleVersion > 0
        ? evalCapsuleVersion
        : undefined,
  };
}

/** A node's native host state, from `node.connect` or its `node.native.host` push. */
export function nodeNativeHostFacts(value: unknown): NodeNativeHostState {
  if (!isRecord(value) || value.nativeHostSkew !== true) return {};
  const version = matching(RELEASE, value.nativeHostRuntimeVersion);
  const { build, evalCapsuleVersion } = nativeHostBuildFacts(
    value.nativeHostRuntimeBuild,
    value.nativeHostEvalCapsuleVersion,
  );
  const incompatible = value.nativeHostEvalCapsuleIncompatible;
  return {
    nativeHostSkew: true,
    ...(version ? { nativeHostRuntimeVersion: version } : {}),
    ...(build ? { nativeHostRuntimeBuild: build } : {}),
    ...(evalCapsuleVersion ? { nativeHostEvalCapsuleVersion: evalCapsuleVersion } : {}),
    ...(typeof incompatible === 'boolean'
      ? { nativeHostEvalCapsuleIncompatible: incompatible }
      : {}),
  };
}

/** The same state from a `native.session.metadata` answer. */
export function nodeMetadataHostFacts(metadata: unknown): NodeNativeHostState {
  if (!isRecord(metadata)) return {};
  return nodeNativeHostFacts({
    nativeHostSkew: metadata.hostUpdatePending,
    nativeHostRuntimeVersion: metadata.hostRuntimeVersion,
    nativeHostRuntimeBuild: metadata.hostRuntimeBuild,
    nativeHostEvalCapsuleVersion: metadata.hostEvalCapsuleVersion,
    nativeHostEvalCapsuleIncompatible: metadata.hostEvalCapsuleIncompatible,
  });
}
