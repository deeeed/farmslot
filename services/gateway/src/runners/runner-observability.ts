import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { legacyRemoteFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { currentProjectSources, reportedFarmPaths } from '@farmslot/slot-config';

import {
  RUNNER_OBSERVABILITY_COPY_FILES,
  RUNNER_OBSERVABILITY_COPY_PATHS,
  RUNNER_OBSERVABILITY_SOURCE_FILES,
  RUNNER_OBSERVABILITY_SUPPORT_PATHS,
  supportHash,
  supportVerificationProgram,
  verifySupportBundle,
} from '../../../../scripts/lib/runner-observability-bundle.mjs';
import { runnerRuntimeDir } from '../../../../scripts/lib/runner-runtime.cjs';
import type { loadSlotVars } from '../core/config.js';
import { farmNodeCommand } from '../core/farm-node.js';
import { shellExpressionForRemotePath } from '../core/remote-paths.js';
import { shellQuote } from '../core/tmux.js';
import { currentFarmPaths, farmPathsForSlot, farmslotDirForSlot } from '../fleet/farm-paths.js';

import {
  isGatewayCheckout,
  type PinnedSupportFile,
  pinSupportFiles,
  slotIsGatewayLocal,
} from './pinned-runner-observability.js';

const gatewaySource = fileURLToPath(new URL('../../../../', import.meta.url));

export const INSTALLER_RELATIVE_PATH = 'scripts/install-runner-observability.mjs';
export { RUNNER_OBSERVABILITY_COPY_PATHS, RUNNER_OBSERVABILITY_SUPPORT_PATHS };
// Fixed deployment bytes: one asynchronous read at module startup, no per-launch gateway scan.
const gatewayBundle = await verifySupportBundle(
  gatewaySource,
  undefined,
  RUNNER_OBSERVABILITY_SOURCE_FILES,
);
export const RUNNER_OBSERVABILITY_BUNDLE_HASH = gatewayBundle.hash;
/** The runner support files as this gateway read them at start. */
export const PINNED_RUNNER_OBSERVABILITY_FILES: readonly PinnedSupportFile[] = gatewayBundle.files;
type SlotLocation = { host?: string; machine: string };
/**
 * Where local runners install from: the start-time bytes, outside the live checkout. Checked on
 * every use, so a copy that lost or changed a file (a partial cache cleanup) is repaired here.
 */
export function pinnedRunnerObservabilityRoot(): string {
  return pinSupportFiles(gatewayBundle.hash, gatewayBundle.files);
}
/** A local slot reading the gateway's own checkout reads the pinned copy instead. */
export function runnerObservabilitySource(vars: SlotLocation, dir: string): string;
export function runnerObservabilitySource(vars: SlotLocation, dir?: string): string | undefined;
export function runnerObservabilitySource(vars: SlotLocation, dir?: string): string | undefined {
  return dir && slotIsGatewayLocal(vars) && isGatewayCheckout(dir, gatewaySource)
    ? pinnedRunnerObservabilityRoot()
    : dir;
}
/** Freeze the gateway-owned extension beside a slotless task, never in PR source. */
export function runnerObservabilitySnapshotFiles(prefix: string) {
  return [
    ...gatewayBundle.files
      .filter((file) => RUNNER_OBSERVABILITY_COPY_PATHS.includes(file.relativePath))
      .map((file) => {
        const entry = RUNNER_OBSERVABILITY_COPY_FILES.find(
          (item) => item.relativePath === file.relativePath,
        );
        return {
          ...file,
          relativePath: path.posix.join(
            prefix,
            entry?.sourcePath ?? path.posix.join('bin', path.posix.basename(file.relativePath)),
          ),
        };
      }),
    {
      relativePath: path.posix.join(prefix, 'install.json'),
      contentBase64: Buffer.from(JSON.stringify({ bundleHash: gatewayBundle.hash })).toString(
        'base64',
      ),
      mode: 0o600,
    },
  ];
}

const piCopyHash = supportHash(
  gatewayBundle.files.filter((file) => RUNNER_OBSERVABILITY_COPY_PATHS.includes(file.relativePath)),
);

export function piObservabilityVerificationCommand(obsDir: string): string {
  const packet = JSON.stringify({
    obsDir,
    hash: RUNNER_OBSERVABILITY_BUNDLE_HASH,
    copiedHash: piCopyHash,
    files: RUNNER_OBSERVABILITY_COPY_FILES,
  });
  const program =
    supportVerificationProgram() +
    `
(async()=>{
 const expected=JSON.parse(process.argv[1]),fs=require('node:fs/promises'),path=require('node:path');
 const obsDir=expandTilde(expected.obsDir);
 await verifySupportBundle(obsDir,expected.copiedHash,expected.files);
 const manifest=JSON.parse(await fs.readFile(path.join(obsDir,'install.json'),'utf8'));
 if(manifest.bundleHash!==expected.hash)throw new Error('installed bundle identity differs from the gateway');
})().catch(error=>{console.error('RUNNER_OBSERVABILITY_BUNDLE_MISMATCH: '+error.message);process.exitCode=78;});`;
  return farmNodeCommand(`-e ${shellQuote(program)} ${shellQuote(packet)}`);
}

function verifiedInstallerCommand(
  sourceExpression: string,
  args: string,
  vars?: Parameters<typeof farmNodeCommand>[1],
): string {
  const packet = JSON.stringify({
    hash: RUNNER_OBSERVABILITY_BUNDLE_HASH,
    files: RUNNER_OBSERVABILITY_SOURCE_FILES,
    installer: INSTALLER_RELATIVE_PATH,
  });
  const program =
    supportVerificationProgram() +
    `
(async()=>{
 const expected=JSON.parse(process.argv[1]),root=expandTilde(process.argv[2]),path=require('node:path'),url=require('node:url');
 const bundle=await verifySupportBundle(root,expected.hash,expected.files);
 const installer=await import(url.pathToFileURL(path.join(root,expected.installer)).href);
 await installer.installRunnerObservability(process.argv.slice(3),bundle);
})().catch(error=>{console.error('[farmslot-observability] install failed: '+error.message);process.exitCode=error.code==='RUNNER_OBSERVABILITY_BUNDLE_MISMATCH'?78:1;});`;
  return farmNodeCommand(
    `-e ${shellQuote(program)} ${shellQuote(packet)} ${sourceExpression} ${args}`,
    vars,
  );
}

/** Local trusted refinement installs from the pinned copy, like local farm workers. */
export function gatewayRunnerObservabilityInstallCommand(runner: string, repo: string): string {
  return verifiedInstallerCommand(
    shellQuote(pinnedRunnerObservabilityRoot()),
    `--runner ${shellQuote(runner)} --repo ${shellExpressionForRemotePath(repo)} --runtime-dir '.agent'`,
  );
}

export const NODE_SUPPORT_HASH_FILENAME = 'node-support-hash';

/** The slot's node-support bundle selection, outside the checkout (ADR-035). */
export function nodeSupportHashPath(repo: string, runtimeDir: string): string {
  return path.posix.join(
    runnerRuntimeDir(repo, runtimeDir),
    '.observability',
    NODE_SUPPORT_HASH_FILENAME,
  );
}

/**
 * Shell printing the slot's selected bundle directory; non-zero without a valid
 * selection. Case patterns carry a leading `(` so bash 3.2 parses them inside `$(...)`.
 */
export function nodeSupportSelectionCommand(
  repo: string,
  runtimeDir: string,
  supportRoot = legacyRemoteFarmPaths().code.support,
): string {
  const pointer = shellExpressionForRemotePath(nodeSupportHashPath(repo, runtimeDir));
  const root = shellExpressionForRemotePath(supportRoot);
  return `hash="$(cat ${pointer} 2>/dev/null)"; case "$hash" in (''|*[!0-9a-f]*) false ;; (*) [ \${#hash} -eq 64 ] && printf '%s\\n' ${root}/"$hash" ;; esac`;
}

export function claudeObservabilitySettingsPath(repo: string, runtimeDir: string): string {
  return path.posix.join(
    runnerRuntimeDir(repo, runtimeDir),
    '.observability',
    'claude-settings.json',
  );
}

export function buildClaudeObservabilityFallbackCommand(settingsPath: string): string {
  const settingsDir = path.posix.dirname(settingsPath);
  const settingsFile = shellExpressionForRemotePath(settingsPath);
  const configure = `${farmNodeCommand(
    `-e ${shellQuote(
      `const fs = require('node:fs'); const file = process.argv[1]; const settings = JSON.parse(fs.readFileSync(file, 'utf8')); if (!settings || typeof settings !== 'object' || Array.isArray(settings)) process.exit(1); if (settings.promptSuggestionEnabled !== false) { settings.promptSuggestionEnabled = false; fs.writeFileSync(file, JSON.stringify(settings) + '\\n'); }`,
    )} ${settingsFile}`,
  )} >/dev/null 2>&1`;
  return `${configure} || { mkdir -p ${shellExpressionForRemotePath(settingsDir)} && printf '{"promptSuggestionEnabled":false}\\n' > ${settingsFile}; }`;
}

export function buildRunnerObservabilityInstallCommand(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runner: string,
  repo: string,
  runtimeDir = '.agent',
  options: {
    /** Prefer accountLabel so the execution host expands credential paths. */
    accountLabel?: string | null;
    /** Explicit path override (tests / rare); expands on the execution host if relative. */
    authSource?: string | null;
    /** Already verified bundle, independent of the account-state destination. */
    supportDir?: string;
  } = {},
): string {
  const farmslotDir = farmslotDirForSlot(vars);
  const parts = [
    `--runner ${shellQuote(runner)}`,
    `--repo ${shellExpressionForRemotePath(repo)}`,
    `--runtime-dir ${shellQuote(runtimeDir)}`,
    `--slot-id ${shellQuote(vars.slotId)}`,
  ];
  // Codex: pass label for node-local resolution; optional auth-source override for tests.
  if (options.accountLabel?.trim()) {
    parts.push(`--account-label ${shellQuote(options.accountLabel.trim())}`);
  }
  if (options.authSource?.trim()) {
    parts.push(`--auth-source ${shellQuote(options.authSource.trim())}`);
  }
  if (options.supportDir) {
    return verifiedInstallerCommand(
      shellExpressionForRemotePath(runnerObservabilitySource(vars, options.supportDir)),
      parts.join(' '),
      vars,
    );
  }
  if (
    currentProjectSources() ||
    (farmslotDir === currentFarmPaths('gateway').code.checkout &&
      reportedFarmPaths(vars.machine)?.layout !== 2)
  ) {
    return verifiedInstallerCommand(
      shellExpressionForRemotePath(runnerObservabilitySource(vars, farmslotDir)),
      parts.join(' '),
      vars,
    );
  }

  const selected = nodeSupportSelectionCommand(
    repo,
    runtimeDir,
    farmPathsForSlot(vars).code.support,
  );
  if (runner === 'pi') {
    return [
      `support_dir="$(${selected})" || { echo 'RUNNER_OBSERVABILITY_BUNDLE_MISSING: no selected runner support bundle' >&2; exit 78; }`,
      verifiedInstallerCommand('"$support_dir"', parts.join(' '), vars),
    ].join('; ');
  }
  const supportReady = RUNNER_OBSERVABILITY_SUPPORT_PATHS.map(
    (relativePath) => `[ -f "$support_dir/${relativePath}" ]`,
  ).join(' && ');
  return [
    `support_dir="$(${selected})" || support_dir=''`,
    `if [ -z "$support_dir" ] || ! { ${supportReady}; }; then support_dir=${shellExpressionForRemotePath(runnerObservabilitySource(vars, farmslotDir))}; fi`,
    verifiedInstallerCommand('"$support_dir"', parts.join(' '), vars),
  ].join('; ');
}

export function withRunnerObservabilityInstall(
  launchCommand: string,
  installCommand: string,
  fallbackCommand = ':',
): string {
  return `(${installCommand} || { obs_install_status=$?; [ "$obs_install_status" -ne 78 ] || exit "$obs_install_status"; echo '[farmslot-observability] install failed; continuing without hooks' >&2; }) && (${fallbackCommand}) && ${launchCommand}`;
}

/**
 * A Claude launch behind its settings install. A blind review trial does not start without it: the
 * fallback settings would let the operator's instructions back in.
 */
export function withClaudeSettingsInstall(
  launchCommand: string,
  installCommand: string,
  settingsPath: string,
  trial?: { noSkills?: true },
): string {
  if (trial?.noSkills) return withRequiredRunnerInstall(launchCommand, installCommand);
  return withRunnerObservabilityInstall(
    launchCommand,
    installCommand,
    buildClaudeObservabilityFallbackCommand(settingsPath),
  );
}

/** Auth discovery uses the provider catalog from the selected node support bundle. */
export function buildPiAuthCheckCommand(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  binary: string,
  model: string,
): string {
  return buildPiProviderCommand(
    vars,
    piProviderHelper(piProviderSource(vars)),
    `${shellExpressionForRemotePath(binary)} ${shellQuote(model)}`,
  );
}

/** Catalog and auth use the same node-support helper as the worker extension. */
export function buildPiModelCatalogCommand(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  binary: string,
): string {
  const source = piProviderSource(vars);
  const helper = piProviderHelper(source);
  const extension = piProviderHelper(source, 'pi-farmslot-observability.ts');
  const listing = buildPiProviderCommand(
    vars,
    helper,
    `--list-models ${shellExpressionForRemotePath(binary)} -e ${extension}`,
  );
  // The helper and extension travel through the same immutable bundle resolver.
  // Older nodes without runner support can still report their native table.
  const native = `cd ${shellExpressionForRemotePath(vars.remoteRepo)} && ${shellExpressionForRemotePath(binary)} --list-models`;
  return `if [ -f ${helper} ]; then if [ ! -f ${extension} ]; then echo 'PI_MODEL_CATALOG_EXTENSION_MISSING: node support has no pi provider extension' >&2; exit 78; fi; ${listing}; else ${native}; fi`;
}

function buildPiProviderCommand(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  helper: string,
  args: string,
): string {
  return `cd ${shellExpressionForRemotePath(vars.remoteRepo)} && node ${helper} ${args}`;
}

/** A local slot's checks run the pinned helper, like its installer and launch preflight. */
function piProviderSource(vars: Awaited<ReturnType<typeof loadSlotVars>>): string {
  return runnerObservabilitySource(vars, farmslotDirForSlot(vars));
}

function piProviderHelper(source: string, filename = 'pi-farmslot-providers.mjs'): string {
  const helper = path.posix.join(source, 'scripts/runners', filename);
  // Preserve the literal remote-root prefix consumed by execOnSlot's immutable
  // support-bundle resolver. Expanding it to HOME here would bypass that owner.
  return helper.startsWith(`${legacyRemoteFarmPaths().code.node}/`)
    ? helper
    : shellExpressionForRemotePath(helper);
}

/**
 * Like withRunnerObservabilityInstall, but the install step is load-bearing:
 * when it fails the runner must not start (the installer's error is the last
 * pane output, so launch detection reports it instead of a ready timeout).
 */
export function withRequiredRunnerInstall(launchCommand: string, installCommand: string): string {
  // The launch is grouped so a `;` inside a pool dispatch_cmd cannot detach
  // the runner from the install result.
  return `(${installCommand}) && { ${launchCommand}; }`;
}
