import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildManualWhatsNewPayload,
  evaluateWhatsNewPrompt,
  extractOtaReleaseNotes,
  formatIsoDate,
  formatShortUpdateId,
  type OtaReleaseNoteItem,
  parseStoredOtaItemIds,
  type ReleaseNotesPayload,
  type WhatsNewRuntimeContext,
} from './release-notes';

const NATIVE_015: ReleaseNotesPayload = {
  version: '0.15.0',
  date: '2026-12-03',
  items: ['Native highlight A', 'Native highlight B'],
};

const OTA_ITEM_1: OtaReleaseNoteItem = {
  id: 'feat-clipboard-artifacts.md:1111aaaa',
  text: 'Clipboard artifact cards with sandboxed HTML viewer.',
};

const OTA_ITEM_2: OtaReleaseNoteItem = {
  id: 'feat-unified-slot.md:2222bbbb',
  text: 'Unified slot view with collapsible HUD and inspector sheet.',
};

const OTA_ITEM_3: OtaReleaseNoteItem = {
  id: 'feat-ota-whats-new.md:3333cccc',
  text: 'Automatic delta-aware What’s New modal on OTA updates.',
};

test('embedded launch shows native release notes on first install and version bump only', () => {
  const firstInstall = evaluateWhatsNewPrompt(
    { seenVersion: null, seenUpdateId: null, seenOtaItemIds: [], lastOtaItemIds: [] },
    {
      appVersion: '0.15.0',
      isEmbeddedLaunch: true,
      currentUpdateId: null,
      otaReleaseNotes: [OTA_ITEM_1],
      nativeReleaseNotes: NATIVE_015,
    },
  );
  assert.equal(firstInstall.action, 'show');
  assert.equal(firstInstall.payload.kind, 'native');
  assert.equal(firstInstall.payload.kicker, "What's new");
  assert.equal(firstInstall.payload.version, '0.15.0');
  assert.equal(firstInstall.payload.date, '2026-12-03');
  assert.equal(firstInstall.payload.updateId, null);
  assert.deepEqual(firstInstall.payload.items, NATIVE_015.items);
  assert.deepEqual(firstInstall.onDismissState, {
    seenVersion: '0.15.0',
    seenUpdateId: null,
    seenOtaItemIds: [],
    lastOtaItemIds: [],
  });

  const versionBump = evaluateWhatsNewPrompt(
    {
      seenVersion: '0.14.0',
      seenUpdateId: 'old-ota-id',
      seenOtaItemIds: [OTA_ITEM_1.id],
      lastOtaItemIds: [],
    },
    {
      appVersion: '0.15.0',
      isEmbeddedLaunch: true,
      currentUpdateId: null,
      otaReleaseNotes: [],
      nativeReleaseNotes: NATIVE_015,
    },
  );
  assert.equal(versionBump.action, 'show');
  assert.equal(versionBump.payload.kind, 'native');
  assert.equal(versionBump.onDismissState.seenVersion, '0.15.0');
  assert.equal(versionBump.onDismissState.seenUpdateId, 'old-ota-id');

  const alreadySeen = evaluateWhatsNewPrompt(
    { seenVersion: '0.15.0', seenUpdateId: null, seenOtaItemIds: [], lastOtaItemIds: [] },
    {
      appVersion: '0.15.0',
      isEmbeddedLaunch: true,
      currentUpdateId: null,
      otaReleaseNotes: [OTA_ITEM_1],
      nativeReleaseNotes: NATIVE_015,
    },
  );
  assert.deepEqual(alreadySeen, { action: 'none' });
});

