import {
  isRunInventoryView,
  normalizeViewAliasRoute,
  normalizeViewRoutePath,
} from '@farmslot/protocol/surfaces/view-links';

/** The Sessions run inventory (`#sessions?kind=run`) carrying `params`. */
export function runInventoryHash(params: URLSearchParams = new URLSearchParams()): string {
  const next = new URLSearchParams({ kind: 'run' });
  for (const [key, value] of params) if (key !== 'kind') next.append(key, value);
  return `#sessions?${next}`;
}

/** The run inventory narrowed to one family. */
export function runFamilyHash(familyId: string): string {
  return runInventoryHash(new URLSearchParams({ family: familyId }));
}

/** Whether a hash opens the run inventory, including through the `#runs` alias. */
export function isRunInventoryHash(hash: string = location.hash): boolean {
  const [path = '', query = ''] = normalizeViewAliasRoute(hash).replace(/^#/, '').split('?');
  return (
    normalizeViewRoutePath(path) === 'terminal' && isRunInventoryView(new URLSearchParams(query))
  );
}
