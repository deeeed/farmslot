import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type RoadmapDeliverySummary,
  roadmapDeliveryView,
  type RoadmapItem,
} from '@farmslot/protocol';

import {
  adoptRoadmapListResult,
  resolveSelectedRoadmapItem,
  type RoadmapListAdoptionEffects,
  type RoadmapListAdoptionState,
} from './roadmap-panel/selection-model.js';

test('a current observation rebinds editor and detail when selection leaves the outcome filter', () => {
  const rows = [
    { id: 'first', title: 'First', fileHash: 'first-hash' },
    { id: 'second', title: 'Second', fileHash: 'second-hash' },
  ] as RoadmapItem[];
  const summaries: RoadmapDeliverySummary[] = [
    { roadmapItemId: 'first', status: 'delivered' } as RoadmapDeliverySummary,
    { roadmapItemId: 'second', status: 'active' } as RoadmapDeliverySummary,
  ];
  const state: RoadmapListAdoptionState = {
    items: null,
    _selectedId: 'first',
    _allItems: rows,
    _deliverySummaries: [],
    _listQuery: { ready: true },
    _selectionGeneration: 0,
    _editHash: 'first-hash',
    _editorMode: 'view',
    _deliveredExpanded: false,
  };
  const visibleItems = () =>
    roadmapDeliveryView(state._allItems, state._deliverySummaries, 'undelivered').items;

  let editor: RoadmapItem | null = rows[0]!;
  let detailId = 'first';
  let urlWrites = 0;
  let editorWrites = 0;
  const effects: RoadmapListAdoptionEffects = {
    getVisibleItems: visibleItems,
    syncEditor: (item) => {
      editorWrites++;
      editor = item;
      state._selectedId = item?.id ?? '';
      state._editHash = item?.fileHash ?? '';
      if (item) detailId = item.id;
    },
    syncDeliveryDetail: (id) => {
      detailId = id;
    },
    writeUrlState: () => {
      urlWrites++;
    },
    loadDeliveredDetails: () => {},
  };

  adoptRoadmapListResult(state, { items: rows, delivery: summaries }, effects);
  assert.equal(resolveSelectedRoadmapItem(state, visibleItems())?.id, 'second');
  assert.equal(editor?.title, 'Second');
  assert.equal(editor?.fileHash, 'second-hash');
  assert.equal(detailId, 'second');
  assert.equal(urlWrites, 1);

  adoptRoadmapListResult(state, { items: rows, delivery: summaries }, effects);
  assert.equal(editorWrites, 1, 'a retained selection keeps its existing editor');

  state._editorMode = 'edit';
  adoptRoadmapListResult(
    state,
    {
      items: rows.map((item) =>
        item.id === 'second' ? { ...item, fileHash: 'external-change' } : item,
      ),
      delivery: summaries,
    },
    effects,
  );
  assert.equal(editorWrites, 1, 'a current observation cannot overwrite an open draft');
  assert.equal(editor?.fileHash, 'second-hash', 'the draft keeps its conditional-save base');

  state._listQuery = { ready: false };
  adoptRoadmapListResult(state, { items: [], delivery: [] }, effects);
  assert.equal(state._selectedId, 'second', 'an incomplete read cannot retire selection');
  assert.equal(editorWrites, 1, 'an incomplete read cannot clear the editor');
  assert.equal(editor?.fileHash, 'second-hash');
});