test('OTA launch #1 shows unseen OTA bullets and OTA launch #2 shows only the delta', () => {
  const ota1 = evaluateWhatsNewPrompt(
    { seenVersion: '0.15.0', seenUpdateId: null, seenOtaItemIds: [], lastOtaItemIds: [] },
    {
      appVersion: '0.15.0',
      isEmbeddedLaunch: false,
      currentUpdateId: 'a1b2c3d4-1111-2222-3333-444455556666',
      createdAt: new Date('2026-12-04T14:20:00.000Z'),
      otaReleaseNotes: [OTA_ITEM_1, OTA_ITEM_2],
      nativeReleaseNotes: NATIVE_015,
    },
  );
  assert.equal(ota1.action, 'show');
  assert.equal(ota1.payload.kind, 'ota');
  assert.equal(ota1.payload.kicker, "What's new · OTA update");
  assert.equal(ota1.payload.version, '0.15.0');
  assert.equal(ota1.payload.date, '2026-12-04');
  assert.equal(ota1.payload.updateId, 'a1b2c3d4-1111-2222-3333-444455556666');
  assert.equal(formatShortUpdateId(ota1.payload.updateId), 'a1b2c3d4');
  assert.deepEqual(ota1.payload.items, [OTA_ITEM_1.text, OTA_ITEM_2.text]);
  assert.deepEqual(ota1.payload.otaItemIds, [OTA_ITEM_1.id, OTA_ITEM_2.id]);
  assert.deepEqual(ota1.onDismissState, {
    seenVersion: '0.15.0',
    seenUpdateId: 'a1b2c3d4-1111-2222-3333-444455556666',
    seenOtaItemIds: [OTA_ITEM_1.id, OTA_ITEM_2.id],
    lastOtaItemIds: [OTA_ITEM_1.id, OTA_ITEM_2.id],
  });

  // Relaunching the exact same OTA after dismiss does not re-open the modal.
  const sameOtaRelaunch = evaluateWhatsNewPrompt(ota1.onDismissState, {
    appVersion: '0.15.0',
    isEmbeddedLaunch: false,
    currentUpdateId: 'a1b2c3d4-1111-2222-3333-444455556666',
    createdAt: new Date('2026-12-04T14:20:00.000Z'),
    otaReleaseNotes: [OTA_ITEM_1, OTA_ITEM_2],
    nativeReleaseNotes: NATIVE_015,
  });
  assert.deepEqual(sameOtaRelaunch, { action: 'none' });

  // OTA #2 includes items 1, 2, and 3; user must see ONLY item 3.
  const ota2 = evaluateWhatsNewPrompt(ota1.onDismissState, {
    appVersion: '0.15.0',
    isEmbeddedLaunch: false,
    currentUpdateId: 'deadbeef-9999-8888-7777-666655554444',
    createdAt: null,
    otaReleaseNotes: [OTA_ITEM_1, OTA_ITEM_2, OTA_ITEM_3],
    nativeReleaseNotes: NATIVE_015,
  });
  assert.equal(ota2.action, 'show');
  assert.equal(ota2.payload.kind, 'ota');
  assert.equal(ota2.payload.kicker, "What's new · OTA update");
  // Falls back to native release notes date when Updates.createdAt is unavailable.
  assert.equal(ota2.payload.date, '2026-12-03');
  assert.deepEqual(ota2.payload.items, [OTA_ITEM_3.text]);
  assert.deepEqual(ota2.payload.otaItemIds, [OTA_ITEM_3.id]);
  assert.deepEqual(ota2.onDismissState, {
    seenVersion: '0.15.0',
    seenUpdateId: 'deadbeef-9999-8888-7777-666655554444',
    seenOtaItemIds: [OTA_ITEM_1.id, OTA_ITEM_2.id, OTA_ITEM_3.id],
    lastOtaItemIds: [OTA_ITEM_3.id],
  });
});

