import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { satisfies, valid, validRange } from 'semver';

import { isRecord, type Run } from '@farmslot/protocol';

import { shellQuote } from '../core/tmux.js';

import type { LaunchProbeResult } from './worker-preflight.js';

export interface LaunchPackDeclaration {
  fixturesDir: string;
  bound: boolean;
}

/** A current mutable pack cannot redefine the toolchain of a retained legacy task. */
export async function readLaunchPackPins(source: LaunchPackDeclaration): Promise<string | null> {
  if (!source.bound) return null;
  try {
    return await readFile(path.join(source.fixturesDir, '.tool-versions'), 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return '';
    throw error;
  }
}

type PackageManager = 'npm' | 'yarn' | 'pnpm';
export type LaunchTool = 'node' | 'packageManager' | 'packageManagerNode' | 'ruby';
export interface ToolVersion {
  version?: string;
  /** Node.js `process.release.lts` codename (or `null` when explicitly observed as non-LTS). */
  lts?: string | null;
  missing?: boolean;
  unavailable?: string;
  exitCode?: number;
  /** Cannot be read where the probe ran, so no requirement is held against it. */
  notProbed?: true;
}
export interface ToolRequirement {
  tool: 'node' | PackageManager | 'ruby';
  range: string;
  source: string;
}
export interface ToolchainObservation {
  packageManager: PackageManager | null;
  requirements: ToolRequirement[];
  tools: Record<LaunchTool, ToolVersion>;
}

const NODE_ONLY_PROGRAM = `process.stdout.write(JSON.stringify({packageManager:null,requirements:[],tools:{node:{version:process.version},packageManager:{},packageManagerNode:{},ruby:{}}}))`;

/**
 * Runs inside the same project and worker wrappers as the command being admitted. `beforeSetup`
 * probes a directory that holds only a commit's version files: there is no installed project for
 * the package manager to run Node in, and setup may still enable a manager Corepack provides or
 * download the version it pins, so Corepack may do the same here. `nodeOnly` is for a worker that
 * only reads the checkout: its tools need the Node selected there to start, and nothing else is run.
 */
export function toolchainProbeCommand(
  packPins: string,
  options: { beforeSetup?: boolean; nodeOnly?: boolean } = {},
): string {
  const program = options.nodeOnly
    ? NODE_ONLY_PROGRAM
    : String.raw`
const fs=require('node:fs'), cp=require('node:child_process');
const read=(file)=>{try{return fs.readFileSync(file,'utf8').trim()}catch(e){if(e.code==='ENOENT')return '';throw e}};
const requirements=[];
const rubyDeclared=/^\s*ruby\s+\S+/m.test(process.argv[1]);
const add=(tool,range,source)=>{if(range)requirements.push({tool,range,source})};
const pins=(text,source)=>{for(const row of text.split(/\n/)){const [tool,version]=row.trim().split(/\s+/);if(tool==='nodejs')add('node',version,source);if(tool==='ruby' && rubyDeclared)add('ruby',version,source);if(tool===packageManager)add(tool,version,source)}};
const raw=read('package.json'),pkg=raw?JSON.parse(raw):{};
const declared=typeof pkg.packageManager==='string'?pkg.packageManager:null;
const managers={'package-lock.json':'npm','yarn.lock':'yarn','pnpm-lock.yaml':'pnpm'};
const lock=Object.keys(managers).find(file=>fs.existsSync(file));
const packageManager=declared?declared.split('@')[0]:(managers[lock]||null);
add('node',read('.nvmrc'),'.nvmrc');
// asdf reads .node-version only when neither other file pins Node.
if(!read('.nvmrc') && !/^\s*nodejs\s/m.test(read('.tool-versions')))add('node',read('.node-version'),'.node-version');
add('node',pkg.engines?.node,'package.json engines.node');
if(packageManager){add(packageManager,declared?declared.slice(packageManager.length+1).split('+')[0]:'*',declared?'package.json packageManager':lock);add(packageManager,pkg.engines?.[packageManager],'package.json engines.'+packageManager)}
pins(read('.tool-versions'),'.tool-versions');
if(rubyDeclared)add('ruby',read('.ruby-version'),'.ruby-version');
pins(process.argv[1],'selected pack toolchain pins');
const beforeSetup=process.argv[2]==='before-setup';
const corepackEnv=beforeSetup?{COREPACK_ENABLE_DOWNLOAD_PROMPT:'0'}:{COREPACK_ENABLE_NETWORK:'0'};
const probe=(binary,args)=>{const r=cp.spawnSync(binary,args,{encoding:'utf8',env:{...process.env,...corepackEnv}});if(r.error?.code==='ENOENT')return {missing:true};if(r.error || r.status!==0)return {unavailable:r.error?.message || 'probe exited '+r.status,...(Number.isInteger(r.status)?{exitCode:r.status}:{})};return {version:r.stdout.trim()}};
const tools={node:{version:process.version,lts:process.release?.lts||null},packageManager:{},packageManagerNode:{},ruby:{}};
if(packageManager==='npm'){
 const result=probe('npm',['version','--json']);
 if(result.version){const versions=JSON.parse(result.version);tools.packageManager={version:versions.npm};tools.packageManagerNode={version:versions.node}}
 else {tools.packageManager=result;tools.packageManagerNode=result}
}else if(packageManager==='yarn'||packageManager==='pnpm'){
 tools.packageManager=probe(packageManager,['--version']);
 if(beforeSetup && !tools.packageManager.version){const provided=probe('corepack',[packageManager,'--version']);if(provided.version)tools.packageManager=provided}
 tools.packageManagerNode=beforeSetup?{notProbed:true}:probe(packageManager,packageManager==='yarn'?['node','-p','process.version']:['exec','node','-p','process.version']);
}
if(requirements.some(r=>r.tool==='ruby'))tools.ruby=probe('ruby',['-e','print RUBY_VERSION']);
process.stdout.write(JSON.stringify({packageManager,requirements,tools}));`;
  // The shell can prove a missing interpreter before JavaScript can read declarations. A version
  // manager's shim is on PATH even when the pinned version is not installed, so a failed probe
  // asks Node for its version: if that fails too, Node itself cannot start.
  // The pin it names is the one asdf obeys: .tool-versions, then .nvmrc, then .node-version.
  const run = `node -e ${shellQuote(program)} ${shellQuote(packPins)}${options.beforeSetup ? ' before-setup' : ''}`;
  return `if command -v node >/dev/null 2>&1; then observed=$(${run}); probe_status=$?; if [ "$probe_status" -eq 0 ]; then printf '%s' "$observed"; elif node_error=$(node --version 2>&1); then (exit "$probe_status"); else node_status=$?; node_pin=$(awk '$1 == "nodejs" { print $2; exit }' .tool-versions 2>/dev/null); pin_source=.tool-versions; for pin_file in .nvmrc .node-version; do if [ -z "$node_pin" ]; then node_pin=$(sed 's/^[[:space:]]*//; s/[[:space:]]*$//' "$pin_file" 2>/dev/null); pin_source=$pin_file; fi; done; clean() { printf '%s' "$1" | sed -n 1p | tr -cd '[:alnum:] .,:;/_@+*^~<>=()-' | cut -c1-200; }; altered=; [ "$(clean "$node_pin")" = "$node_pin" ] || altered=',"pinAltered":true'; printf '{"nodeFailed":{"exitCode":%s,"error":"%s","pin":"%s","source":"%s"%s}}' "$node_status" "$(clean "$node_error")" "$(clean "$node_pin")" "$pin_source" "$altered"; fi; else printf '%s' '{"nodeMissing":true}'; fi`;
}

function toolVersion(value: unknown): ToolVersion | undefined {
  if (!isRecord(value)) return undefined;
  if (value.missing === true) return { missing: true };
  if (value.notProbed === true) return { notProbed: true };
  if (typeof value.version === 'string')
    return {
      version: value.version,
      ...(typeof value.lts === 'string' || value.lts === null ? { lts: value.lts } : {}),
    };
  if (typeof value.unavailable === 'string')
    return {
      unavailable: value.unavailable,
      ...(Number.isInteger(value.exitCode) && typeof value.exitCode === 'number'
        ? { exitCode: value.exitCode }
        : {}),
    };
  if (Object.keys(value).length === 0) return {};
  return undefined;
}

export function parseToolchainObservation(raw: string): ToolchainObservation | undefined {
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value) || !Array.isArray(value.requirements) || !isRecord(value.tools))
    return undefined;
  const packageManager = value.packageManager;
  if (
    packageManager !== null &&
    packageManager !== 'npm' &&
    packageManager !== 'yarn' &&
    packageManager !== 'pnpm'
  )
    return undefined;
  const requirements: ToolRequirement[] = [];
  for (const entry of value.requirements) {
    if (
      !isRecord(entry) ||
      !['node', 'npm', 'yarn', 'pnpm', 'ruby'].includes(String(entry.tool)) ||
      typeof entry.range !== 'string' ||
      typeof entry.source !== 'string'
    )
      return undefined;
    if (
      entry.tool !== 'node' &&
      entry.tool !== 'npm' &&
      entry.tool !== 'yarn' &&
      entry.tool !== 'pnpm' &&
      entry.tool !== 'ruby'
    )
      return undefined;
    requirements.push({ tool: entry.tool, range: entry.range, source: entry.source });
  }
  const node = toolVersion(value.tools.node);
  const manager = toolVersion(value.tools.packageManager);
  const managerNode = toolVersion(value.tools.packageManagerNode);
  const ruby = toolVersion(value.tools.ruby);
  return node && manager && managerNode && ruby
    ? {
        packageManager,
        requirements,
        tools: { node, packageManager: manager, packageManagerNode: managerNode, ruby },
      }
    : undefined;
}

