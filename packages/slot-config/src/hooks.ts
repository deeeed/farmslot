// core/hooks.ts — Hook and template expansion
// TypeScript port of lib/slot-common.sh: expand_hook, expand_template, expand_platform_field, render_fixture_template
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  assertNoUnknownPlaceholders,
  collectPlaceholderTokens,
  normalizeRunner,
} from '@farmslot/protocol';
import { currentFarmPaths, legacyRemoteFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { literalReplacement } from '@farmslot/protocol/scripts/literal-replacement.mjs';

// Placeholder guard lives in @farmslot/protocol so agent-runtime renders with the
// same rule; re-exported here for the gateway's existing imports.
export { assertNoUnknownPlaceholders, collectPlaceholderTokens };

import { reportedFarmPaths } from './config/paths.js';
import type { SlotVars } from './config/pool-types.js';
import type { ProjectVars, RawProjectJson } from './config/project-types.js';
import { currentProjectSources, expandSourceBindings } from './source-binding.js';

const localHostname = os.hostname().replace(/\.local$/, '');

// ─── expandTemplate ───
// Substitutes all {{VAR}} placeholders in a string using resourceVars dynamically.

// Node deployment dir on remote machines (scripts + tools synced by deploy-node.sh)

/** Explicit run/prepare domain overrides the slot's already-resolved slot/pool default. */
export function resolveEffectiveDomain(
  explicitDomain?: string | null,
  slotOrPoolDomain?: string | null,
): string | undefined {
  const explicit = explicitDomain?.trim();
  if (explicit) return explicit;
  const configured = slotOrPoolDomain?.trim();
  return configured || undefined;
}

/** Error code of a template that names a binding this slot does not have (a metro_port). */
export const TEMPLATE_BINDING_MISSING = 'TEMPLATE_BINDING_MISSING';

export function isMissingTemplateBinding(error: unknown): error is Error {
  return error instanceof Error && 'code' in error && error.code === TEMPLATE_BINDING_MISSING;
}

export function expandTemplate(
  template: string,
  slotVars: SlotVars,
  projectVars?: ProjectVars,
  extraVars?: Record<string, string>,
): string {
  return expandTemplateInternal(template, slotVars, projectVars, true, extraVars);
}

/**
 * Fixture-path variant of expandTemplate: an unresolved `{{domain}}` is left
 * literal instead of collapsing to empty. Overlay fixture paths like
 * `domains/{{domain}}/domain.md` must skip quietly (with the original path in
 * the log) when no domain is selected, rather than resolving to a bogus
 * `domains//domain.md` that silently misses. Used only for fixture src/dst/
 * include path resolution; fixture *content* still renders via expandTemplate.
 */
export function expandFixturePath(
  template: string,
  slotVars: SlotVars,
  projectVars?: ProjectVars,
  extraVars?: Record<string, string>,
): string {
  return expandTemplateInternal(template, slotVars, projectVars, true, extraVars, true);
}

function expandTemplateInternal(
  template: string,
  slotVars: SlotVars,
  projectVars: ProjectVars | undefined,
  includeProjectTemplateVars: boolean,
  extraVars?: Record<string, string>,
  leaveUnresolvedDomain = false,
): string {
  if (
    /\{\{(?:metro_port|METRO_PORT)\}\}/u.test(template) &&
    !slotVars.resourceVars.metro_port?.trim()
  ) {
    throw Object.assign(new Error(missingMetroPortMessage(slotVars)), {
      code: TEMPLATE_BINDING_MISSING,
    });
  }
  let result = expandSourceBindings(
    template,
    currentProjectSources() ?? projectVars?.sourceContext,
  );
  // Runtime extras (e.g. --domain overlays) take precedence over project vars
  // and resource fields — apply them first so later passes see no placeholder.
  if (extraVars) {
    for (const [key, value] of Object.entries(extraVars)) {
      result = result.replaceAll(`{{${key}}}`, literalReplacement(value));
      result = result.replaceAll(`{{${key.toUpperCase()}}}`, literalReplacement(value));
    }
  }
  // Dynamic resource vars
  for (const [field, value] of Object.entries(slotVars.resourceVars)) {
    result = result.replaceAll(`{{${field}}}`, literalReplacement(value));
    // Also support uppercase form (e.g. {{PLATFORM}}, {{ADB_SERIAL}})
    result = result.replaceAll(`{{${field.toUpperCase()}}}`, literalReplacement(value));
  }
  // Optional resource placeholders are valid even when a slot does not carry
  // that resource (for example iOS slots have no adb_serial/avd). Match the
  // shell fixture-sync path by rendering missing optional resources as empty.
  for (const field of [
    'port',
    'cdp_port',
    'vite_port',
    'simulator',
    'avd',
    'adb_serial',
    'headless',
    'snapshot',
  ]) {
    result = result.replaceAll(`{{${field}}}`, '');
    result = result.replaceAll(`{{${field.toUpperCase()}}}`, '');
  }
  // Project-level vars
  const runtimeDir = projectVars?.runtimeDir ?? '.agent';
  const artifactDir = projectVars?.artifactDir ?? '.task';
  const recipeDir = projectVars?.recipeDir ?? `${runtimeDir}/recipes`;
  result = result.replaceAll('{{runtime_dir}}', literalReplacement(runtimeDir));
  result = result.replaceAll('{{RUNTIME_DIR}}', literalReplacement(runtimeDir));
  result = result.replaceAll('{{artifact_dir}}', literalReplacement(artifactDir));
  result = result.replaceAll('{{ARTIFACT_DIR}}', literalReplacement(artifactDir));
  result = result.replaceAll('{{recipe_dir}}', literalReplacement(recipeDir));
  result = result.replaceAll('{{RECIPE_DIR}}', literalReplacement(recipeDir));
  // farmslot_dir: local = repo root, remote = agent deployment dir
  const slotHost = slotVars.host.replace(/\.local$/, '');
  const isLocal =
    slotHost === 'localhost' || slotHost === '127.0.0.1' || slotHost === localHostname;
  const reported = reportedFarmPaths(slotVars.machine);
  const farmslotDir =
    reported?.layout === 2
      ? reported.code.node
      : isLocal
        ? currentFarmPaths('gateway').code.checkout
        : legacyRemoteFarmPaths(slotVars.machineEnv).code.templateNode;
  result = result.replaceAll('{{farmslot_dir}}', literalReplacement(farmslotDir));
  result = result.replaceAll('{{FARMSLOT_DIR}}', literalReplacement(farmslotDir));
  // Legacy aliases
  const port = slotVars.resourceVars.port ?? '';
  result = result.replaceAll('{{WATCHER_PORT}}', literalReplacement(port));
  result = result.replaceAll('{{watcher_port}}', literalReplacement(port));
  // SESSION = configured tmux session name. Do not infer it from slot id:
  // machine ids can contain hyphens and session names are independently configured.
  const session = slotVars.session;
  result = result.replaceAll('{{SLOT_ID}}', literalReplacement(slotVars.slotId));
  result = result.replaceAll('{{slot_id}}', literalReplacement(slotVars.slotId));
  result = result.replaceAll('{{SESSION}}', literalReplacement(session));
  result = result.replaceAll('{{session}}', literalReplacement(session));
  // REPO = slot checkout path as a shell-usable path: the bash implementation
  // substituted REMOTE_REPO (tilde-expanded for the slot's machine) because a
  // quoted '~/...' never expands in hooks. primary_repo = canonical project
  // tree (worktree sandboxes).
  const repoForShell = slotVars.remoteRepo || slotVars.repo;
  result = result.replaceAll('{{REPO}}', literalReplacement(repoForShell));
  result = result.replaceAll('{{repo}}', literalReplacement(repoForShell));
  const primaryRepo =
    typeof projectVars?.projectJson.primary_repo === 'string' &&
    projectVars.projectJson.primary_repo.trim()
      ? projectVars.projectJson.primary_repo.trim()
      : slotVars.repo;
  result = result.replaceAll('{{primary_repo}}', literalReplacement(primaryRepo));
  result = result.replaceAll('{{PRIMARY_REPO}}', literalReplacement(primaryRepo));
  // Reference repos — derive path from slot repo parent + local_name
  if (projectVars?.projectJson.reference_repos) {
    for (const [key, ref] of Object.entries(projectVars.projectJson.reference_repos)) {
      const refPath = referenceRepoPath(slotVars.repo, ref.local_name);
      const placeholder = referenceRepoPlaceholder(key);
      result = result.replaceAll(placeholder, literalReplacement(refPath));
      result = result.replaceAll(placeholder.toUpperCase(), literalReplacement(refPath));
    }
  }
  // Slot vars: after every reserved value above (so a pool edit cannot retarget them) and
  // before project vars (so the slot wins). Also in the nested pass, so a project var can
  // reference a slot var. Values are validated placeholder-free and land verbatim.
  for (const [key, value] of Object.entries(slotVars.templateVars ?? {})) {
    result = result.replaceAll(`{{${key}}}`, literalReplacement(value));
    result = result.replaceAll(`{{${key.toUpperCase()}}}`, literalReplacement(value));
  }
  if (includeProjectTemplateVars && projectVars?.projectJson.vars) {
    for (const [key, rawValue] of Object.entries(projectVars.projectJson.vars)) {
      const value = expandTemplateInternal(
        String(rawValue),
        slotVars,
        projectVars,
        false,
        extraVars,
      );
      result = result.replaceAll(`{{${key}}}`, literalReplacement(value));
      result = result.replaceAll(`{{${key.toUpperCase()}}}`, literalReplacement(value));
    }
  }
  // Per-call variables supplied by the caller (e.g. the prepare-requirement
  // check threading the run's target ref). Applied last so callers can inject
  // runtime values that are neither slot resources nor static project vars.
  // {{domain}} normally renders: extras (applied first, above) win, then the
  // project-vars pass may have consumed it, then the pool-level default, then
  // empty — matching the bash sed's unconditional ${DOMAIN:-} substitution.
  // Fixture-path expansion opts out of the empty fallback (leaveUnresolvedDomain)
  // so an unselected overlay path stays literal and skips quietly.
  if (!leaveUnresolvedDomain || slotVars.domain) {
    const domainValue = slotVars.domain ?? '';
    result = result.replaceAll('{{domain}}', literalReplacement(domainValue));
    result = result.replaceAll('{{DOMAIN}}', literalReplacement(domainValue));
  }

  return result;
}

/** Reference repos are siblings of the slot checkout: <dirname(slot repo)>/<local_name>. */
export function referenceRepoPath(slotRepo: string, localName: string): string {
  return path.join(path.dirname(slotRepo), localName);
}

const referenceRepoName = (key: string) => `${key}_repo`;

/** The template placeholder that binds a reference repo key: {{<key>_repo}}. */
export function referenceRepoPlaceholder(key: string): string {
  return `{{${referenceRepoName(key)}}}`;
}

/** Reference keys named by a value's lowercase {{<key>_repo}} placeholders. */
export function referenceRepoKeysIn(value: string): string[] {
  return [...new Set([...value.matchAll(/{{([^{}]+)_repo}}/g)].map((match) => match[1]))];
}

export function missingMetroPortMessage(slotVars: SlotVars): string {
  if (!slotVars.resourceVars.port?.trim()) {
    return `Slot ${slotVars.slotId} is missing resources.dev-server required by Metro configuration; add the resource manually to the pool with distinct port and metro_port values.`;
  }
  return `Slot ${slotVars.slotId} is missing resources.dev-server.metro_port required by Metro configuration; run farmslot update to migrate the pool.`;
}

// ─── Template placeholder guard ───
// Sinks that render worker-facing text (task files, dispatch prompts) assert
// the raw template's placeholders against the known expansion set and fail
// hard at dispatch, instead of shipping literal {{...}} to an agent.
//
// Deliberately exempt: fixture rendering (renderFixtureTemplate /
// expandFixturePath — overlay paths legitimately keep an unresolved
// {{domain}} so unselected overlays skip quietly) and hook/recycle/dispatch
// command expansion (missing optional resources render empty by design).
// Free-text content values (ticket descriptions, review issue text, CI
// comments) may legitimately contain {{...}} and are inserted, never
// expanded; config-derived values (project vars, slot resources) are
// verified below because they ARE expanded or substituted verbatim.

const PLACEHOLDER_RE = /\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g;

export function collectTemplatePlaceholders(text: string): Set<string> {
  const names = new Set<string>();
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    if (match[1]) names.add(match[1]);
  }
  return names;
}

