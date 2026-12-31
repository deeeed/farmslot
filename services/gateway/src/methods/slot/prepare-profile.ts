// methods/slot/prepare-profile.ts — prepare profile resolution + precondition checks (ADR-037)

import { requiredSkillPaths, selectRequiredSkills } from '@farmslot/agent-runtime/task-init';
import { parseRequiredSkillsConfig, type PrepareRequirement } from '@farmslot/protocol';

import {
  execOnSlot,
  expandHook,
  farmNodeResolveSnippet,
  getProjectField,
  type ProjectVars,
  type RawProjectJson,
  type SlotVars,
  withProjectMachineEnv,
} from '../../core/index.js';
import { shellQuote } from '../../core/tmux.js';
import {
  blindReviewPrepareProfile,
  configuredPrepareProfileNames,
  CORE_PROFILE,
  expandPrepareProfileHook,
  type PrepareProfileFallback,
  type PrepareProfileSelection,
  type ResolvedPrepareProfile,
  resolvePrepareProfile,
} from '../../prepare/prepare-profile-config.js';

import { runHealthCheck } from './check.js';

export {
  configuredPrepareProfileNames,
  CORE_PROFILE,
  expandPrepareProfileHook,
  type PrepareProfileFallback,
  type PrepareProfileSelection,
  type ResolvedPrepareProfile,
  resolvePrepareProfile,
};

export interface RequirementCheckResult {
  requirement: PrepareRequirement;
  ok: boolean;
  detail: string;
}

export interface RequirementCheckContext {
  vars: SlotVars;
  projectJson: RawProjectJson;
  projectVars?: ProjectVars;
  runtimeDir: string;
  /**
   * The run's intended work ref (params.branch), resolved before the git phase
   * runs — empty when the run targets no work branch. Exposed to the
   * artifact_check hook as {{prepare_ref}} so an artifact probe checks the ref
   * the run will actually run, not the slot's pre-checkout HEAD (selection
   * precedes the git phase).
   */
  prepareRef?: string;
  /** The flow this prepare serves, when the caller knows it (dispatch does). */
  flow?: string;
  /** The run's effective domain, resolved before selection (prepare.ts). */
  domain?: string;
  /**
   * The project default branch. Exposed to the artifact_check hook as
   * {{prepare_default_ref}} so a probe can implement ordered resolution — try
   * the work ref first, then fall back to the default ref — without hardcoding
   * the default branch name in the project script.
   */
  prepareDefaultRef?: string;
  /**
   * A blind trial's verified base commit, exposed as {{prepare_base_sha}} (empty
   * otherwise) so a probe can select the artifact built for the trial's base.
   */
  prepareBaseSha?: string;
}

// Deps inputs hashed for the deps_current sentinel. Keep in sync with
// @farmslot/recipe-runner/runtime/deps-readiness DEPS_INPUTS.
const DEPS_FINGERPRINT_INPUTS = ['package.json', 'yarn.lock', '.yarnrc.yml', '.tool-versions'];

// Lockfiles hashed when Node is unavailable on the slot (legacy fallback).
const LOCKFILE_CANDIDATES = [
  'yarn.lock',
  'package-lock.json',
  'pnpm-lock.yaml',
  'bun.lockb',
  'Gemfile.lock',
  'Cargo.lock',
  'go.sum',
];

export function depsSentinelPath(runtimeDir: string): string {
  return `${runtimeDir}/deps.lock-hash`;
}

const DEPS_FINGERPRINT_NODE = [
  "const fs=require('fs'),crypto=require('crypto'),path=require('path');",
  `const inputs=${JSON.stringify(DEPS_FINGERPRINT_INPUTS)};`,
  "const h=crypto.createHash('sha256');",
  'for (const rel of inputs) {',
  '  const abs=path.join(process.cwd(),rel);',
  '  if (!fs.existsSync(abs)) continue;',
  "  h.update(rel); h.update('\\0'); h.update(fs.readFileSync(abs)); h.update('\\0');",
  '}',
  "process.stdout.write(h.digest('hex'));",
].join('');

function depsFingerprintSnippet(): string {
  return `"$_fs_node" -e ${shellQuote(DEPS_FINGERPRINT_NODE)}`;
}