/** Official Node.js LTS entry semver ranges (excluding pre-LTS Current releases such as v22.0.0). */
const NVMRC_LTS_RANGES: Readonly<Record<string, string>> = {
  argon: '>=4.2.0 <5.0.0',
  boron: '>=6.9.0 <7.0.0',
  carbon: '>=8.9.0 <9.0.0',
  dubnium: '>=10.13.0 <11.0.0',
  erbium: '>=12.13.0 <13.0.0',
  fermium: '>=14.15.0 <15.0.0',
  gallium: '>=16.13.0 <17.0.0',
  hydrogen: '>=18.12.0 <19.0.0',
  iron: '>=20.9.0 <21.0.0',
  jod: '>=22.11.0 <23.0.0',
  krypton: '>=24.11.0 <25.0.0',
};

/**
 * Evaluate nvm-style aliases in `.nvmrc` (`lts/*`, `lts/<codename>`, `node`) that `semver`
 * cannot parse as a version range. Prefers observed `process.release.lts` metadata when present
 * and falls back to official LTS entry semver ranges so pre-LTS builds (e.g. v22.0.0) are rejected.
 */
function matchNvmrcAlias(actual: ToolVersion, requirement: ToolRequirement): boolean | undefined {
  if (requirement.tool !== 'node' || requirement.source !== '.nvmrc' || !actual.version)
    return undefined;
  const raw = requirement.range.replace(/#.*$/, '').trim().toLowerCase();
  if (raw === 'node') return true;
  if (raw === 'lts/*') {
    if (actual.lts !== undefined) return typeof actual.lts === 'string' && actual.lts.length > 0;
    return Object.values(NVMRC_LTS_RANGES).some((range) => satisfies(actual.version!, range));
  }
  if (raw.startsWith('lts/')) {
    const codename = raw.slice('lts/'.length);
    if (actual.lts !== undefined) {
      return typeof actual.lts === 'string' && actual.lts.toLowerCase() === codename;
    }
    const range = NVMRC_LTS_RANGES[codename];
    if (range !== undefined) return satisfies(actual.version, range);
  }
  return undefined;
}

/** Holds one requirement against one observed tool; undefined when it is met or was not probed. */
function checkTool(
  actual: ToolVersion,
  name: string,
  requirement: ToolRequirement,
  slotId: string,
): { mismatch: string } | { unverified: string } | undefined {
  if (actual.notProbed) return undefined;
  const refuse = (found: string) => ({
    mismatch: `${slotId} ${name} ${found}; expected ${requirement.range} from ${requirement.source}. Run the selected pack setup/check-paths in ${slotId} and retry this run.`,
  });
  if (actual.missing) return refuse('is missing');
  if (actual.exitCode !== undefined && actual.exitCode !== 0)
    return refuse(`exited ${actual.exitCode}`);
  if (!actual.version)
    return { unverified: `${name}: ${actual.unavailable ?? 'version unavailable'}` };
  if (!valid(actual.version))
    return { unverified: `${name}: unreadable version ${actual.version}` };
  const aliasMatch = matchNvmrcAlias(actual, requirement);
  if (aliasMatch !== undefined)
    return aliasMatch ? undefined : refuse(`resolved ${actual.version}`);
  const range = validRange(requirement.range);
  if (!range)
    return {
      unverified: `${requirement.source}: unsupported version declaration ${requirement.range}`,
    };
  return satisfies(actual.version, range) ? undefined : refuse(`resolved ${actual.version}`);
}

export function checkToolchainObservation(
  observation: ToolchainObservation,
  slotId: string,
  packDeclarationVerified = true,
  branchUpdateFlow?: Run['flowType'],
): LaunchProbeResult {
  // A branch-update worker must start before merging main changes its exact Node pin.
  const deferBranchNode =
    branchUpdateFlow === 'pr-complete' &&
    observation.requirements.some(
      (entry) => entry.tool === 'node' && entry.source === '.nvmrc' && valid(entry.range),
    ) &&
    observation.requirements.some(
      (entry) =>
        entry.tool === 'node' &&
        (entry.source === '.tool-versions' || entry.source === 'selected pack toolchain pins') &&
        valid(entry.range),
    );
  const deferredDetail = deferBranchNode
    ? ' Branch .nvmrc is deferred until pr-complete updates the branch.'
    : '';
  const unverified: string[] = [];
  for (const requirement of observation.requirements) {
    if (deferBranchNode && requirement.tool === 'node' && requirement.source === '.nvmrc') continue;
    const tools: LaunchTool[] =
      requirement.tool === 'node'
        ? observation.packageManager
          ? ['node', 'packageManagerNode']
          : ['node']
        : [requirement.tool === 'ruby' ? 'ruby' : 'packageManager'];
    for (const tool of tools) {
      const name =
        tool === 'packageManager'
          ? observation.packageManager
          : tool === 'packageManagerNode'
            ? `${observation.packageManager}Node`
            : tool;
      const result = checkTool(observation.tools[tool], String(name), requirement, slotId);
      if (!result) continue;
      if ('mismatch' in result) return { status: 'mismatch', detail: result.mismatch };
      unverified.push(result.unverified);
    }
  }
  if (!unverified.length && !packDeclarationVerified)
    return {
      status: 'unverified',
      detail:
        'Product toolchains match; this legacy task has no bound pack toolchain declaration. Retained inputs were preserved.' +
        deferredDetail,
      retry: false,
    };
  return unverified.length
    ? { status: 'unverified', detail: unverified.join('; ') }
    : {
        status: 'verified',
        detail: observation.requirements.length
          ? 'Declared launch Node, selected package-manager/child Node and Ruby versions match the launch shell.' +
            deferredDetail
          : 'No toolchain versions declared.',
      };
}

/** The pin of a Node that could not start; undefined for any other observation. */
export function failedNodePin(
  raw: string,
): { pin: string; source: string; altered?: true } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    // Output that is not JSON names no pin; inspectToolchain reports it as unreadable.
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (!isRecord(value) || !isRecord(value.nodeFailed)) return undefined;
  const { pin, source, pinAltered } = value.nodeFailed;
  return typeof pin === 'string' && pin && typeof source === 'string'
    ? { pin, source, ...(pinAltered === true ? { altered: true } : {}) }
    : undefined;
}

