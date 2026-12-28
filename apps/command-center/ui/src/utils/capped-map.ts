// Keep this module free of imports: the Mermaid render frame bundles it on its own.

/** Sets `key`, first dropping the oldest entry when `map` already holds `limit` keys. */
export function putCapped<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (!map.has(key) && map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}
