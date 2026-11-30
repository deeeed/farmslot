// fixtures.ts — Fixture compose/render decision core.
//
// TypeScript port of the template/compose selection + render loop that used to
// live in scripts/sync-fixtures.sh. Collapsing it here removes the per-template
// `farmslot internal expand-template` / `render-fixture-template` node cold
// starts (~0.3s each, ~40 per large-pack sync) into a single invocation, and
// makes the compose selection contract testable in one place.
//
// The remote copy (ssh/scp/rsync + skip-worktree marking) and the directory
// rsync stay in sync-fixtures.sh: those are side-effect edges, not decision
// logic.

import { spawnSync } from 'node:child_process';
import { readdir, readFile, readlink, realpath, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { fixtureOverrideSourceKind, isValidDomainName } from '@farmslot/protocol';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';

import type { ProjectVars, SlotVars } from './config.js';
import { expandFixturePath, expandTemplate, fixtureTemplateVars } from './hooks.js';

export interface FixturePlanLog {
  /**
   * `PLAN` marks a file the plan will render for copy — the caller emits the
   * `[OK]` line only after the copy actually lands, so a failed scp/update-index
   * never leaves a log claiming success for a file that was never installed.
   */
  level: 'PLAN' | 'OVERRIDE' | 'SKIP' | 'WARN';
  /** Operator-facing message, without the leading indent sync-fixtures.sh adds. */
  message: string;
}

export interface FixturePlanFile {
  /** Destination path relative to the slot repo, with placeholders resolved. */
  dst: string;
  /** Fully rendered file content ready to copy to the slot. */
  content: string;
}

export interface FixturePlan {
  files: FixturePlanFile[];
  logs: FixturePlanLog[];
}

export interface FixturePlanOptions {
  slotVars: SlotVars;
  projectVars: ProjectVars;
  /**
   * Values a compose entry's `var` (e.g. `FLOW_TYPE`, `APP`) is looked up in.
   * Assembled by the caller from the sync flags/env; the core never reads the
   * environment itself.
   */
  selectionVars?: Record<string, string>;
  /** Runtime overlay vars forwarded to template expansion (e.g. `domain`). */
  extraVars?: Record<string, string>;
}

/** A slot's `fixture_overrides` entry resolved for one fixture destination. */
export interface ResolvedFixtureOverride {
  /** The configured path, as the pool names it. */
  source: string;
  /** Absolute path on the gateway host. */
  path: string;
  exists: boolean;
}

/**
 * Where a configured override source lives on the gateway host: `~/` against $HOME, an
 * absolute path as is, anything else under the pack's fixtures/ (never outside it).
 */
export function resolveFixtureOverridePath(source: string, fixturesDir: string): string {
  if (fixtureOverrideSourceKind(source) === 'local') {
    return source.startsWith('~/') ? path.join(os.homedir(), source.slice(2)) : source;
  }
  const root = path.resolve(fixturesDir);
  const resolved = path.resolve(root, source);
  if (!resolved.startsWith(`${root}${path.sep}`)) {
    throw Object.assign(new Error(`Fixture override ${source} escapes ${root}`), {
      code: 'INVALID_FIXTURE_OVERRIDE',
      userAction: 'Name a file under the pack fixtures/ directory, or an absolute or ~/ path.',
    });
  }
  return resolved;
}

/**
 * The one lookup every fixture consumer uses: the expanded destination first, then the
 * raw template form. Undefined when the slot does not override this destination.
 */
export async function fixtureOverrideFor(
  slotVars: SlotVars,
  rawDst: string,
  expandedDst: string,
  fixturesDir: string,
): Promise<ResolvedFixtureOverride | undefined> {
  const overrides = slotVars.fixtureOverrides;
  const source = overrides
    ? Object.prototype.hasOwnProperty.call(overrides, expandedDst)
      ? overrides[expandedDst]
      : Object.prototype.hasOwnProperty.call(overrides, rawDst)
        ? overrides[rawDst]
        : undefined
    : undefined;
  if (source === undefined) return undefined;
  const resolved = resolveFixtureOverridePath(source, fixturesDir);
  const exists = await fixtureExists(resolved);
  // The lexical check above cannot see links: a pack-relative file, or one of its parent
  // directories, may be a symlink out of the pack. Absolute and ~/ sources are the operator's.
  // Consumers read the verified link-free path, so a link retargeted after this check is
  // never followed out of the pack.
  if (exists && fixtureOverrideSourceKind(source) === 'pack') {
    const [real, root] = await Promise.all([realpath(resolved), realpath(fixturesDir)]);
    if (!real.startsWith(`${root}${path.sep}`)) {
      throw Object.assign(
        new Error(`Fixture override ${source} resolves outside ${root}: ${real}`),
        {
          code: 'INVALID_FIXTURE_OVERRIDE',
          userAction: 'Name a file under the pack fixtures/ directory, or an absolute or ~/ path.',
        },
      );
    }
    return { source, path: real, exists };
  }
  return { source, path: resolved, exists };
}

/** A fixture template with its destination as the pack writes it and as sync installs it. */
export interface FixtureDestination<T extends { dst: string }> {
  entry: T;
  raw: string;
  expanded: string;
}

/**
 * Destinations expanded with fixture-path rules and the fixture bindings (node_support_dir,
 * caller extras), so the plan, the drift check and reopen look overrides up under one key.
 */
export function fixtureDestinations<T extends { dst: string }>(
  templates: readonly T[],
  slotVars: SlotVars,
  projectVars: ProjectVars,
  extraVars?: Record<string, string>,
): FixtureDestination<T>[] {
  const bindings = fixtureTemplateVars(slotVars, projectVars, extraVars);
  return templates.map((entry) => ({
    entry,
    raw: entry.dst,
    expanded: expandFixturePath(entry.dst, slotVars, projectVars, bindings),
  }));
}

/** Override keys that match no `fixtures.templates[].dst` in raw or expanded form. */
export function unmatchedFixtureOverrides(
  slotVars: SlotVars,
  destinations: readonly { raw: string; expanded: string }[],
): string[] {
  const known = new Set(destinations.flatMap(({ raw, expanded }) => [raw, expanded]));
  return Object.keys(slotVars.fixtureOverrides ?? {}).filter((key) => !known.has(key));
}

export function fixtureOverrideMissingMessage(slotId: string, overridePath: string): string {
  return `Slot ${slotId} fixture override missing: ${overridePath}`;
}

function fixtureOverrideError(code: string, message: string, slotId: string): Error {
  return Object.assign(new Error(message), {
    code,
    userAction: `Create the file, or fix fixture_overrides for slot ${slotId} in its pool JSON. The shared default is never used in its place.`,
  });
}

interface ComposeVariant {
  file?: string;
  includes?: unknown[];
}

async function fixtureExists(p: string, directory = false): Promise<boolean> {
  try {
    const s = await stat(p);
    return directory ? s.isDirectory() : s.isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

function missingRequiredFixture(src: string, dst: string, project: ProjectVars): Error {
  return Object.assign(
    new Error(
      `Required fixture ${src || '<empty source>'} not found for ${dst} (${project.projectConfig})`,
    ),
    {
      code: 'REQUIRED_FIXTURE_MISSING',
      userAction:
        'Restore the source in the project pack or correct its fixture declaration. ' +
        'Mark a template or include optional only when the input is genuinely optional.',
    },
  );
}

/**
 * Compute the fixture plan for a slot: which template/compose destinations to
 * write (with rendered content) and the operator log lines, in the same order
 * and wording sync-fixtures.sh emitted. Directories are handled by the caller.
 */
export async function computeFixturePlan(opts: FixturePlanOptions): Promise<FixturePlan> {
  const { slotVars, projectVars, selectionVars = {} } = opts;
  const extraVars = fixtureTemplateVars(slotVars, projectVars, opts.extraVars);
  const templates = projectVars.projectJson.fixtures?.templates ?? [];
  const fixturesDir = projectVars.projectFixturesDir;

  const files: FixturePlanFile[] = [];
  const logs: FixturePlanLog[] = [];
  const expandPath = (text: string): string =>
    expandFixturePath(text, slotVars, projectVars, extraVars);
  const render = (content: string): string =>
    expandTemplate(content, slotVars, projectVars, extraVars);

  const destinations = fixtureDestinations(templates, slotVars, projectVars, opts.extraVars);
  const unmatched = unmatchedFixtureOverrides(slotVars, destinations);
  if (unmatched.length > 0) {
    throw fixtureOverrideError(
      'FIXTURE_OVERRIDE_UNMATCHED',
      `Slot ${slotVars.slotId} fixture_overrides name no fixture destination of ${projectVars.projectName}: ${unmatched.join(', ')}`,
      slotVars.slotId,
    );
  }

  for (const { entry, expanded: dst } of destinations) {
    // The dst→staged-file manifest sync-fixtures.sh reads is tab/newline
    // delimited (unvalidated project.json input). A tab or newline in a
    // destination would split one record into two and copy from the wrong
    // staged path, so reject it at plan time with a clear error.
    if (/[\t\n]/.test(dst)) {
      throw Object.assign(
        new Error(`Fixture destination must not contain a tab or newline: ${JSON.stringify(dst)}`),
        {
          code: 'INVALID_FIXTURE_DST',
          userAction:
            'Fix the fixtures.templates[].dst value in project.json — destinations are file paths without tabs or newlines.',
        },
      );
    }
    const override = await fixtureOverrideFor(slotVars, entry.dst, dst, fixturesDir);
    if (override) {
      // The slot's own file replaces the pack default (src or compose) whole.
      if (!override.exists) {
        throw fixtureOverrideError(
          'FIXTURE_OVERRIDE_MISSING',
          fixtureOverrideMissingMessage(slotVars.slotId, override.path),
          slotVars.slotId,
        );
      }
      files.push({ dst, content: render(await readFile(override.path, 'utf-8')) });
      logs.push({ level: 'OVERRIDE', message: `${dst} <- ${path.basename(override.source)}` });
      continue;
    }
    const src = entry.src ? expandPath(entry.src) : '';
    const optional = Boolean(entry.optional);
    const compose = (entry.compose as Record<string, unknown> | undefined) ?? undefined;
    const composeVar = compose ? String(compose.var ?? '') : '';

    if (composeVar) {
      // === Compose entry (variant-based) ===
      let flowVal = selectionVars[composeVar] ?? '';
      if (flowVal === 'default') flowVal = '';
      const variants = (compose?.variants as Record<string, unknown> | undefined) ?? {};
      if (!flowVal) {
        const available = Object.keys(variants)
          .map((k) => (k === '' ? 'default' : k))
          .join(' ');
        logs.push({
          level: 'SKIP',
          message: `${dst} — ${composeVar} not set (variants: ${available})`,
        });
        continue;
      }

      const v = variants[flowVal];
      const isObj = v !== null && typeof v === 'object';
      const variantObj = isObj ? (v as ComposeVariant) : undefined;
      let variantFile = variantObj ? (variantObj.file ?? '') : typeof v === 'string' ? v : '';
      if (variantFile) variantFile = expandPath(variantFile);
      const includes: unknown[] = variantObj
        ? (variantObj.includes ?? [])
        : ((compose?.includes as unknown[] | undefined) ?? []);

      let composed = '';
      if (variantFile && (await fixtureExists(path.join(fixturesDir, variantFile)))) {
        composed = await readFile(path.join(fixturesDir, variantFile), 'utf-8');
      } else if (variantFile) {
        if (!optional) throw missingRequiredFixture(variantFile, dst, projectVars);
        logs.push({ level: 'SKIP', message: `${dst} — optional src ${variantFile} not present` });
        continue;
      }

      for (const inc of includes) {
        const incIsObj = inc !== null && typeof inc === 'object';
        let incFile = incIsObj ? String((inc as { file?: unknown }).file ?? '') : String(inc);
        const incOptional = incIsObj && Boolean((inc as { optional?: unknown }).optional);
        if (incFile) incFile = expandPath(incFile);
        if (incFile && (await fixtureExists(path.join(fixturesDir, incFile)))) {
          composed += `\n${await readFile(path.join(fixturesDir, incFile), 'utf-8')}`;
        } else if (incOptional) {
          logs.push({
            level: 'SKIP',
            message: `optional include ${incFile || '<empty>'} not present`,
          });
        } else {
          throw missingRequiredFixture(incFile, dst, projectVars);
        }
      }

      files.push({ dst, content: render(composed) });
      logs.push({ level: 'PLAN', message: `${dst} (composed: ${variantFile || 'includes'})` });
    } else if (src) {
      // === Template or plain file entry ===
      const localTpl = path.join(fixturesDir, src);
      if (await fixtureExists(localTpl)) {
        files.push({ dst, content: render(await readFile(localTpl, 'utf-8')) });
        logs.push({ level: 'PLAN', message: dst });
      } else if (optional) {
        logs.push({ level: 'SKIP', message: `${dst} — optional src ${src} not present` });
      } else {
        throw missingRequiredFixture(src, dst, projectVars);
      }
    } else {
      logs.push({ level: 'SKIP', message: `${dst} — no src or compose` });
    }
  }

  // Directory copies remain shell edges, but source admission belongs to this
  // same planner so prepare cannot accept a missing declared directory either.
  for (const entry of projectVars.projectJson.fixtures?.directories ?? []) {
    if (!(await fixtureExists(path.join(fixturesDir, entry.src), true))) {
      throw missingRequiredFixture(entry.src, expandPath(entry.dst), projectVars);
    }
  }

  return { files, logs };
}

/**
 * Collision-free filename encoding for slot IDs: preserves `[A-Za-z0-9_-]` and
 * percent-encodes every other UTF-8 byte (including `/`, `.`, and `%`) so slots with
 * slashes or dot segments never escape or collide inside the fixture-sync state dir.
 */
export function encodeFixtureSyncSlotKey(slotId: string): string {
  return Array.from(Buffer.from(slotId, 'utf8'), (byte) => {
    const ch = String.fromCharCode(byte);
    return /[A-Za-z0-9_-]/.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }).join('');
}

/**
 * Instance-scoped fixture sync record and lock paths under `FARMSLOT_HOME/state/fixture-sync`.
 * Shared by sync-fixtures.sh, preflight-slot.sh, slot check, and slot reopen so two
 * farm instances sharing one checkout never block or overwrite each other's state.
 */
export function fixtureSyncPaths(
  slotId: string,
  env: NodeJS.ProcessEnv = process.env,
): { dir: string; record: string; lock: string } {
  const dir = path.join(farmslotHome(env), 'state', 'fixture-sync');
  const key = encodeFixtureSyncSlotKey(slotId);
  return {
    dir,
    record: path.join(dir, `${key}.json`),
    lock: path.join(dir, `${key}.lock`),
  };
}

/** Whether the pid (and recorded start time, if present) in a fixture-sync lock symlink is still alive. */
export async function isFixtureSyncHolderAlive(lock: string): Promise<boolean> {
  let holder: string;
  try {
    holder = await readlink(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  const sep = holder.indexOf('|');
  const pidText = sep >= 0 ? holder.slice(0, sep) : holder;
  const recordedStart = sep >= 0 ? holder.slice(sep + 1).trim() : '';
  const pid = Number(pidText);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  if (!recordedStart) return true;
  const probe = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' });
  if (probe.status !== 0) return false;
  return probe.stdout.trim() === recordedStart;
}

/**
 * Read the `--domain` last applied to a slot by sync-fixtures.sh, or undefined when
 * no valid non-null domain is recorded. Used by reopen and preflight so `{{domain}}`
 * stays consistent with `slot check`.
 */
export async function readAppliedFixtureDomain(
  slotId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const { record } = fixtureSyncPaths(slotId, env);
  let text: string;
  try {
    text = await readFile(record, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (
      (parsed.state === 'applied' || parsed.state === 'applying') &&
      typeof parsed.domain === 'string' &&
      isValidDomainName(parsed.domain)
    ) {
      return parsed.domain;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const RENDERED_FIXTURE_DIR_EXTENSIONS = new Set(['.md', '.js', '.json', '.ts', '.sh']);

/**
 * Render placeholders (including per-slot `vars`, `domain`, and `node_support_dir`) in-place
 * across all `.md`/`.js`/`.json`/`.ts`/`.sh` files of a staged fixture directory, skipping
 * `test-artifacts/` subtrees. Uses the same renderer as template fixtures.
 */
export async function renderFixtureDirectory(
  dirPath: string,
  slotVars: SlotVars,
  projectVars: ProjectVars,
  extraVars?: Record<string, string>,
): Promise<void> {
  const bindings = fixtureTemplateVars(slotVars, projectVars, extraVars);
  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === 'test-artifacts') continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && RENDERED_FIXTURE_DIR_EXTENSIONS.has(path.extname(entry.name))) {
        const raw = await readFile(fullPath, 'utf8');
        const rendered = expandTemplate(raw, slotVars, projectVars, bindings);
        if (rendered !== raw) {
          await writeFile(fullPath, rendered, 'utf8');
        }
      }
    }
  };
  await walk(dirPath);
}
