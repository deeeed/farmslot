// Tags of a stored dataset or case: pills that filter the list they are in, and the form that edits
// them. Operator-only, like provenance: no launch request carries them.
import { html, nothing } from 'lit';
import { keyed } from 'lit/directives/keyed.js';

import {
  EVAL_DATASET_VIEW,
  EVAL_FILTER_VIEW,
  type EvalDatasetCase,
  type EvalDatasetCaseUpsertParams,
  type EvalDatasetCaseUpsertResult,
  type EvalDatasetManifest,
  type EvalDatasetUpdateParams,
  type EvalDatasetUpdateResult,
  Methods,
  type ViewStateContext,
} from '@farmslot/protocol';

import '../runs/run-tag-editor.js';

import { gateway } from '../../gateway-client.js';

import { evalStoredCaseFields } from './eval-import-model.js';

interface EvalTagsOptions {
  /** The record they belong to: a draft never moves to the next one shown in the same place. */
  owner: string;
  tags: readonly string[] | undefined;
  /** Holds the filters of the list the record is in. */
  view: ViewStateContext;
  /** Toggles the filter when omitted. */
  pick?: (tag: string) => void;
  /** Omitted where tags are only shown. */
  save?: (tags: string[]) => Promise<void>;
}

function renderEvalTags({ owner, tags = [], view, pick, save }: EvalTagsOptions) {
  if (!tags.length && !save) return nothing;
  const active = view.get(EVAL_FILTER_VIEW.tag);
  const toggle = (tag: string) =>
    view.set(EVAL_FILTER_VIEW.tag, tag === active ? '' : tag, 'replace');
  return keyed(
    owner,
    html`<run-tag-editor
      bare
      data-testid="eval-tags"
      data-owner=${owner}
      .tags=${tags}
      .activeTag=${active}
      .filterTag=${pick ?? toggle}
      .saveTags=${save}
    ></run-tag-editor>`,
  );
}

/** The tags of the open page: of each dataset, and of the cases of the open one. */
export class EvalDatasetTags {
  constructor(
    private readonly view: ViewStateContext,
    /** The filters of the dataset list, which are not in the link while a dataset is open. */
    private readonly listView: () => ViewStateContext,
    private readonly reread: () => Promise<void>,
  ) {}

  dataset({ datasetId, tags }: Pick<EvalDatasetManifest, 'datasetId' | 'tags'>) {
    return renderEvalTags({
      owner: datasetId,
      tags,
      view: this.listView(),
      save: async (next) => {
        const params: EvalDatasetUpdateParams = { datasetId, tags: next };
        await gateway.request<EvalDatasetUpdateResult>(Methods.EVAL_DATASET_UPDATE, params);
        await this.reread();
      },
    });
  }

  /** A row of the matrix only shows and filters. */
  row({ caseId, tags }: EvalDatasetCase) {
    return renderEvalTags({ owner: caseId, tags, view: this.view });
  }

  case(datasetId: string, entry: EvalDatasetCase) {
    return renderEvalTags({
      owner: entry.caseId,
      tags: entry.tags,
      view: this.view,
      // The detail lists nothing to filter, so a pill goes back to the cases that share it.
      pick: (tag) =>
        this.view.update((values) => {
          values.set(EVAL_DATASET_VIEW.caseId, '');
          values.set(EVAL_FILTER_VIEW.tag, tag);
        }),
      save: async (next) => {
        const params: EvalDatasetCaseUpsertParams = {
          datasetId,
          case: evalStoredCaseFields(entry),
          tags: next,
        };
        await gateway.request<EvalDatasetCaseUpsertResult>(
          Methods.EVAL_DATASET_CASE_UPSERT,
          params,
        );
        await this.reread();
      },
    });
  }
}