function lockfileHashSnippet(): string {
  // `cat $files` is deliberately unquoted: word splitting is safe because
  // LOCKFILE_CANDIDATES are space-free by construction.
  return [
    `files=""`,
    `for f in ${LOCKFILE_CANDIDATES.join(' ')}; do [ -f "$f" ] && files="$files $f"; done`,
    `if [ -n "$files" ]; then`,
    `  if command -v sha256sum >/dev/null 2>&1; then cat $files | sha256sum; else cat $files | shasum -a 256; fi | cut -d' ' -f1`,
    `fi`,
  ].join('\n');
}

/** Prefer harness fingerprint via farm Node; fall back to lockfile hash when Node is absent. */
function depsHashSnippet(): string {
  return [
    farmNodeResolveSnippet(),
    `if [ "$_fs_node" != node ] || command -v node >/dev/null 2>&1; then`,
    `  ${depsFingerprintSnippet()}`,
    `else`,
    lockfileHashSnippet()
      .split('\n')
      .map((line) => `  ${line}`)
      .join('\n'),
    `fi`,
  ].join('\n');
}

export function buildDepsFingerprintCommand(repo: string): string {
  return `cd ${shellQuote(repo)} && ${depsHashSnippet()}`;
}

/**
 * Written after a successful deps install so deps_current can compare the
 * deps-input fingerprint the installed tree was built from. No inputs → sentinel
 * is removed, which keeps deps_current failing (conservative).
 */
export function buildDepsSentinelWriteCommand(repo: string, runtimeDir: string): string {
  const sentinel = depsSentinelPath(runtimeDir);
  const hashCapture = `hash=$(\n${depsHashSnippet()}\n)`;
  return [
    `cd ${shellQuote(repo)}`,
    `mkdir -p ${shellQuote(runtimeDir)}`,
    hashCapture,
    `if [ -n "$hash" ]; then echo "$hash" > ${shellQuote(sentinel)}; else rm -f ${shellQuote(sentinel)}; fi`,
  ].join(' && ');
}

/**
 * A lead-driven run installs nothing (ADR-088), so its worker may start on dependencies from an
 * older lockfile. Undefined when they match, or when no install was ever recorded to compare.
 */
export async function staleDepsWarning(
  vars: SlotVars,
  runtimeDir: string,
  exec: typeof execOnSlot = execOnSlot,
): Promise<string | undefined> {
  const { stdout } = await exec(
    vars,
    `${buildDepsFingerprintCommand(vars.remoteRepo)}; echo; cat ${shellQuote(depsSentinelPath(runtimeDir))} 2>/dev/null`,
  );
  const [current, recorded] = stdout.split('\n').filter((line) => line.trim() !== '');
  if (!current || !recorded || current.trim() === recorded.trim()) return undefined;
  return 'WARNING: package.json or the lockfile changed since the last install in this checkout. Nothing was installed; ask the worker to install if it needs the new dependencies';
}

/** Makes deps_current fail until a full deps phase records its install again. */
export function buildDepsSentinelRemoveCommand(repo: string, runtimeDir: string): string {
  return `cd ${shellQuote(repo)} && rm -f ${shellQuote(depsSentinelPath(runtimeDir))}`;
}

/**
 * Last meaningful line a failing probe printed, preferring stdout and falling
 * back to stderr, so requirement failure details carry the probe's own reason
 * regardless of which stream it reported on.
 */
export function probeFailureReason(stdout: string, stderr: string): string | undefined {
  const lastLine = (text: string) =>
    text
      .trim()
      .split('\n')
      .filter((line) => line.trim() !== '')
      .pop()
      ?.trim();
  return lastLine(stdout) ?? lastLine(stderr);
}