// Every placeholder name expandTemplate() can substitute for this slot/project.
// Keep in sync with expandTemplateInternal — hooks.test.ts locks the two
// together by expanding a template built from this set.
export function knownTemplatePlaceholders(
  slotVars: SlotVars,
  projectVars?: ProjectVars,
  extraVars?: Record<string, string>,
): Set<string> {
  const addTo = (set: Set<string>, name: string) => {
    set.add(name);
    set.add(name.toUpperCase());
  };
  // A resource value is substituted verbatim, never expanded — one that
  // itself contains {{...}} would smuggle raw tokens to a worker, so its
  // key must not count as known (neither directly nor via the optional-
  // empty pass, which skips keys the resource pass already consumed).
  const dirtyResourceKeys = new Set(
    Object.entries(slotVars.resourceVars)
      .filter(([, value]) => collectPlaceholderTokens(value).size > 0)
      .map(([key]) => key),
  );
  // Names the nested project-var value pass can resolve (it runs without
  // extras and without other project vars — see expandTemplateInternal).
  const nested = new Set<string>();
  for (const key of Object.keys(slotVars.resourceVars)) {
    if (!dirtyResourceKeys.has(key)) addTo(nested, key);
  }
  for (const key of [
    'port',
    'cdp_port',
    'vite_port',
    'simulator',
    'avd',
    'adb_serial',
    'headless',
    'snapshot',
  ]) {
    if (!dirtyResourceKeys.has(key)) addTo(nested, key);
  }
  for (const key of [
    'runtime_dir',
    'artifact_dir',
    'recipe_dir',
    'farmslot_dir',
    'watcher_port',
    'slot_id',
    'session',
    'repo',
    'primary_repo',
    'domain',
  ])
    addTo(nested, key);
  for (const key of Object.keys(projectVars?.projectJson.reference_repos ?? {}))
    addTo(nested, referenceRepoName(key));
  for (const key of Object.keys(slotVars.templateVars ?? {})) addTo(nested, key);

  const known = new Set(nested);
  // Extras are substituted verbatim — same smuggling rule as resources.
  for (const [key, value] of Object.entries(extraVars ?? {})) {
    if (collectPlaceholderTokens(value).size === 0) addTo(known, key);
  }
  // A project var only counts as known when its value fully resolves — run
  // the real nested pass rather than predicting it, so this cannot drift.
  // Otherwise expanding the var would smuggle raw {{...}} past the guard
  // through the value itself.
  for (const [key, rawValue] of Object.entries(projectVars?.projectJson.vars ?? {})) {
    const rendered = expandTemplateInternal(
      String(rawValue),
      slotVars,
      projectVars,
      false,
      extraVars,
    );
    if (collectPlaceholderTokens(rendered).size === 0) addTo(known, key);
  }
  return known;
}

