#!/usr/bin/env node
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MANIFEST_FILENAME = '.farmslot-skills-manifest.json';

export const LAYOUT_DIRS = {
  agents: '.agents/skills',
  claude: '.claude/skills',
  codex: '.codex/skills',
  cursor: '.cursor/skills',
};

const TRANSIENT_CACHE_MARKERS = [
  '/_npx/',
  '/npm-cache/',
  '/.npm/_npx/',
  '/pnpm/dlx/',
  '/dlx-',
  '/yarn/berry/cache/',
];

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skillsRoot = path.join(packageRoot, 'skills');
let tempCounter = 0;

function nextTempSuffix() {
  tempCounter += 1;
  return `${process.pid}-${Date.now()}-${tempCounter}`;
}

function readPackageMeta(root = packageRoot) {
  return JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
}

export function listBundledSkills(root = skillsRoot) {
  return readdirSync(root)
    .filter((entry) => existsSync(path.join(root, entry, 'SKILL.md')))
    .sort();
}

function splitCsv(value) {
  return String(value)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function uniqueStrings(values) {
  return [...new Set(values)];
}

function requireOptionValue(argv, index, flag) {
  const next = argv[index + 1];
  if (!next || next.startsWith('-')) {
    throw new Error(`Missing value for ${flag}`);
  }
  return next;
}

export function parseArgs(argv) {
  const parsed = {
    command: argv[0] || 'help',
    target: '.',
    layouts: [],
    include: [],
    mode: undefined,
    link: false,
    copy: false,
    force: false,
    json: false,
  };
  let modeSource = null;

  const setMode = (mode, source) => {
    if (mode !== 'copy' && mode !== 'link') {
      throw new Error(`Invalid value for --mode: ${mode}. Expected: copy or link`);
    }
    if (parsed.mode && parsed.mode !== mode) {
      throw new Error(`Cannot combine ${modeSource} and ${source}`);
    }
    parsed.mode = mode;
    modeSource = source;
    parsed.link = mode === 'link';
    parsed.copy = mode === 'copy';
  };

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--target') {
      parsed.target = requireOptionValue(argv, index, '--target');
      index += 1;
    } else if (arg.startsWith('--target=')) {
      parsed.target = arg.slice('--target='.length) || '.';
    } else if (arg === '--layout' || arg === '--layouts') {
      parsed.layouts.push(...splitCsv(requireOptionValue(argv, index, arg)));
      index += 1;
    } else if (arg.startsWith('--layout=')) {
      parsed.layouts.push(...splitCsv(arg.slice('--layout='.length)));
    } else if (arg.startsWith('--layouts=')) {
      parsed.layouts.push(...splitCsv(arg.slice('--layouts='.length)));
    } else if (arg === '--include') {
      parsed.include.push(...splitCsv(requireOptionValue(argv, index, '--include')));
      index += 1;
    } else if (arg.startsWith('--include=')) {
      parsed.include.push(...splitCsv(arg.slice('--include='.length)));
    } else if (arg === '--mode') {
      const value = requireOptionValue(argv, index, '--mode');
      setMode(value, `--mode ${value}`);
      index += 1;
    } else if (arg.startsWith('--mode=')) {
      const value = arg.slice('--mode='.length);
      if (!value) {
        throw new Error('Missing value for --mode');
      }
      setMode(value, arg);
    } else if (arg === '--link') {
      setMode('link', '--link');
    } else if (arg === '--copy') {
      setMode('copy', '--copy');
    } else if (arg === '--force') {
      parsed.force = true;
    } else if (arg === '--json') {
      parsed.json = true;
    } else if (arg === '--help' || arg === '-h') {
      parsed.command = 'help';
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  parsed.layouts = uniqueStrings(parsed.layouts);
  parsed.include = uniqueStrings(parsed.include);

  return parsed;
}

export function usage() {
  return [
    'Usage: farmslot-skills <command> [options]',
    '',
    'Commands:',
    '  list                         List bundled skills',
    '  install                      Install skills into target layout(s) (copy by default; --link or --mode link for symlinks)',
    '  init                         Alias for install',
    '  sync                         Link skills via relative symlinks, honoring package.json farmslot.skills config, and prune dangling @farmslot/skills symlinks',
    '  check                        Verify installed/linked skills match the current @farmslot/skills package (CI drift check)',
    '  doctor                       Print package info and target destination(s)',
    '',
    'Options:',
    '  --target <dir>               Target root directory (default: .)',
    '  --layout <name[,name...]>    Target layout: agents, claude, codex, cursor',
    '  --layouts <a,b>              Comma-separated target layouts (e.g. agents,claude)',
    '  --include <a,b>              Comma-separated skill names (default: all bundled skills)',
    '  --mode <copy|link>           Installation mode: copy or link (alias for --copy / --link)',
    '  --link                       Install as relative symlinks to @farmslot/skills (default for sync)',
    '  --copy                       Install as file copies (default for install/init)',
    '  --force                      Replace existing non-symlink directories or foreign symlinks',
    '  --json                       Emit machine-readable JSON output (check, doctor, list)',
  ].join('\n');
}

export function validateLayouts(layouts) {
  for (const layout of layouts) {
    if (!Object.prototype.hasOwnProperty.call(LAYOUT_DIRS, layout)) {
      throw new Error(
        `Unknown layout: ${layout}. Expected one of: ${Object.keys(LAYOUT_DIRS).join(', ')}`,
      );
    }
  }
  return layouts;
}

export function readTargetPackageConfig(targetRoot) {
  const pkgPath = path.join(targetRoot, 'package.json');
  if (!existsSync(pkgPath)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch (error) {
    throw new Error(
      `Invalid JSON in ${pkgPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const config = parsed?.farmslot?.skills;
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null;

  const rawLayouts = config.layouts ?? config.layout;
  let layouts = [];
  if (Array.isArray(rawLayouts)) {
    layouts = uniqueStrings(rawLayouts.map((item) => String(item).trim()).filter(Boolean));
  } else if (typeof rawLayouts === 'string') {
    layouts = uniqueStrings(splitCsv(rawLayouts));
  }

  let include = [];
  if (Array.isArray(config.include)) {
    include = uniqueStrings(config.include.map((item) => String(item).trim()).filter(Boolean));
  } else if (typeof config.include === 'string') {
    include = uniqueStrings(splitCsv(config.include));
  }

  const mode = config.mode === 'copy' || config.mode === 'link' ? config.mode : undefined;
  return { layouts, include, mode };
}

function detectSyncLayouts(targetRoot) {
  const hasAgents = existsSync(path.join(targetRoot, '.agents'));
  const hasClaude = existsSync(path.join(targetRoot, '.claude'));
  if (hasAgents && hasClaude) return ['agents', 'claude'];
  if (hasClaude && !hasAgents) return ['claude'];
  return ['agents'];
}

function detectCheckLayouts(targetRoot) {
  const manifested = Object.entries(LAYOUT_DIRS)
    .filter(([, relDir]) => {
      const manifestPath = path.join(targetRoot, relDir, MANIFEST_FILENAME);
      const stat = lstatOrNull(manifestPath);
      return Boolean(stat && stat.isFile());
    })
    .map(([layout]) => layout);
  return manifested.length > 0 ? manifested : detectSyncLayouts(targetRoot);
}

export function resolveLayouts(command, args, targetRoot, config) {
  if (args.layouts.length > 0) {
    return validateLayouts(args.layouts);
  }
  if (config && config.layouts.length > 0 && (command === 'sync' || command === 'check')) {
    return validateLayouts(config.layouts);
  }
  if (command === 'sync') {
    return detectSyncLayouts(targetRoot);
  }
  if (command === 'check') {
    return detectCheckLayouts(targetRoot);
  }
  return ['agents'];
}

export function selectedSkills(include, knownSkills = listBundledSkills()) {
  const selected = include.length > 0 ? include : knownSkills;
  const unknown = selected.filter((skill) => !knownSkills.includes(skill));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown skill(s): ${unknown.join(', ')}. Known skills: ${knownSkills.join(', ')}`,
    );
  }
  return selected;
}

function lstatOrNull(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return null;
    throw error;
  }
}

function lstatExists(targetPath) {
  return lstatOrNull(targetPath) !== null;
}

function readManifest(destRoot) {
  const manifestPath = path.join(destRoot, MANIFEST_FILENAME);
  const stat = lstatOrNull(manifestPath);
  if (!stat || !stat.isFile()) return null;
  let raw;
  try {
    raw = readFileSync(manifestPath, 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const data = JSON.parse(raw);
    if (data && typeof data === 'object' && data.package === '@farmslot/skills') {
      return data;
    }
  } catch {
    // Ignore malformed JSON; direct file/symlink inspection remains authoritative.
  }
  return null;
}

function assertWritableManifestPath(destRoot, force) {
  const manifestPath = path.join(destRoot, MANIFEST_FILENAME);
  const existingStat = lstatOrNull(manifestPath);
  if (existingStat && existingStat.isSymbolicLink() && !force) {
    throw new Error(
      `Refusing to overwrite symlink manifest without --force: ${manifestPath} -> ${readlinkSync(manifestPath)}`,
    );
  }
}

function writeManifest(
  destRoot,
  { mode, layout, include, skills, targets = {}, mergeSubset = true, force = false },
) {
  assertWritableManifestPath(destRoot, force);
  const manifestPath = path.join(destRoot, MANIFEST_FILENAME);

  const existing = readManifest(destRoot);
  let nextInclude = include;
  let nextSkills = [...skills];
  let nextTargets = mode === 'link' ? { ...targets } : {};

  if (mergeSubset && Array.isArray(include) && existing) {
    if (existing.include === 'all') {
      nextInclude = 'all';
      nextSkills = uniqueStrings([...(existing.skills ?? []), ...skills]).sort();
    } else if (Array.isArray(existing.include)) {
      const merged = uniqueStrings([...existing.include, ...skills]).sort();
      nextInclude = merged;
      nextSkills = merged;
    }
    if (mode === 'link') {
      const priorTargets =
        existing.targets && typeof existing.targets === 'object' ? existing.targets : {};
      nextTargets = { ...priorTargets, ...targets };
    }
  }

  const payload = {
    schemaVersion: 1,
    package: '@farmslot/skills',
    mode,
    layout,
    include: nextInclude,
    skills: nextSkills,
    ...(mode === 'link' ? { targets: nextTargets } : {}),
  };

  // Publish via sibling temp file + atomic rename so an existing symlink is never followed.
  const tempPath = path.join(destRoot, `.${MANIFEST_FILENAME}.tmp-${nextTempSuffix()}`);
  try {
    writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(tempPath, manifestPath);
  } catch (error) {
    try {
      if (lstatExists(tempPath)) unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup.
    }
    throw error;
  }
}

export function isFarmslotManagedSymlink(dest, rawTarget, realSource, manifest) {
  if (realSource && existsSync(dest)) {
    try {
      if (realpathSync(dest) === realSource) return true;
    } catch {
      // Fall through to path/manifest checks.
    }
  }
  const normalized = String(rawTarget).replace(/\\/g, '/');
  if (normalized.includes('@farmslot/skills/skills/')) {
    return true;
  }
  const skillName = path.basename(dest);
  const recordedTarget =
    manifest && manifest.targets && typeof manifest.targets === 'object'
      ? manifest.targets[skillName]
      : undefined;
  if (typeof recordedTarget === 'string' && recordedTarget === rawTarget) {
    return true;
  }
  return false;
}

export function isTransientPackageCachePath(filePath) {
  const normalized = String(filePath).replace(/\\/g, '/').toLowerCase();
  return TRANSIENT_CACHE_MARKERS.some((marker) => normalized.includes(marker));
}

function findInstalledNodeModulesSkill(realTargetRoot, skill, realSource) {
  let cursor = realTargetRoot;
  while (true) {
    const candidate = path.join(cursor, 'node_modules', '@farmslot', 'skills', 'skills', skill);
    if (existsSync(candidate)) {
      try {
        if (realpathSync(candidate) === realSource) {
          return candidate;
        }
      } catch {
        // Keep walking up.
      }
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

export function resolveLinkTarget(
  targetRoot,
  destRoot,
  skill,
  customSkillsRoot = skillsRoot,
  { targetArg = '.', layout = 'agents' } = {},
) {
  const source = path.join(customSkillsRoot, skill);
  const realTargetRoot = realpathSync(targetRoot);
  const realDestRoot = realpathSync(destRoot);
  const realSource = realpathSync(source);

  const installedSkill = findInstalledNodeModulesSkill(realTargetRoot, skill, realSource);
  if (installedSkill) {
    return path.relative(realDestRoot, installedSkill);
  }

  if (isTransientPackageCachePath(realSource)) {
    throw new Error(
      `Refusing to symlink into transient package cache (${realSource}). Install @farmslot/skills as a devDependency first (e.g. yarn add -D @farmslot/skills) or use copy mode: npx --package=@farmslot/skills farmslot-skills install --target ${targetArg} --layout ${layout}`,
    );
  }

  return path.relative(realDestRoot, realSource);
}

export function createSkillSymlink(
  linkTarget,
  dest,
  { targetArg = '.', layout = 'agents', symlinkFn = symlinkSync } = {},
) {
  try {
    symlinkFn(linkTarget, dest, 'dir');
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'ENOTSUP')
    ) {
      throw new Error(
        `Cannot create symlink at ${dest} (${error.code}). Enable symlinks/Developer Mode or install file copies instead: farmslot-skills install --target ${targetArg} --layout ${layout}`,
      );
    }
    throw error;
  }
}

function replaceWithStagedSymlink(
  linkTarget,
  dest,
  destRoot,
  skill,
  { targetArg, layout, symlinkFn, existingIsSymlink = false },
) {
  const stagedPath = path.join(destRoot, `.${skill}.farmslot-link-tmp-${nextTempSuffix()}`);
  createSkillSymlink(linkTarget, stagedPath, { targetArg, layout, symlinkFn });

  // Replacing an existing symlink via renameSync is a single atomic POSIX operation.
  if (existingIsSymlink) {
    try {
      renameSync(stagedPath, dest);
      return;
    } catch (error) {
      if (lstatExists(stagedPath)) {
        try {
          unlinkSync(stagedPath);
        } catch {
          // Best-effort cleanup.
        }
      }
      throw error;
    }
  }

  const backupPath = path.join(destRoot, `.${skill}.farmslot-bak-${nextTempSuffix()}`);
  let movedExisting = false;
  try {
    renameSync(dest, backupPath);
    movedExisting = true;
    renameSync(stagedPath, dest);
  } catch (error) {
    if (movedExisting && !lstatExists(dest) && lstatExists(backupPath)) {
      try {
        renameSync(backupPath, dest);
      } catch {
        // Best-effort restore.
      }
    }
    if (lstatExists(stagedPath)) {
      try {
        unlinkSync(stagedPath);
      } catch {
        // Best-effort cleanup.
      }
    }
    throw error;
  }

  if (movedExisting && lstatExists(backupPath)) {
    rmSync(backupPath, { recursive: true, force: true });
  }
}

function pruneDanglingFarmslotSymlinks(destRoot, manifest, log) {
  if (!existsSync(destRoot)) return [];
  const pruned = [];
  for (const entry of readdirSync(destRoot, { withFileTypes: true })) {
    if (entry.name === MANIFEST_FILENAME) continue;
    const entryPath = path.join(destRoot, entry.name);
    const stat = lstatOrNull(entryPath);
    if (!stat || !stat.isSymbolicLink()) continue;
    if (existsSync(entryPath)) continue;

    const rawTarget = readlinkSync(entryPath);
    if (!isFarmslotManagedSymlink(entryPath, rawTarget, null, manifest)) continue;
    unlinkSync(entryPath);
    pruned.push({ skill: entry.name, path: entryPath, target: rawTarget });
    log(`pruned dangling symlink: ${entryPath} -> ${rawTarget}`);
  }
  return pruned;
}

function collectFilesRecursive(rootDir, prefix = '') {
  const files = new Map();
  const entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    const fullPath = path.join(rootDir, entry.name);
    const stat = lstatSync(fullPath);
    if (stat.isDirectory()) {
      for (const [childPath, childData] of collectFilesRecursive(fullPath, relPath)) {
        files.set(childPath, childData);
      }
    } else if (stat.isSymbolicLink()) {
      files.set(relPath, { kind: 'symlink', target: readlinkSync(fullPath) });
    } else if (stat.isFile()) {
      files.set(relPath, { kind: 'file', content: readFileSync(fullPath) });
    }
  }
  return files;
}

function diffSkillDirectories(sourceDir, destDir) {
  const sourceFiles = collectFilesRecursive(sourceDir);
  const destFiles = collectFilesRecursive(destDir);
  const missing = [];
  const modified = [];
  const extra = [];

  for (const [relPath, srcEntry] of sourceFiles) {
    const dstEntry = destFiles.get(relPath);
    if (!dstEntry) {
      missing.push(relPath);
    } else if (srcEntry.kind !== dstEntry.kind) {
      modified.push(relPath);
    } else if (srcEntry.kind === 'file' && !srcEntry.content.equals(dstEntry.content)) {
      modified.push(relPath);
    } else if (srcEntry.kind === 'symlink' && srcEntry.target !== dstEntry.target) {
      modified.push(relPath);
    }
  }

  for (const relPath of destFiles.keys()) {
    if (!sourceFiles.has(relPath)) {
      extra.push(relPath);
    }
  }

  return { missing, modified, extra };
}

export function installOrSync(
  args,
  {
    command = args.command,
    customSkillsRoot = skillsRoot,
    symlinkFn = symlinkSync,
    log = (line) => console.log(line),
  } = {},
) {
  const knownSkills = listBundledSkills(customSkillsRoot);
  const targetRoot = path.resolve(args.target);
  const config = readTargetPackageConfig(targetRoot);
  const layouts = resolveLayouts(command, args, targetRoot, config);

  const rawInclude =
    args.include.length > 0
      ? args.include
      : command === 'sync' && config && config.include.length > 0
        ? config.include
        : [];
  const skills = selectedSkills(rawInclude, knownSkills);
  const useLink =
    command === 'sync'
      ? args.copy
        ? false
        : args.link
          ? true
          : config?.mode !== 'copy'
      : Boolean(args.link);
  const mode = useLink ? 'link' : 'copy';

  const results = [];

  for (const layout of layouts) {
    const destRoot = path.join(targetRoot, LAYOUT_DIRS[layout]);
    mkdirSync(destRoot, { recursive: true });
    // Validate manifest writability before mutating or pruning any skills in this layout.
    assertWritableManifestPath(destRoot, Boolean(args.force));
    const existingManifest = readManifest(destRoot);

    const pruned =
      command === 'sync' ? pruneDanglingFarmslotSymlinks(destRoot, existingManifest, log) : [];

    const recordedTargets = {};

    for (const skill of skills) {
      const source = path.join(customSkillsRoot, skill);
      const realSource = realpathSync(source);
      const dest = path.join(destRoot, skill);
      const existingStat = lstatOrNull(dest);

      if (useLink) {
        const linkTarget = resolveLinkTarget(targetRoot, destRoot, skill, customSkillsRoot, {
          targetArg: args.target,
          layout,
        });

        if (existingStat) {
          if (existingStat.isSymbolicLink()) {
            const rawTarget = readlinkSync(dest);
            const managed = isFarmslotManagedSymlink(dest, rawTarget, realSource, existingManifest);
            if (!managed && !args.force) {
              throw new Error(
                `Refusing to overwrite foreign symlink without --force: ${dest} -> ${rawTarget}`,
              );
            }
            if (
              managed &&
              rawTarget === linkTarget &&
              existsSync(dest) &&
              realpathSync(dest) === realSource
            ) {
              recordedTargets[skill] = linkTarget;
              log(`${skill} -> ${linkTarget} (up to date)`);
              continue;
            }
          } else if (!args.force) {
            throw new Error(
              `Refusing to overwrite non-symlink path without --force: ${dest}. Remove it or re-run with --force to replace with a symlink.`,
            );
          }

          replaceWithStagedSymlink(linkTarget, dest, destRoot, skill, {
            targetArg: args.target,
            layout,
            symlinkFn,
            existingIsSymlink: existingStat.isSymbolicLink(),
          });
          recordedTargets[skill] = linkTarget;
          log(`${skill} -> ${linkTarget}`);
        } else {
          createSkillSymlink(linkTarget, dest, {
            targetArg: args.target,
            layout,
            symlinkFn,
          });
          recordedTargets[skill] = linkTarget;
          log(`${skill} -> ${linkTarget}`);
        }
      } else {
        if (existingStat) {
          if (command === 'sync' && existingStat.isDirectory()) {
            const diff = diffSkillDirectories(source, dest);
            if (
              diff.missing.length === 0 &&
              diff.modified.length === 0 &&
              diff.extra.length === 0
            ) {
              log(`${skill} -> ${dest} (up to date)`);
              continue;
            }
          }
          if (!args.force) {
            throw new Error(`Refusing to overwrite existing skill without --force: ${dest}`);
          }
          rmSync(dest, { recursive: true, force: true });
        }
        cpSync(source, dest, { recursive: true });
        log(`${skill} -> ${dest}`);
      }
    }

    const manifestInclude = rawInclude.length > 0 ? skills : 'all';

    writeManifest(destRoot, {
      mode,
      layout,
      include: manifestInclude,
      skills,
      targets: recordedTargets,
      mergeSubset: command !== 'sync',
      force: Boolean(args.force),
    });

    results.push({ layout, destRoot, mode, skills, pruned });
  }

  return results;
}

export function checkSkills(args, { customSkillsRoot = skillsRoot } = {}) {
  const knownSkills = listBundledSkills(customSkillsRoot);
  const targetRoot = path.resolve(args.target);
  const config = readTargetPackageConfig(targetRoot);
  const layouts = resolveLayouts('check', args, targetRoot, config);

  const issues = [];
  const checked = [];

  for (const layout of layouts) {
    const destRoot = path.join(targetRoot, LAYOUT_DIRS[layout]);
    const manifest = readManifest(destRoot);

    let skills;
    if (args.include.length > 0) {
      skills = selectedSkills(args.include, knownSkills);
    } else if (config && config.include.length > 0) {
      skills = selectedSkills(config.include, knownSkills);
    } else if (manifest && Array.isArray(manifest.include)) {
      const removedFromPackage = manifest.include.filter((skill) => !knownSkills.includes(skill));
      for (const removed of removedFromPackage) {
        issues.push({
          layout,
          skill: removed,
          path: path.join(destRoot, removed),
          status: 'removed-from-package',
          detail: `Manifest references '${removed}', which is no longer bundled in @farmslot/skills`,
          remediation: `farmslot-skills sync --target ${args.target} --layout ${layout}`,
        });
      }
      skills = manifest.include.filter((skill) => knownSkills.includes(skill));
    } else {
      skills = knownSkills;
    }
    const checkedNames = new Set(skills);

    for (const skill of skills) {
      const source = path.join(customSkillsRoot, skill);
      const realSource = realpathSync(source);
      const dest = path.join(destRoot, skill);
      const stat = lstatOrNull(dest);

      if (!stat) {
        issues.push({
          layout,
          skill,
          path: dest,
          status: 'missing',
          detail: 'Skill is not installed',
          remediation: `farmslot-skills sync --target ${args.target} --layout ${layout}`,
        });
        continue;
      }

      if (stat.isSymbolicLink()) {
        const rawTarget = readlinkSync(dest);
        if (!existsSync(dest)) {
          issues.push({
            layout,
            skill,
            path: dest,
            status: 'broken-symlink',
            detail: `Dangling symlink -> ${rawTarget}`,
            remediation: `farmslot-skills sync --target ${args.target} --layout ${layout}`,
          });
          continue;
        }
        const resolved = realpathSync(dest);
        if (resolved !== realSource) {
          issues.push({
            layout,
            skill,
            path: dest,
            status: 'symlink-mismatch',
            detail: `Symlink points to ${rawTarget} (resolves to ${resolved}, expected ${realSource})`,
            remediation: `farmslot-skills sync --target ${args.target} --layout ${layout} --force`,
          });
          continue;
        }
        checked.push({ layout, skill, path: dest, mode: 'link', status: 'ok' });
        continue;
      }

      if (stat.isDirectory()) {
        const diff = diffSkillDirectories(source, dest);
        if (diff.missing.length > 0 || diff.modified.length > 0 || diff.extra.length > 0) {
          const parts = [];
          if (diff.modified.length > 0) parts.push(`modified: ${diff.modified.join(', ')}`);
          if (diff.missing.length > 0) parts.push(`missing: ${diff.missing.join(', ')}`);
          if (diff.extra.length > 0) parts.push(`extra: ${diff.extra.join(', ')}`);
          issues.push({
            layout,
            skill,
            path: dest,
            status: 'copy-drift',
            detail: `Copied files differ from current package (${parts.join('; ')})`,
            remediation: `farmslot-skills install --target ${args.target} --layout ${layout} --force (or farmslot-skills sync --target ${args.target} --layout ${layout} --force)`,
          });
          continue;
        }
        checked.push({ layout, skill, path: dest, mode: 'copy', status: 'ok' });
        continue;
      }

      issues.push({
        layout,
        skill,
        path: dest,
        status: 'invalid-entry',
        detail: 'Expected a directory or symlink',
        remediation: `Remove ${dest} and run farmslot-skills sync --target ${args.target} --layout ${layout}`,
      });
    }

    if (existsSync(destRoot)) {
      for (const entry of readdirSync(destRoot, { withFileTypes: true })) {
        if (entry.name === MANIFEST_FILENAME || checkedNames.has(entry.name)) continue;
        const entryPath = path.join(destRoot, entry.name);
        const stat = lstatOrNull(entryPath);
        if (!stat || !stat.isSymbolicLink() || existsSync(entryPath)) continue;
        const rawTarget = readlinkSync(entryPath);
        if (!isFarmslotManagedSymlink(entryPath, rawTarget, null, manifest)) continue;
        issues.push({
          layout,
          skill: entry.name,
          path: entryPath,
          status: 'dangling-symlink',
          detail: `Dangling @farmslot/skills symlink -> ${rawTarget}`,
          remediation: `farmslot-skills sync --target ${args.target} --layout ${layout}`,
        });
      }
    }
  }

  return {
    ok: issues.length === 0,
    package: readPackageMeta().name,
    version: readPackageMeta().version,
    layouts,
    checked,
    issues,
  };
}

function doctor(args) {
  const pkg = readPackageMeta();
  const knownSkills = listBundledSkills();
  const targetRoot = path.resolve(args.target);
  const config = readTargetPackageConfig(targetRoot);
  const layouts = resolveLayouts('doctor', args, targetRoot, config);
  const destinations = layouts.map((layout) => ({
    layout,
    destination: path.join(targetRoot, LAYOUT_DIRS[layout]),
  }));

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          package: pkg.name,
          version: pkg.version,
          layouts,
          destinations,
          skills: knownSkills,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`package: ${pkg.name}@${pkg.version}`);
  if (layouts.length === 1) {
    console.log(`layout: ${layouts[0]}`);
    console.log(`destination: ${destinations[0].destination}`);
  } else {
    console.log(`layouts: ${layouts.join(', ')}`);
    for (const item of destinations) {
      console.log(`destination (${item.layout}): ${item.destination}`);
    }
  }
  console.log(`skills: ${knownSkills.join(', ')}`);
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const knownSkills = listBundledSkills();

  if (args.command === 'list') {
    if (args.json) console.log(JSON.stringify(knownSkills, null, 2));
    else console.log(knownSkills.join('\n'));
    return;
  }

  if (args.command === 'install' || args.command === 'init' || args.command === 'sync') {
    installOrSync(args, { command: args.command });
    return;
  }

  if (args.command === 'check') {
    const report = checkSkills(args);
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else if (report.ok) {
      console.log(
        `OK: ${report.checked.length} skill(s) verified across ${report.layouts.join(', ')} (${report.package}@${report.version})`,
      );
    } else {
      console.error(
        `FAIL: ${report.issues.length} skill drift/integrity issue(s) found (${report.package}@${report.version}):`,
      );
      for (const issue of report.issues) {
        console.error(`- [${issue.layout}/${issue.skill}] ${issue.status}: ${issue.detail}`);
        console.error(`  fix: ${issue.remediation}`);
      }
    }
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (args.command === 'doctor') {
    doctor(args);
    return;
  }

  console.log(usage());
  if (args.command !== 'help' && args.command !== '--help' && args.command !== '-h') {
    process.exitCode = 1;
  }
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  existsSync(path.resolve(process.argv[1])) &&
  realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
