import { createHash } from 'node:crypto';
import { existsSync, globSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';

import { BUILD_HASH_FILE, BUILD_META_FILE } from '../build-meta.mjs';
import { loadWorkspacePackages } from '../release/lib/workspace-utils.mjs';

export const BUILD_RECEIPT = '.cache/ci-builds/receipt.json';
const RECEIPT_VERSION = 2;
export const BUILD_INPUTS = [
  'package.json',
  'yarn.lock',
  '.yarnrc.yml',
  'tsconfig*.json',
  'packages/*/package.json',
  'packages/*/src/**/*',
  'packages/*/tsconfig*.json',
  'apps/command-center/tsconfig*.json',
  'scripts/build-dist-atomic.mjs',
  'scripts/build-meta.mjs',
  'scripts/finish-dist-build.mjs',
  'scripts/lib/**/*',
  'scripts/release/lib/workspace-utils.mjs',
  'scripts/quality/ci-build*.mjs',
];

const FINISH_STEP = /^node \.\.\/\.\.\/scripts\/finish-dist-build\.mjs( --assets)?$/;

export function buildProjects(root) {
  const raw = [...loadWorkspacePackages(root)].filter(
    ([dir, pkg]) => dir.startsWith('packages/') && pkg.scripts?.build,
  );
  const buildableNames = new Set(raw.map(([, pkg]) => pkg.name));
  const projects = raw.map(([dir, pkg]) => {
    const parts = pkg.scripts.build.split('&&').map((part) => part.trim());
    const finishMatch = FINISH_STEP.exec(parts.at(-1) ?? '');
    if (finishMatch) parts.pop();
    const compilers = parts.filter((part) => /^tsc --project \S+$/.test(part));
    if (
      compilers.length !== 1 ||
      parts.some(
        (part) =>
          !/^tsc --project \S+$/.test(part) &&
          part !== 'rm -rf dist' &&
          !/^yarn workspace \S+ build$/.test(part),
      )
    )
      throw new Error(`CI needs an explicit build owner for ${pkg.name}: ${pkg.scripts.build}`);
    const chainedDeps = parts
      .filter((part) => part.startsWith('yarn workspace '))
      .map((part) => part.split(' ')[2]);
    const pkgDeps = Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies }).filter((dep) =>
      buildableNames.has(dep),
    );
    return {
      name: pkg.name,
      dir,
      config: compilers[0].split(' ').at(-1),
      dependencies: [...new Set([...chainedDeps, ...pkgDeps])].sort(),
      ...(finishMatch ? { finish: true, assets: Boolean(finishMatch[1]) } : {}),
    };
  });
  const ordered = [],
    visiting = new Set(),
    built = new Set();
  function visit(project) {
    if (built.has(project.name)) return;
    if (visiting.has(project.name)) throw new Error(`Cyclic prerequisite build: ${project.name}`);
    visiting.add(project.name);
    for (const name of project.dependencies) {
      const dependency = projects.find((entry) => entry.name === name);
      if (!dependency) throw new Error(`Missing prerequisite build ${name}`);
      visit(dependency);
    }
    visiting.delete(project.name);
    built.add(project.name);
    ordered.push(project);
  }
  for (const project of projects) visit(project);
  return ordered;
}

function buildInputFiles(root) {
  return [...new Set(globSync(BUILD_INPUTS, { cwd: root }))]
    .filter(
      (file) => !file.split(path.sep).some((name) => name.startsWith('.env') || name === '.npmrc'),
    )
    .filter((file) => statSync(path.join(root, file)).isFile())
    .sort();
}

function hashFiles(root, files) {
  const hash = createHash('sha256');
  for (const file of files)
    hash
      .update(file)
      .update('\0')
      .update(readFileSync(path.join(root, file)))
      .update('\0');
  return hash.digest('hex');
}

export function buildInputHash(root) {
  return hashFiles(root, buildInputFiles(root));
}

function workspaceImports(root, file) {
  const text = readFileSync(path.join(root, file), 'utf8');
  const { importedFiles, typeReferenceDirectives } = ts.preProcessFile(text, true, true);
  return [...importedFiles, ...typeReferenceDirectives]
    .filter(({ fileName }) => fileName.startsWith('@farmslot/'))
    .map(({ fileName }) => fileName.split('/').slice(0, 2).join('/'));
}

/**
 * Per project, the hash of everything its build reads: the inputs outside packages/ (lockfile,
 * shared configs, build scripts), its own files, and the files of every workspace package it
 * reaches. A package reaches another by declaring it in any dependency field, by chaining its
 * build, or by importing it, so an undeclared import cannot hide a changed upstream.
 */
