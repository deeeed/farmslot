/**
 * Which input takes a field's recordings. Two can show the same field at once, such as a criterion
 * inline and in the report that covers it. The one shown or dictated into last takes the text.
 */
export class FieldViews {
  private readonly views = new Map<string, object[]>();
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  current(field: string): object | undefined {
    return this.views.get(field)?.at(-1);
  }

  /** Puts `view` in front of the others of its field. */
  show(field: string, view: object): void {
    this.set(field, [...this.others(field, view), view]);
  }

  hide(field: string, view: object): void {
    this.set(field, this.others(field, view));
  }

  private others(field: string, view: object): object[] {
    return (this.views.get(field) ?? []).filter((other) => other !== view);
  }

  private set(field: string, views: object[]): void {
    if (views.length) this.views.set(field, views);
    else this.views.delete(field);
    for (const listener of this.listeners) listener();
  }
}

export const fieldViews = new FieldViews();
