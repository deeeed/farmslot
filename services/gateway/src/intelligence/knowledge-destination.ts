import {
  isValidKnowledgeRelativePath,
  isValidKnowledgeRepo,
  type KnowledgeDestination,
  libraryAppliesToDomain,
  normalizeKnowledgeDomain,
  parseKnowledgeDestinationConfig,
} from '@farmslot/protocol';
import { loadProjectVars } from '@farmslot/slot-config';

const DEFAULT_LIBRARY_ANTIPATTERNS_PATH = 'review/antipatterns.md';

export interface ProjectKnowledgeLibraryEntry {
  name?: unknown;
  domains?: unknown;
  repo?: unknown;
  knowledge_path?: unknown;
}

export interface ProjectKnowledgeConfig {
  vars?: { knowledge_destination?: unknown; knowledge_clients?: unknown };
  default_domain?: unknown;
  recipe?: {
    domain?: unknown;
    libraries?: ProjectKnowledgeLibraryEntry[];
  };
  static_review?: {
    domain?: unknown;
    support?: { libraries?: Array<{ name?: unknown }> };
  };
  reference_repos?: Record<string, { repo_url?: unknown }>;
}

export interface KnowledgeDestinationOptions {
  domain?: string | null;
}

/** `vars.knowledge_clients`: which client each evidence repo belongs to, when the project says. */
function knowledgeClients(projectJson: ProjectKnowledgeConfig): Record<string, string> | undefined {
  const raw = projectJson.vars?.knowledge_clients;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const clients = Object.fromEntries(
    Object.entries(raw).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(entry[1]),
    ),
  );
  return Object.keys(clients).length ? clients : undefined;
}

function resolveLibraryRepo(
  lib: ProjectKnowledgeLibraryEntry,
  referenceRepos: ProjectKnowledgeConfig['reference_repos'],
): { status: 'ok'; repo: string } | { status: 'malformed' } | { status: 'missing' } {
  if (lib.repo !== undefined) {
    return isValidKnowledgeRepo(lib.repo)
      ? { status: 'ok', repo: lib.repo.trim() }
      : { status: 'malformed' };
  }
  const libName = typeof lib.name === 'string' ? lib.name.trim() : '';
  const refRepo = libName ? referenceRepos?.[`${libName}_library`]?.repo_url : undefined;
  return isValidKnowledgeRepo(refRepo)
    ? { status: 'ok', repo: refRepo.trim() }
    : { status: 'missing' };
}

function libraryMatchesScope(
  lib: ProjectKnowledgeLibraryEntry,
  activeDomain: string | undefined,
  scopedOnly: boolean,
): boolean {
  const rawDomains = Array.isArray(lib.domains) ? lib.domains : null;
  const hasScopedDomains = rawDomains !== null && rawDomains.length > 0;
  if (scopedOnly) {
    if (!hasScopedDomains || !activeDomain) return false;
    const domains = rawDomains.filter((entry): entry is string => typeof entry === 'string');
    return libraryAppliesToDomain({ domains }, activeDomain);
  }
  return !hasScopedDomains && (lib.domains === undefined || rawDomains !== null);
}

function resolveRecipeLibraryDestination(
  projectJson: ProjectKnowledgeConfig,
  activeDomain: string | undefined,
  scopedOnly: boolean,
  clients: Record<string, string> | undefined,
): { kind: 'found'; destination: KnowledgeDestination } | { kind: 'malformed' } | { kind: 'none' } {
  const libraries = projectJson.recipe?.libraries;
  if (!Array.isArray(libraries)) return { kind: 'none' };

  for (const lib of libraries) {
    if (!lib || typeof lib !== 'object' || Array.isArray(lib)) continue;
    if (!libraryMatchesScope(lib, activeDomain, scopedOnly)) continue;

    if (lib.knowledge_path === undefined) continue;
    if (!isValidKnowledgeRelativePath(lib.knowledge_path)) return { kind: 'malformed' };

    const repo = resolveLibraryRepo(lib, projectJson.reference_repos);
    if (repo.status === 'malformed') return { kind: 'malformed' };
    if (repo.status === 'missing') continue;

    const libName = typeof lib.name === 'string' && lib.name.trim() ? lib.name.trim() : undefined;
    return {
      kind: 'found',
      destination: {
        repo: repo.repo,
        path: lib.knowledge_path.trim(),
        ...(libName ? { library: libName } : {}),
        ...(scopedOnly && activeDomain ? { domain: activeDomain } : {}),
        source: 'recipe_library',
        ...(clients ? { clients } : {}),
      },
    };
  }
  return { kind: 'none' };
}

