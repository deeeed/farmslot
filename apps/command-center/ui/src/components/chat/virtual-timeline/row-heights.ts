/** Height of a row kind nothing has measured yet. */
const DEFAULT_ROW_PX = 72;

/**
 * Heights of every timeline row: measured ones by key, the rest estimated from the average of
 * their kind. A Fenwick tree keeps offsets and lookups at O(log n) while rows are measured.
 */
export class RowHeights {
  private readonly measured = new Map<string, number>();
  private readonly averages = new Map<string, { sum: number; count: number }>();
  private keys: readonly string[] = [];
  private kinds: readonly string[] = [];
  private indexes = new Map<string, number>();
  private values: number[] = [];
  private tree: number[] = [0];

  get count(): number {
    return this.keys.length;
  }

  get total(): number {
    return this.offset(this.count);
  }

  clear(): void {
    this.measured.clear();
    this.averages.clear();
    this.setRows([], []);
  }

  setRows(keys: readonly string[], kinds: readonly string[]): void {
    this.keys = keys;
    this.kinds = kinds;
    this.indexes = new Map(keys.map((key, index) => [key, index]));
    this.values = keys.map((key, index) => this.measured.get(key) ?? this.estimate(kinds[index]!));
    this.tree = [0, ...this.values];
    for (let node = 1; node <= this.count; node += 1) {
      const parent = node + (node & -node);
      if (parent <= this.count) this.tree[parent]! += this.tree[node]!;
    }
  }

  key(index: number): string | undefined {
    return this.keys[index];
  }

  indexOf(key: string): number | undefined {
    return this.indexes.get(key);
  }

  /** Records a rendered height. */
  measure(key: string, height: number): void {
    const index = this.indexes.get(key);
    if (index === undefined) return;
    const kind = this.kinds[index]!;
    const average = this.averages.get(kind) ?? { sum: 0, count: 0 };
    const previous = this.measured.get(key);
    average.sum += height - (previous ?? 0);
    if (previous === undefined) average.count += 1;
    this.averages.set(kind, average);
    this.measured.set(key, height);
    const delta = height - this.values[index]!;
    if (!delta) return;
    this.values[index] = height;
    for (let node = index + 1; node <= this.count; node += node & -node) this.tree[node]! += delta;
  }

  /** Pixels above row `index`; the count gives the height of all rows. */
  offset(index: number): number {
    let sum = 0;
    for (let node = index; node > 0; node -= node & -node) sum += this.tree[node]!;
    return sum;
  }

  /** The row `px` falls in, held to the first and last one. */
  indexAt(px: number): number {
    let node = 0;
    let left = px;
    for (let step = 2 ** Math.floor(Math.log2(Math.max(1, this.count))); step >= 1; step /= 2) {
      const next = node + step;
      if (next <= this.count && this.tree[next]! <= left) {
        node = next;
        left -= this.tree[next]!;
      }
    }
    return Math.max(0, Math.min(node, this.count - 1));
  }

  private estimate(kind: string): number {
    const average = this.averages.get(kind);
    return average?.count ? average.sum / average.count : DEFAULT_ROW_PX;
  }
}
