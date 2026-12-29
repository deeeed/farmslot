// The search and filters of the datasets list while one dataset is open. The link then holds the
// filters of that dataset's cases, under the same fields, so the list keeps its own here.
import {
  createViewStateContext,
  EVAL_FILTER_VIEW,
  type ViewStateContext,
  type ViewStateField,
  type ViewStateValues,
} from '@farmslot/protocol';

export class DatasetListFilters {
  private params = new URLSearchParams();
  readonly view: ViewStateContext;

  constructor(changed: () => void) {
    this.view = createViewStateContext({
      read: () => this.params,
      write: (params) => {
        this.params = params;
        changed();
      },
      // Only its owner renders this, and `changed` tells it.
      subscribe: () => () => {},
    });
  }

  /** Takes over the filters in the link, before they start to mean the cases of a dataset. */
  hold(link: ViewStateContext): void {
    this.view.update((values) => copyFilters(link, values));
  }

  /** Puts the filters back into a link that shows the list alone again. */
  release(values: ViewStateValues): void {
    copyFilters(this.view, values);
  }
}

function copyFilters(from: Pick<ViewStateValues, 'get'>, to: Pick<ViewStateValues, 'set'>): void {
  const copy = <T>(field: ViewStateField<T>) => to.set(field, from.get(field));
  copy(EVAL_FILTER_VIEW.search);
  copy(EVAL_FILTER_VIEW.status);
  copy(EVAL_FILTER_VIEW.arm);
  copy(EVAL_FILTER_VIEW.project);
  copy(EVAL_FILTER_VIEW.model);
  copy(EVAL_FILTER_VIEW.profile);
  copy(EVAL_FILTER_VIEW.split);
  copy(EVAL_FILTER_VIEW.tag);
  copy(EVAL_FILTER_VIEW.coverage);
}
