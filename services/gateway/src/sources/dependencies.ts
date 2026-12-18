import { assertSourceEntry, isRecord, type SourceEntryRef } from '@farmslot/protocol';

/** Pure data dependency discovery. No import, provider execution or install step. */
export function sourceDependencies(value: unknown): SourceEntryRef[] {
  const result: SourceEntryRef[] = [];
  const visit = (item: unknown): void => {
    if (Array.isArray(item)) item.forEach(visit);
    else if (isRecord(item)) {
      if ('sourceId' in item) {
        assertSourceEntry(item);
        result.push(item);
      } else Object.values(item).forEach(visit);
    } else if (typeof item === 'string') {
      for (const match of item.matchAll(/\{\{source:([a-zA-Z0-9._-]+)\}\}/g))
        result.push({ sourceId: match[1], entry: '.' });
    }
  };
  visit(value);
  return [...new Map(result.map((entry) => [`${entry.sourceId}/${entry.entry}`, entry])).values()];
}
