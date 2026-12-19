import { isChapterModel } from '@farmslot/protocol';

import type { ReviewDispatchCatalog } from './types.js';
import { ReviewDispatchViewModel } from './view-model.js';

/** The gateway calls a chapter model itself, so the pickers get one fixed entry and no efforts. */
const GATEWAY = 'gateway';

function catalog(fallback: string | null): ReviewDispatchCatalog {
  return {
    runners: [
      {
        id: GATEWAY,
        models: [],
        defaultModel: fallback,
        efforts: [],
        defaultEffort: null,
        allowCustomModels: true,
      },
    ],
  };
}

/** The chapter title model as a choice the shared pickers render; they show only its model. */
export class ChapterModelChoice {
  readonly picker = new ReviewDispatchViewModel({
    context: { allowedActions: ['configure'], catalog: catalog(null) },
  });
  private saved: string | null = null;
  private fallback: string | null = null;

  /** Shows the saved model, keeping an edit in progress until the saved one changes. */
  show(saved: string | null, fallback: string | null): void {
    if (fallback !== this.fallback) {
      this.fallback = fallback;
      this.picker.setCatalog(catalog(fallback));
    }
    if (saved === this.saved) return;
    this.saved = saved;
    this.picker.setModel(this.picker.rows[0]!.id, saved);
  }

  /** The chosen `provider/model`; null is the default. */
  get model(): string | null {
    return this.picker.selection?.model ?? null;
  }
  get changed(): boolean {
    return this.model !== this.saved;
  }
  get error(): string {
    return this.model === null || isChapterModel(this.model)
      ? ''
      : 'Write the model as provider/model.';
  }
}