test('silent hotfix OTA with zero unseen bullets suppresses modal and advances seenUpdateId', () => {
  const silentSameBullets = evaluateWhatsNewPrompt(
    {
      seenVersion: '0.15.0',
      seenUpdateId: 'ota-previous',
      seenOtaItemIds: [OTA_ITEM_1.id, OTA_ITEM_2.id],
      lastOtaItemIds: [OTA_ITEM_2.id],
    },
    {
      appVersion: '0.15.0',
      isEmbeddedLaunch: false,
      currentUpdateId: 'ota-hotfix-1',
      createdAt: new Date('2026-12-05T09:00:00.000Z'),
      otaReleaseNotes: [OTA_ITEM_1, OTA_ITEM_2],
      nativeReleaseNotes: NATIVE_015,
    },
  );
  assert.deepEqual(silentSameBullets, {
    action: 'silent-update',
    nextState: {
      seenVersion: '0.15.0',
      seenUpdateId: 'ota-hotfix-1',
      seenOtaItemIds: [OTA_ITEM_1.id, OTA_ITEM_2.id],
      lastOtaItemIds: [OTA_ITEM_2.id],
    },
  });

  const silentEmptyOta = evaluateWhatsNewPrompt(
    {
      seenVersion: '0.15.0',
      seenUpdateId: 'ota-hotfix-1',
      seenOtaItemIds: [OTA_ITEM_1.id],
      lastOtaItemIds: [],
    },
    {
      appVersion: '0.15.0',
      isEmbeddedLaunch: false,
      currentUpdateId: 'ota-hotfix-2',
      otaReleaseNotes: [],
      nativeReleaseNotes: NATIVE_015,
    },
  );
  assert.deepEqual(silentEmptyOta, {
    action: 'silent-update',
    nextState: {
      seenVersion: '0.15.0',
      seenUpdateId: 'ota-hotfix-2',
      seenOtaItemIds: [OTA_ITEM_1.id],
      lastOtaItemIds: [],
    },
  });
});

test('native version bump combined with new OTA shows a single combined modal without double prompting', () => {
  const combined = evaluateWhatsNewPrompt(
    { seenVersion: '0.14.0', seenUpdateId: null, seenOtaItemIds: [], lastOtaItemIds: [] },
    {
      appVersion: '0.15.0',
      isEmbeddedLaunch: false,
      currentUpdateId: 'cafe1234-0000-0000-0000-000000000000',
      createdAt: new Date('2026-12-04T10:00:00.000Z'),
      otaReleaseNotes: [OTA_ITEM_1],
      nativeReleaseNotes: NATIVE_015,
    },
  );
  assert.equal(combined.action, 'show');
  assert.equal(combined.payload.kind, 'combined');
  assert.equal(combined.payload.kicker, "What's new · OTA update");
  assert.equal(combined.payload.date, '2026-12-04');
  assert.equal(combined.payload.updateId, 'cafe1234-0000-0000-0000-000000000000');
  assert.deepEqual(combined.payload.sections, [
    { title: 'OTA Updates', items: [OTA_ITEM_1.text] },
    { title: 'Companion v0.15.0', items: NATIVE_015.items },
  ]);
  assert.deepEqual(combined.onDismissState, {
    seenVersion: '0.15.0',
    seenUpdateId: 'cafe1234-0000-0000-0000-000000000000',
    seenOtaItemIds: [OTA_ITEM_1.id],
    lastOtaItemIds: [OTA_ITEM_1.id],
  });

  // Next launch after dismissing the combined modal produces no modal.
  const afterDismiss = evaluateWhatsNewPrompt(combined.onDismissState, {
    appVersion: '0.15.0',
    isEmbeddedLaunch: false,
    currentUpdateId: 'cafe1234-0000-0000-0000-000000000000',
    createdAt: new Date('2026-12-04T10:00:00.000Z'),
    otaReleaseNotes: [OTA_ITEM_1],
    nativeReleaseNotes: NATIVE_015,
  });
  assert.deepEqual(afterDismiss, { action: 'none' });
});

test('extractOtaReleaseNotes prefers Updates.manifest over Constants.expoConfig.extra and respects empty manifest list', () => {
  const fromManifest = extractOtaReleaseNotes(
    { extra: { expoClient: { extra: { otaReleaseNotes: [OTA_ITEM_2] } } } },
    { otaReleaseNotes: [OTA_ITEM_1] },
  );
  assert.deepEqual(fromManifest, [OTA_ITEM_2]);

  // Explicit empty array in an OTA manifest (e.g. right after yarn release:cut) must not fall back.
  const emptyManifest = extractOtaReleaseNotes(
    { extra: { expoClient: { extra: { otaReleaseNotes: [] } } } },
    { otaReleaseNotes: [OTA_ITEM_1] },
  );
  assert.deepEqual(emptyManifest, []);

  // Missing manifest extra falls back to Constants.expoConfig.extra.
  const fromFallback = extractOtaReleaseNotes({}, { otaReleaseNotes: [OTA_ITEM_1, { bad: true }] });
  assert.deepEqual(fromFallback, [OTA_ITEM_1]);
});

