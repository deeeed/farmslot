const { AndroidConfig, withAndroidManifest } = require('expo/config-plugins');

const SHARE_MIME_TYPES = ['image/*', 'text/*', 'application/pdf', 'application/json', 'audio/*'];

const SHARE_ACTIONS = ['android.intent.action.SEND', 'android.intent.action.SEND_MULTIPLE'];

const WARM_INTENT_LAUNCH_MODES = new Set(['singleTask', 'singleTop']);

/**
 * Registers Android Share Sheet intake (`ACTION_SEND` and `ACTION_SEND_MULTIPLE`) on
 * `.MainActivity` so screenshots, images, audio clips, PDFs, JSON, and text can be shared
 * straight into Farmslot Companion's Co-Pilot composer.
 */
module.exports = function withAndroidShareIntent(config) {
  return withAndroidManifest(config, (config) => {
    config.modResults = applyAndroidShareIntent(config.modResults);
    return config;
  });
};

function applyAndroidShareIntent(androidManifest) {
  const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(androidManifest);
  mainActivity.$ = mainActivity.$ || {};
  const existingLaunchMode = mainActivity.$['android:launchMode'];
  if (!WARM_INTENT_LAUNCH_MODES.has(existingLaunchMode)) {
    mainActivity.$['android:launchMode'] = 'singleTask';
  }

  mainActivity['intent-filter'] = Array.isArray(mainActivity['intent-filter'])
    ? mainActivity['intent-filter']
    : [];

  for (const actionName of SHARE_ACTIONS) {
    upsertShareIntentFilter(mainActivity['intent-filter'], actionName, SHARE_MIME_TYPES);
  }

  return androidManifest;
}

function upsertShareIntentFilter(intentFilters, actionName, mimeTypes) {
  let targetFilter = intentFilters.find((filter) => hasAction(filter, actionName));
  if (!targetFilter) {
    targetFilter = {
      action: [{ $: { 'android:name': actionName } }],
      category: [{ $: { 'android:name': 'android.intent.category.DEFAULT' } }],
      data: mimeTypes.map((mimeType) => ({ $: { 'android:mimeType': mimeType } })),
    };
    intentFilters.push(targetFilter);
    return;
  }

  targetFilter.category = Array.isArray(targetFilter.category) ? targetFilter.category : [];
  if (!hasCategory(targetFilter, 'android.intent.category.DEFAULT')) {
    targetFilter.category.push({ $: { 'android:name': 'android.intent.category.DEFAULT' } });
  }

  targetFilter.data = Array.isArray(targetFilter.data) ? targetFilter.data : [];
  const existingMimeTypes = new Set(
    targetFilter.data
      .map((entry) => entry && entry.$ && entry.$['android:mimeType'])
      .filter(Boolean),
  );
  for (const mimeType of mimeTypes) {
    if (!existingMimeTypes.has(mimeType)) {
      targetFilter.data.push({ $: { 'android:mimeType': mimeType } });
      existingMimeTypes.add(mimeType);
    }
  }
}

function hasAction(filter, actionName) {
  return (
    Array.isArray(filter?.action) &&
    filter.action.some((entry) => entry?.$?.['android:name'] === actionName)
  );
}

function hasCategory(filter, categoryName) {
  return (
    Array.isArray(filter?.category) &&
    filter.category.some((entry) => entry?.$?.['android:name'] === categoryName)
  );
}

module.exports.applyAndroidShareIntent = applyAndroidShareIntent;
module.exports.SHARE_MIME_TYPES = SHARE_MIME_TYPES;
module.exports.SHARE_ACTIONS = SHARE_ACTIONS;