/** Judges one probe's output, including a Node that is absent or whose pinned version cannot start. */
export function inspectToolchain(
  raw: string,
  slotId: string,
  options: {
    packDeclarationVerified?: boolean;
    branchUpdateFlow?: Run['flowType'];
    /** False where a checkout may still change its Node pin: the failure is reported, not refused. */
    nodeMustStart?: boolean;
  } = {},
): LaunchProbeResult {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    // Output that is not JSON is no observation; it is reported as one, never as a match.
    return {
      status: 'unverified',
      detail: `Toolchain observation is unreadable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (isRecord(value) && value.nodeMissing === true)
    return {
      status: 'mismatch',
      detail: `${slotId} launch shell has no Node. Run the selected pack setup/check-paths and retry.`,
    };
  if (isRecord(value) && isRecord(value.nodeFailed)) {
    const { exitCode, error, pin, source } = value.nodeFailed;
    return {
      status: options.nodeMustStart === false ? 'unverified' : 'mismatch',
      detail: `${slotId} cannot start Node${pin ? ` ${pin} pinned by ${source}` : ''} (exit ${exitCode}: ${error}). Install it where the worker shell finds it (with asdf: \`asdf install nodejs ${String(pin || '<version>').replace(/^v/, '')}\`), then start the run again.`,
    };
  }
  const observation = parseToolchainObservation(raw);
  return observation
    ? checkToolchainObservation(
        observation,
        slotId,
        options.packDeclarationVerified,
        options.branchUpdateFlow,
      )
    : { status: 'unverified', detail: 'Toolchain observation is invalid.' };
}
