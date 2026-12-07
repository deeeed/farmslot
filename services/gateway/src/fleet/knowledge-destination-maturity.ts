import {
  isValidKnowledgeRelativePath,
  isValidKnowledgeRepo,
  parseKnowledgeDestinationConfig,
} from '@farmslot/protocol';

export interface KnowledgeDestinationMaturityResult {
  configured: boolean;
  malformed: boolean;
  presentLabel?: string;
  summary?: string;
  malformedLabel?: string;
}

interface RawKnowledgeProjectLike {
  vars?: unknown;
  recipe?: unknown;
  reference_repos?: unknown;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Strip embedded URL credentials (e.g. `https://user:token@host/org/repo`) before exposing or caching. */
export function sanitizeRepoIdentity(repo: string): string {
  const trimmed = repo.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      parsed.username = '';
      parsed.password = '';
      return parsed.toString();
    } catch {
      return trimmed.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, '$1');
    }
  }
  return trimmed;
}

interface ValidLibraryKnowledgeDestination {
  name: string;
  repo: string;
  path: string;
}

function inspectRecipeLibraryKnowledgeDestinations(raw: RawKnowledgeProjectLike | null): {
  valid: ValidLibraryKnowledgeDestination[];
  malformed: boolean;
} {
  const recipe = isPlainRecord(raw?.recipe) ? raw.recipe : undefined;
  const libraries = Array.isArray(recipe?.libraries) ? recipe.libraries : [];
  const referenceRepos = isPlainRecord(raw?.reference_repos) ? raw.reference_repos : undefined;

  const valid: ValidLibraryKnowledgeDestination[] = [];
  let malformed = false;

  for (const entry of libraries) {
    if (!isPlainRecord(entry)) continue;
    if (entry.knowledge_path === undefined) continue;

    if (!isValidKnowledgeRelativePath(entry.knowledge_path)) {
      malformed = true;
      continue;
    }

    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : '';
    let resolvedRepo: string | undefined;
    if (entry.repo !== undefined) {
      if (!isValidKnowledgeRepo(entry.repo)) {
        malformed = true;
        continue;
      }
      resolvedRepo = entry.repo.trim();
    } else if (name && referenceRepos) {
      const refEntry = referenceRepos[`${name}_library`];
      if (isPlainRecord(refEntry) && isValidKnowledgeRepo(refEntry.repo_url)) {
        resolvedRepo = refEntry.repo_url.trim();
      }
    }

    if (!resolvedRepo) {
      malformed = true;
      continue;
    }

    valid.push({
      name: name || 'library',
      repo: resolvedRepo,
      path: entry.knowledge_path.trim(),
    });
  }

  return { valid, malformed };
}

/**
 * Inspect L5 learnings knowledge destination configuration across all supported forms:
 * 1. Flat `vars.knowledge_destination: { repo, path }`
 * 2. Domain-aware `vars.knowledge_destination: { by_domain, default? }`
 * 3. Domain library `recipe.libraries[].knowledge_path` (with non-empty `repo`)
 *
 * Malformed entries in either `vars.knowledge_destination` or `recipe.libraries[].knowledge_path`
 * are explicitly flagged so typos never pass L5 silently.
 */
export function inspectKnowledgeDestinationMaturity(
  raw: RawKnowledgeProjectLike | null,
): KnowledgeDestinationMaturityResult {
  const rawKnowledgeDest = isPlainRecord(raw?.vars) ? raw.vars.knowledge_destination : undefined;
  const parsedVars = parseKnowledgeDestinationConfig(rawKnowledgeDest);
  if (parsedVars.kind === 'malformed') {
    return {
      configured: false,
      malformed: true,
      malformedLabel: 'valid vars.knowledge_destination ({ repo, path } or { by_domain, default })',
    };
  }

  const libraryCheck = inspectRecipeLibraryKnowledgeDestinations(raw);
  if (libraryCheck.malformed) {
    return {
      configured: false,
      malformed: true,
      malformedLabel:
        'valid recipe.libraries[].knowledge_path (non-empty repo and safe relative path)',
    };
  }

  if (parsedVars.kind === 'flat') {
    const summary = `${sanitizeRepoIdentity(parsedVars.entry.repo)}:${parsedVars.entry.path}`;
    return {
      configured: true,
      malformed: false,
      presentLabel: `vars.knowledge_destination (${summary})`,
      summary,
    };
  }

  if (parsedVars.kind === 'domain-map') {
    const domains = Object.keys(parsedVars.byDomain).sort();
    let summary: string;
    if (domains.length > 0 && parsedVars.default) {
      const domainLabel = `${domains.length} ${domains.length === 1 ? 'domain' : 'domains'} (${domains.join(', ')})`;
      summary = `${domainLabel} + default (${sanitizeRepoIdentity(parsedVars.default.repo)}:${parsedVars.default.path})`;
    } else if (domains.length === 1) {
      const domain = domains[0]!;
      const entry = parsedVars.byDomain[domain]!;
      summary = `${domain} -> ${sanitizeRepoIdentity(entry.repo)}:${entry.path}`;
    } else if (domains.length > 1) {
      summary = `${domains.length} domains (${domains.join(', ')})`;
    } else {
      summary = `default (${sanitizeRepoIdentity(parsedVars.default!.repo)}:${parsedVars.default!.path})`;
    }
    return {
      configured: true,
      malformed: false,
      presentLabel: `vars.knowledge_destination (${summary})`,
      summary,
    };
  }

  if (libraryCheck.valid.length > 0) {
    const summary =
      libraryCheck.valid.length === 1
        ? `${libraryCheck.valid[0]!.name} -> ${sanitizeRepoIdentity(libraryCheck.valid[0]!.repo)}:${libraryCheck.valid[0]!.path}`
        : `recipe.libraries (${libraryCheck.valid.length} libraries)`;
    return {
      configured: true,
      malformed: false,
      presentLabel: libraryCheck.valid.length === 1 ? `recipe.libraries (${summary})` : summary,
      summary,
    };
  }

  return { configured: false, malformed: false };
}