export function projectInputHashes(root, projects) {
  const files = buildInputFiles(root);
  const workspaces = new Map(
    [...loadWorkspacePackages(root)]
      .filter(([dir]) => dir.startsWith('packages/'))
      .map(([dir, pkg]) => [pkg.name, { dir, pkg }]),
  );
  const shared = hashFiles(
    root,
    files.filter((file) => !file.startsWith('packages/')),
  );
  const own = new Map();
  for (const [name, { dir, pkg }] of workspaces) {
    const mine = files.filter((file) => file.startsWith(`${dir}/`));
    const upstream = new Set([
      ...Object.keys({
        ...pkg.dependencies,
        ...pkg.devDependencies,
        ...pkg.peerDependencies,
        ...pkg.optionalDependencies,
      }),
      ...(projects.find((project) => project.name === name)?.dependencies ?? []),
    ]);
    for (const file of mine)
      if (/\.[cm]?[jt]sx?$/.test(file))
        for (const dep of workspaceImports(root, file)) upstream.add(dep);
    own.set(name, { hash: hashFiles(root, mine), upstream });
  }
  return new Map(
    projects.map((project) => {
      const reached = new Set([project.name]);
      for (const name of reached)
        for (const dep of own.get(name).upstream) if (workspaces.has(dep)) reached.add(dep);
      const hash = createHash('sha256').update(`${shared}\0${JSON.stringify(project)}\0`);
      for (const name of [...reached].sort()) hash.update(`${name}\0${own.get(name).hash}\0`);
      return [project.name, hash.digest('hex')];
    }),
  );
}

/** Digest of a project's compiled output. The provenance files may be restamped, so they are not in it. */
function distHash(root, project) {
  const dist = path.join(root, project.dir, 'dist');
  const files = globSync('**/*', { cwd: dist })
    .filter((file) => file !== BUILD_HASH_FILE && file !== BUILD_META_FILE)
    .filter((file) => statSync(path.join(dist, file)).isFile())
    .sort();
  return hashFiles(dist, files);
}

/**
 * The projects whose restored dist/ is what a build now would produce: the receipt restored with
 * it names the same inputs, compiler runtime and output. Anything else is rebuilt.
 */
export function reusableProjects(root, projects) {
  const file = path.join(root, BUILD_RECEIPT);
  if (!existsSync(file)) return new Set();
  const receipt = JSON.parse(readFileSync(file, 'utf8'));
  if (receipt.version !== RECEIPT_VERSION || receipt.node !== process.version || !receipt.packages)
    return new Set();
  const inputs = projectInputHashes(root, projects);
  return new Set(
    projects
      .filter((project) => {
        const built = receipt.packages[project.name];
        return (
          built?.inputs === inputs.get(project.name) &&
          existsSync(path.join(root, project.dir, 'dist')) &&
          built.dist === distHash(root, project)
        );
      })
      .map((project) => project.name),
  );
}

export function writeBuildReceipt(root, projects) {
  const inputs = projectInputHashes(root, projects);
  const receipt = {
    version: RECEIPT_VERSION,
    inputs: buildInputHash(root),
    projects,
    node: process.version,
    packages: Object.fromEntries(
      projects.map((project) => [
        project.name,
        { inputs: inputs.get(project.name), dist: distHash(root, project) },
      ]),
    ),
  };
  mkdirSync(path.dirname(path.join(root, BUILD_RECEIPT)), { recursive: true });
  writeFileSync(path.join(root, BUILD_RECEIPT), `${JSON.stringify(receipt, null, 2)}\n`);
}

/**
 * Throws unless dist/ is the output the receipt recorded for the current inputs. The hashes prove
 * that under any Node version, so a job may build on one and test on another. Only reuse, which
 * stands in for a build now, needs the same Node.
 */
export function verifyBuildReceipt(root) {
  const receipt = JSON.parse(readFileSync(path.join(root, BUILD_RECEIPT), 'utf8'));
  const projects = buildProjects(root);
  if (
    receipt.version !== RECEIPT_VERSION ||
    receipt.inputs !== buildInputHash(root) ||
    JSON.stringify(receipt.projects) !== JSON.stringify(projects)
  )
    throw new Error(
      'Prerequisite build receipt does not match the current source/config/lock inputs',
    );
  for (const project of projects) {
    if (!statSync(path.join(root, project.dir, 'dist')).isDirectory())
      throw new Error(`Missing built output for ${project.name}`);
    if (receipt.packages[project.name]?.dist !== distHash(root, project))
      throw new Error(`Built output of ${project.name} does not match its build receipt`);
  }
  return receipt;
}