function staticReviewDestination(
  projectJson: ProjectKnowledgeConfig,
  activeDomain: string | undefined,
  clients: Record<string, string> | undefined,
): KnowledgeDestination | null {
  const reviewDomain =
    typeof projectJson.static_review?.domain === 'string'
      ? normalizeKnowledgeDomain(projectJson.static_review.domain)
      : undefined;
  if (reviewDomain && activeDomain && reviewDomain !== activeDomain) return null;

  const library = projectJson.static_review?.support?.libraries?.[0]?.name;
  if (typeof library !== 'string' || !library.trim()) return null;
  const libName = library.trim();

  const matchingRecipeLib = (projectJson.recipe?.libraries ?? []).find(
    (entry) =>
      entry &&
      typeof entry === 'object' &&
      typeof entry.name === 'string' &&
      entry.name.trim() === libName,
  );
  if (
    matchingRecipeLib &&
    Array.isArray(matchingRecipeLib.domains) &&
    matchingRecipeLib.domains.length > 0
  ) {
    const domains = matchingRecipeLib.domains.filter(
      (entry): entry is string => typeof entry === 'string',
    );
    if (!libraryAppliesToDomain({ domains }, activeDomain)) return null;
  }

  const repo = projectJson.reference_repos?.[`${libName}_library`]?.repo_url;
  if (!isValidKnowledgeRepo(repo)) return null;
  return {
    repo: repo.trim(),
    path: DEFAULT_LIBRARY_ANTIPATTERNS_PATH,
    library: libName,
    source: 'static_review',
    ...(clients ? { clients } : {}),
  };
}

/**
 * Resolve the canonical knowledge destination from project configuration (never guessed).
 *
 * Precedence for an active domain (normalized trim + lowercase):
 * 1. Explicit `vars.knowledge_destination.by_domain[domain]`
 * 2. Matching domain-scoped `recipe.libraries[]` entry with valid `knowledge_path` and `repo`
 * 3. Explicit flat `vars.knowledge_destination` or `vars.knowledge_destination.default`
 * 4. Unscoped `recipe.libraries[]` entry with valid `knowledge_path` and `repo`
 * 5. Legacy `static_review.support.libraries[0]` + `reference_repos.<name>_library.repo_url`
 *    (skipped when `vars.knowledge_destination` explicitly configures `by_domain` without `default`,
 *    or when the library/static_review is scoped to a different domain)
 * 6. `null` — caller holds the entry visibly instead of leaking across domains.
 */
export function knowledgeDestinationFromConfig(
  projectJson: ProjectKnowledgeConfig,
  options?: KnowledgeDestinationOptions,
): KnowledgeDestination | null {
  const clients = knowledgeClients(projectJson);
  const activeDomain =
    normalizeKnowledgeDomain(options?.domain) ??
    normalizeKnowledgeDomain(
      typeof projectJson.recipe?.domain === 'string' ? projectJson.recipe.domain : undefined,
    ) ??
    normalizeKnowledgeDomain(
      typeof projectJson.default_domain === 'string' ? projectJson.default_domain : undefined,
    );

  const parsedVars = parseKnowledgeDestinationConfig(projectJson.vars?.knowledge_destination);
  if (parsedVars.kind === 'malformed') return null;

  if (parsedVars.kind === 'domain-map' && activeDomain) {
    const mapped = Object.hasOwn(parsedVars.byDomain, activeDomain)
      ? parsedVars.byDomain[activeDomain]
      : undefined;
    if (mapped) {
      return {
        repo: mapped.repo,
        path: mapped.path,
        domain: activeDomain,
        source: 'vars.knowledge_destination',
        ...(clients ? { clients } : {}),
      };
    }
  }

  const scopedLibrary = resolveRecipeLibraryDestination(projectJson, activeDomain, true, clients);
  if (scopedLibrary.kind === 'malformed') return null;
  if (scopedLibrary.kind === 'found') return scopedLibrary.destination;

  if (parsedVars.kind === 'flat') {
    return {
      repo: parsedVars.entry.repo,
      path: parsedVars.entry.path,
      source: 'vars.knowledge_destination',
      ...(clients ? { clients } : {}),
    };
  }
  if (parsedVars.kind === 'domain-map' && parsedVars.default) {
    return {
      repo: parsedVars.default.repo,
      path: parsedVars.default.path,
      source: 'vars.knowledge_destination',
      ...(clients ? { clients } : {}),
    };
  }

  const unscopedLibrary = resolveRecipeLibraryDestination(
    projectJson,
    activeDomain,
    false,
    clients,
  );
  if (unscopedLibrary.kind === 'malformed') return null;
  if (unscopedLibrary.kind === 'found') return unscopedLibrary.destination;

  if (parsedVars.kind === 'domain-map') return null;
  return staticReviewDestination(projectJson, activeDomain, clients);
}

export async function resolveKnowledgeDestination(
  project: string,
  options?: KnowledgeDestinationOptions,
): Promise<KnowledgeDestination | null> {
  try {
    const vars = await loadProjectVars(project);
    return knowledgeDestinationFromConfig(vars.projectJson as ProjectKnowledgeConfig, options);
  } catch (err) {
    console.warn(
      `[learnings-router] loadProjectVars(${project}) failed: ${(err as Error).message}`,
    );
    return null;
  }
}