/**
 * Render a template where `reserved` placeholders receive their values only
 * after the hooks pass: their content (reviewer/CI comment text) must never
 * be re-expanded, and a colliding project or resource var must not consume
 * the placeholder first. NUL sentinels are safe — templates are NUL-free text.
 */
export function expandTemplateWithReservedLast(
  template: string,
  slotVars: SlotVars,
  projectVars: ProjectVars | undefined,
  reserved: Record<string, string>,
  extraVars?: Record<string, string>,
): string {
  let masked = template;
  for (const key of Object.keys(reserved)) {
    masked = masked.replaceAll(`{{${key}}}`, literalReplacement(`\u0000${key}\u0000`));
  }
  let expanded = expandTemplate(masked, slotVars, projectVars, extraVars);
  for (const [key, value] of Object.entries(reserved)) {
    expanded = expanded.replaceAll(`\u0000${key}\u0000`, literalReplacement(value));
  }
  return expanded;
}

// ─── expandHook ───
// Reads hooks.<hookName> from project.json, substitutes slot variables.
// Returns empty string if hook not defined.

export function expandHook(
  hookName: string,
  projectJson: RawProjectJson,
  slotVars: SlotVars,
  projectVars?: ProjectVars,
  extraVars?: Record<string, string>,
): string {
  const cmd = projectJson.hooks?.[hookName];
  if (!cmd || typeof cmd !== 'string') return '';
  return expandTemplate(cmd, slotVars, projectVars, extraVars);
}