export async function checkPrepareRequirement(
  requirement: PrepareRequirement,
  ctx: RequirementCheckContext,
  exec: typeof execOnSlot = execOnSlot,
): Promise<RequirementCheckResult> {
  const {
    vars,
    projectJson,
    projectVars,
    runtimeDir,
    prepareRef,
    prepareDefaultRef,
    prepareBaseSha,
    flow,
    domain,
  } = ctx;
  switch (requirement) {
    case 'deps_current': {
      const sentinel = depsSentinelPath(runtimeDir);
      const r = await exec(
        vars,
        `cd ${shellQuote(vars.remoteRepo)} && cat ${shellQuote(sentinel)} 2>/dev/null`,
      );
      const recorded = r.stdout.trim();
      if (!recorded) {
        return { requirement, ok: false, detail: `no deps sentinel at ${sentinel}` };
      }
      const currentR = await exec(vars, buildDepsFingerprintCommand(vars.remoteRepo));
      const current = currentR.stdout.trim();
      if (!current) {
        return { requirement, ok: false, detail: 'no deps inputs found to fingerprint' };
      }
      return current === recorded
        ? {
            requirement,
            ok: true,
            detail: `deps fingerprint ${current.slice(0, 12)} matches sentinel`,
          }
        : { requirement, ok: false, detail: 'deps fingerprint differs from deps sentinel' };
    }
    case 'dev_server_up': {
      const hook = expandHook('dev_server_check', projectJson, vars, projectVars);
      if (!hook) {
        return { requirement, ok: false, detail: 'project has no dev_server_check hook' };
      }
      const r = await exec(
        vars,
        withProjectMachineEnv(
          `cd ${shellQuote(vars.remoteRepo)} && ${hook}`,
          vars,
          projectJson,
          projectVars,
          domain,
        ),
      );
      return r.exitCode === 0
        ? { requirement, ok: true, detail: 'dev_server_check passed' }
        : { requirement, ok: false, detail: `dev_server_check exited ${r.exitCode}` };
    }
    case 'artifact_available': {
      // Selection-time gate for artifact-based profiles (e.g. install a prebuilt
      // dev client instead of building natively). The artifact_check hook must be
      // a fast probe (seconds) that only resolves whether an artifact exists for
      // the run's target ref — never a download or device install. Exit 0 =
      // available; any non-zero exit walks the profile's fallback. A hook that
      // prints a one-line reason surfaces it to the operator via detail.
      //
      // {{prepare_ref}} (work ref) and {{prepare_default_ref}} (default branch)
      // are threaded so the probe checks the ref the run will run, not the slot's
      // pre-checkout HEAD — selection runs before the git phase, so the local
      // checkout is unreliable. Both are exposed so a project can order its own
      // resolution (e.g. work ref first, default ref fallback); {{slot_id}} is
      // already available for slot-scoped probe state.
      const hook = expandHook('artifact_check', projectJson, vars, projectVars, {
        prepare_ref: prepareRef ?? '',
        prepare_default_ref: prepareDefaultRef ?? '',
        prepare_base_sha: prepareBaseSha ?? '',
      });
      if (!hook) {
        return { requirement, ok: false, detail: 'project has no artifact_check hook' };
      }
      const r = await exec(
        vars,
        withProjectMachineEnv(
          `cd ${shellQuote(vars.remoteRepo)} && ${hook}`,
          vars,
          projectJson,
          projectVars,
          domain,
        ),
      );
      if (r.exitCode === 0) {
        return { requirement, ok: true, detail: 'artifact_check passed' };
      }
      const reason = probeFailureReason(r.stdout, r.stderr);
      return {
        requirement,
        ok: false,
        detail: reason
          ? `artifact_check exited ${r.exitCode}: ${reason}`
          : `artifact_check exited ${r.exitCode}`,
      };
    }
    case 'required_skills_present': {
      // Release clears the farm-owned paths a pack declares in
      // `fixtures.owned_paths` — the installed skills among them — and prepare's
      // deps phase restores them. A profile that skips deps (attach runs only
      // `health`) therefore reaches task init with a required skill missing, and
      // the run is refused before dispatch with "Refresh the slot skills, then
      // prepare again." This check lets such a profile fall back to one that
      // reinstalls them instead.
      //
      // It asks for the files `required_skills` names, not every `current`
      // owned path: a pack's owned_paths is the registry of what the farm may
      // remove, much of which a given repo never installs (va-mmcx-terminal-farm
      // declares 129 and a healthy prepared slot has 33), so requiring all of
      // them would send every attach to its fallback. These are exactly the
      // files task init refuses on. A file that exists but changed is task
      // init's own, separate refusal; selection has no frozen set to compare.
      // A pack with no rule at all is not a failure: nothing can be refused for
      // a skill it never requires.
      const config = projectJson.required_skills
        ? parseRequiredSkillsConfig(projectJson.required_skills)
        : undefined;
      // The flow, platform and domain this prepare is for are resolved before
      // selection runs, so the check asks for the same rule selection task init
      // will freeze — not the union of every rule, which could demand a skill
      // this run never needs. The path list itself comes from agent-runtime, so
      // the two cannot drift apart.
      const required = config
        ? requiredSkillPaths(
            config,
            selectRequiredSkills(config, {
              flow: flow ?? '',
              platform: vars.platform ?? '',
              ...(domain ? { domain } : {}),
            }),
          )
        : [];
      if (!required.length)
        return { requirement, ok: true, detail: 'no required skills for this selection' };
      const r = await exec(
        vars,
        `cd ${shellQuote(vars.remoteRepo)} && rc=0; for p in ${required
          .map((file) => shellQuote(file))
          .join(' ')}; do [ -e "$p" ] || { printf '%s ' "$p"; rc=1; }; done; exit $rc`,
      );
      if (r.exitCode === 0)
        return {
          requirement,
          ok: true,
          detail: `required skill files present (${required.length})`,
        };
      const missing = r.stdout.trim() || r.stderr.trim();
      return {
        requirement,
        ok: false,
        detail: missing
          ? `missing required skill file(s): ${missing}`
          : 'required skill files unreadable',
      };
    }
    case 'health_ok': {
      const healthHook = expandHook('health_check', projectJson, vars, projectVars);
      if (!healthHook) {
        return { requirement, ok: false, detail: 'project has no health_check hook' };
      }
      const parseCmd = getProjectField(projectJson, 'health.parse_health');
      const readyIndicator = getProjectField(projectJson, 'health.ready_indicator');
      // Same shell environment as the prepare's own health phase: project
      // command_env, then the machine's pool env.
      const value = await runHealthCheck(vars, healthHook, parseCmd, {
        logPrefix: 'prepare-profile',
        projectJson,
        projectVars,
        domain,
      });
      if (value && (!readyIndicator || value === readyIndicator)) {
        return { requirement, ok: true, detail: `health ${value}` };
      }
      return {
        requirement,
        ok: false,
        detail: `health value=${value || 'none'}${readyIndicator ? ` expected=${readyIndicator}` : ''}`,
      };
    }
  }
}