test('stored OTA item IDs and dates parse defensively', () => {
  assert.deepEqual(parseStoredOtaItemIds('["a"," b ","a","",1]'), ['a', 'b']);
  assert.deepEqual(parseStoredOtaItemIds('not-json'), []);
  assert.deepEqual(parseStoredOtaItemIds(null), []);
  assert.equal(formatIsoDate('2026-12-04T12:34:56Z'), '2026-12-04');
  assert.equal(formatIsoDate('2026-12-04'), '2026-12-04');
  assert.equal(formatIsoDate('invalid'), null);
});

test('buildManualWhatsNewPayload lists the last OTA delta first, then earlier OTA and native notes', () => {
  const runtime: WhatsNewRuntimeContext = {
    appVersion: '0.15.0',
    isEmbeddedLaunch: false,
    currentUpdateId: 'abcd1234-5678',
    createdAt: new Date('2026-12-04T08:00:00.000Z'),
    otaReleaseNotes: [OTA_ITEM_1, OTA_ITEM_2],
    nativeReleaseNotes: NATIVE_015,
  };
  const lastOta = {
    seenUpdateId: 'abcd1234-5678',
    lastOtaItemIds: [OTA_ITEM_2.id, 'gone.md:00000000'],
  };
  const combined = buildManualWhatsNewPayload(runtime, lastOta);
  assert.ok(combined);
  assert.equal(combined.kind, 'combined');
  assert.equal(combined.kicker, "What's new · OTA update");
  assert.equal(combined.date, '2026-12-04');
  assert.equal(combined.updateId, 'abcd1234-5678');
  assert.deepEqual(combined.sections, [
    { title: 'Latest OTA update', items: [OTA_ITEM_2.text] },
    { title: 'Earlier OTA updates', items: [OTA_ITEM_1.text] },
    { title: 'Companion v0.15.0', items: NATIVE_015.items },
  ]);
  assert.deepEqual(combined.items, [OTA_ITEM_2.text, OTA_ITEM_1.text, ...NATIVE_015.items]);
  assert.deepEqual(combined.otaItemIds, [OTA_ITEM_2.id, OTA_ITEM_1.id]);

  // Without a delta recorded for this update, or on an embedded launch, the notes stay one list.
  const noDelta = { seenUpdateId: null, lastOtaItemIds: [] };
  const oneList = [
    { title: 'OTA Updates', items: [OTA_ITEM_1.text, OTA_ITEM_2.text] },
    { title: 'Companion v0.15.0', items: NATIVE_015.items },
  ];
  assert.deepEqual(buildManualWhatsNewPayload(runtime, noDelta)?.sections, oneList);
  assert.deepEqual(
    buildManualWhatsNewPayload({ ...runtime, currentUpdateId: 'next-ota' }, lastOta)?.sections,
    oneList,
  );
  assert.deepEqual(
    buildManualWhatsNewPayload({ ...runtime, isEmbeddedLaunch: true }, lastOta)?.sections,
    oneList,
  );

  const nativeOnly = buildManualWhatsNewPayload(
    {
      appVersion: '0.15.0',
      isEmbeddedLaunch: true,
      currentUpdateId: null,
      otaReleaseNotes: [],
      nativeReleaseNotes: NATIVE_015,
    },
    noDelta,
  );
  assert.ok(nativeOnly);
  assert.equal(nativeOnly.kind, 'native');
  assert.equal(nativeOnly.kicker, "What's new");
  assert.equal(nativeOnly.updateId, null);
  assert.deepEqual(nativeOnly.items, NATIVE_015.items);

  const empty = buildManualWhatsNewPayload(
    {
      appVersion: '0.15.0',
      isEmbeddedLaunch: true,
      currentUpdateId: null,
      otaReleaseNotes: [],
      nativeReleaseNotes: { version: '0.15.0', date: null, items: [] },
    },
    noDelta,
  );
  assert.equal(empty, null);
});