// ─── expandPlatformField ───
// Reads platforms.<platform>.<field> from project.json, substitutes vars.

export function expandPlatformField(
  field: string,
  projectJson: RawProjectJson,
  slotVars: SlotVars,
  projectVars?: ProjectVars,
): string {
  const platform = slotVars.platform;
  const value = projectJson.platforms?.[platform]?.[field];
  if (!value) return '';
  return expandTemplate(value, slotVars, projectVars);
}

export interface DispatchCommandContext {
  runner?: string;
  model?: string;
  taskFile?: string;
  taskPrompt?: string;
  effort?: string;
  /**
   * Runner safety-tier flags (ADR-023). When the pool's dispatch_cmd template
   * contains `{safety_flags}`, that placeholder is replaced with this string.
   * When the template omits the placeholder, the value is ignored — legacy
   * templates with hardcoded flags keep working unchanged.
   */
  safetyFlags?: string;
  /**
   * Runtime-owned arguments that must follow the selected runner executable.
   * They are attached exactly once, to whichever binary placeholder the
   * template actually uses (`{runner_path}`, the selected runner-specific path,
   * or a bare `{runner}`), so trailing shell commands cannot consume them.
   */
  runnerArgs?: string;
}

/**
 * Quote a value interpolated into a dispatch command when it is not already a
 * bare, shell-inert token. Model ids and effort levels come from operator input
 * and runner CLIs accept nearly any string, so an unquoted value could split
 * into extra argv entries or run a subshell. The allowed set contains no
 * character the shell treats specially, which keeps ordinary ids such as
 * `gpt-5.6-sol-max` readable in logs while neutralizing everything else.
 */