/**
 * Walk the requested profile's requires/fallback chain until a profile whose
 * preconditions hold. Validation guarantees requires⇒fallback and acyclic
 * chains, so this always terminates at a runnable profile.
 */
export async function selectPrepareProfile(
  ctx: RequirementCheckContext,
  requested?: string,
  onCheck?: (profile: string, result: RequirementCheckResult) => void,
  check: typeof checkPrepareRequirement = checkPrepareRequirement,
  options?: {
    strict?: boolean;
    /** Requirements the caller proves another way; a pinned run's preflight proves its build. */
    skip?: readonly PrepareRequirement[];
    /** Take the built-in blind review profile instead of one of the project's. */
    blindReview?: boolean;
  },
): Promise<PrepareProfileSelection> {
  if (options?.blindReview) return { profile: blindReviewPrepareProfile(), fallbacks: [] };
  let profile = resolvePrepareProfile(ctx.projectJson, requested);
  const fallbacks: PrepareProfileFallback[] = [];
  const checked = () =>
    profile.requires.filter((requirement) => !options?.skip?.includes(requirement));
  while (checked().length > 0) {
    const failures: RequirementCheckResult[] = [];
    for (const requirement of checked()) {
      const result = await check(requirement, ctx);
      onCheck?.(profile.name, result);
      if (!result.ok) failures.push(result);
    }
    if (failures.length === 0) break;
    if (options?.strict) {
      const reason = failures.map((f) => `${f.requirement}: ${f.detail}`).join('; ');
      throw new Error(
        `Prepare profile '${profile.name}' preconditions failed (${reason}). ` +
          'Fix slot health or choose a heavier prepare profile.',
      );
    }
    const fallbackName = profile.fallback;
    if (!fallbackName) {
      // Unreachable for validated configs (requires⇒fallback); guard against
      // a profile materialized outside loadProjectVars validation.
      throw new Error(
        `Prepare profile '${profile.name}' preconditions failed and no fallback is declared`,
      );
    }
    const reason = failures.map((f) => `${f.requirement}: ${f.detail}`).join('; ');
    fallbacks.push({ from: profile.name, to: fallbackName, reason });
    profile = resolvePrepareProfile(ctx.projectJson, fallbackName);
  }
  return { profile, fallbacks };
}