const SHELL_INERT_ARG = /^[A-Za-z0-9._:@/+-]+$/;

export function quoteRunnerArgValue(value: string): string {
  if (SHELL_INERT_ARG.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The slot's configured executable for a runner, or '' to use the runner's own default. */
export function resolveRunnerPath(slotVars: SlotVars, runner?: string): string {
  const normalized = normalizeRunner(runner);
  let runnerPath = '';
  switch (normalized) {
    case 'codex':
      runnerPath = slotVars.codexPath || '';
      break;
    case 'opencode':
      runnerPath = slotVars.opencodePath || '';
      break;
    case 'cursor':
      runnerPath = slotVars.cursorPath || '';
      break;
    case 'grok':
      runnerPath = slotVars.grokPath || '';
      break;
    case 'pi':
      runnerPath = slotVars.piPath || '';
      break;
    case 'antigravity':
      runnerPath = slotVars.antigravityPath || '';
      break;
    case 'claude':
      runnerPath = slotVars.claudePath;
      break;
    default:
      return '';
  }
  return runnerPath;
}

// ─── expandDispatchCmd ───
// Expands runner-aware placeholders in dispatch_cmd.

/**
 * Tracks dispatch_cmd templates that carry a hardcoded --dangerously-* flag
 * but no `{safety_flags}` placeholder, so the operator-migration warning is
 * emitted exactly once per template per gateway process.
 */
const warnedLegacyDispatchTemplates = new Set<string>();
const HARDCODED_DANGEROUS_FLAG = /--dangerously-[a-z-]+/;

export function expandDispatchCmd(
  slotVars: SlotVars,
  context: DispatchCommandContext = {},
): string {
  const template = slotVars.dispatchCmd;
  if (!template) return '';
  let cmd = template;
  const runner = normalizeRunner(context.runner);
  const runnerPath = resolveRunnerPath(slotVars, runner);
  // Runtime args belong to the binary the template actually invokes, and must
  // land on it exactly once. Resolved path placeholders win over a bare
  // `{runner}`, which a template may also use as a plain label.
  const runnerArgsSuffix = context.runnerArgs?.trim() ? ` ${context.runnerArgs.trim()}` : '';
  // Prefer a resolved path, but only when it actually resolves: a pool with no
  // configured path for this runner leaves `{runner_path}` empty, and the args
  // must then follow the bare `{runner}` the template falls back to.
  const argsPlaceholder =
    (
      [
        ['{runner_path}', runnerPath],
        [`{${runner}_path}`, runnerPath],
        ['{runner}', runner],
      ] as const
    ).find(([placeholder, binary]) => template.includes(placeholder) && Boolean(binary))?.[0] ??
    null;
  let runnerArgsAttached = false;
  // Replacement callbacks, not replacement strings: a runner path may contain
  // `$&` or `$'`, which a string pattern would treat as insert tokens.
  const replaceBinary = (source: string, placeholder: string, binary: string): string =>
    source.replaceAll(placeholder, () => {
      if (placeholder !== argsPlaceholder || !binary || !runnerArgsSuffix || runnerArgsAttached) {
        return binary;
      }
      runnerArgsAttached = true;
      return `${binary}${runnerArgsSuffix}`;
    });
  cmd = cmd.replaceAll('{repo}', literalReplacement(slotVars.remoteRepo));
  cmd = replaceBinary(cmd, '{runner}', runner);
  cmd = replaceBinary(cmd, '{runner_path}', runnerPath);
  cmd = cmd.replaceAll(
    '{model}',
    literalReplacement(context.model ? quoteRunnerArgValue(context.model) : (context.model ?? '')),
  );
  cmd = cmd.replaceAll('{task_file}', literalReplacement(context.taskFile ?? ''));
  // Replacement callbacks keep `$`, `$'`, and `$&` in the prompt as literals.
  // String replacement patterns would treat them as JS insert tokens.
  cmd = cmd.replaceAll('{task_prompt}', () => context.taskPrompt ?? '');
  // An unset effort (operator `auto`, or a runner without a default) must drop
  // the whole flag, not leave a bare `--effort` pointing at the next argument.
  if (!context.effort) {
    cmd = cmd.replace(/ ?--effort +\{effort\}/g, '');
  }
  cmd = cmd.replaceAll(
    '{effort}',
    literalReplacement(
      context.effort ? quoteRunnerArgValue(context.effort) : (context.effort ?? ''),
    ),
  );
  cmd = cmd.replaceAll('{safety_flags}', literalReplacement(context.safetyFlags ?? ''));
  for (const [placeholder, owner, fallback] of [
    ['{claude_path}', 'claude', slotVars.claudePath],
    ['{codex_path}', 'codex', slotVars.codexPath],
    ['{opencode_path}', 'opencode', slotVars.opencodePath],
    ['{cursor_path}', 'cursor', slotVars.cursorPath],
    ['{grok_path}', 'grok', slotVars.grokPath],
    ['{pi_path}', 'pi', slotVars.piPath ?? ''],
    ['{antigravity_path}', 'antigravity', slotVars.antigravityPath ?? ''],
  ] as const) {
    cmd = replaceBinary(cmd, placeholder, runner === owner ? runnerPath : fallback);
  }
  cmd = cmd.replaceAll('{adb_serial}', literalReplacement(slotVars.resourceVars.adb_serial ?? ''));

  // Empty placeholders (e.g. `{safety_flags}` for runners with no extra flags)
  // leave behind double spaces. Collapse runs of spaces and tabs so the final
  // command stays readable in logs and tmux. Newlines are preserved.
  cmd = cmd.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+$/gm, '');

  // Operator-migration nudge: hardcoded --dangerously-* flags in a template
  // without {safety_flags} means runtime tier overrides can't remove the flag.
  // Warn once per template so migrations happen, but don't break the dispatch.
  if (
    HARDCODED_DANGEROUS_FLAG.test(template) &&
    !template.includes('{safety_flags}') &&
    !warnedLegacyDispatchTemplates.has(template)
  ) {
    warnedLegacyDispatchTemplates.add(template);
    console.warn(
      `[dispatch] pool template for ${slotVars.machine} hardcodes a --dangerously-* flag ` +
        `but omits the {safety_flags} placeholder; runtime safety-tier overrides will not apply. ` +
        `Replace the hardcoded flag with {safety_flags} to opt in.`,
    );
  }

  return cmd;
}

// ─── expandRecycleCmd ───

export function expandRecycleCmd(slotVars: SlotVars): string {
  let cmd = slotVars.recycleCmd;
  if (!cmd) return '';
  cmd = cmd.replaceAll('{repo}', literalReplacement(slotVars.remoteRepo));
  cmd = cmd.replaceAll('{adb_serial}', literalReplacement(slotVars.resourceVars.adb_serial ?? ''));
  return cmd;
}

// ─── renderFixtureTemplate ───
// Reads a fixture template file, substitutes all slot variables, returns rendered content.

export async function renderFixtureTemplate(
  srcPath: string,
  slotVars: SlotVars,
  projectVars?: ProjectVars,
  extraVars?: Record<string, string>,
): Promise<string> {
  const content = await readFile(srcPath, 'utf-8');
  return expandTemplate(
    content,
    slotVars,
    projectVars,
    fixtureTemplateVars(slotVars, projectVars, extraVars),
  );
}

/**
 * Fixture extras: the gateway supplies the slot's selected node-support bundle
 * as node_support_dir; a direct caller renders farmslot_dir, as sync-fixtures.sh does.
 */
export function fixtureTemplateVars(
  slotVars: SlotVars,
  projectVars?: ProjectVars,
  extraVars?: Record<string, string>,
): Record<string, string> {
  return {
    node_support_dir: expandTemplate('{{farmslot_dir}}', slotVars, projectVars),
    ...extraVars,
  };
}
