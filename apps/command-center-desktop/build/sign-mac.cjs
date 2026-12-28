const { createRequire } = require('node:module');
const path = require('node:path');

// The same identifier as packages/capture-helper/scripts/sign-macos-binary.sh, so macOS treats the
// bundled and the standalone helper as one program for privacy grants.
const HELPER_IDENTIFIER = 'io.farmslot.capture-helper';

/** Sign capture-helper with its own identifier and without the entitlements Electron needs. */
function withHelperOptions(options) {
  const helper = path.join(options.app, 'Contents/Helpers/capture-helper');
  return {
    ...options,
    optionsForFile(file) {
      const base = options.optionsForFile?.(file) ?? {};
      if (file !== helper) return base;
      return {
        ...base,
        entitlements: [],
        additionalArguments: [
          ...(base.additionalArguments ?? []),
          '--identifier',
          HELPER_IDENTIFIER,
        ],
      };
    },
  };
}

/** electron-builder `mac.sign` hook: its own signing step, with the helper's options changed. */
async function sign(options) {
  // app-builder-lib is electron-builder's dependency, not ours, so resolve it from there.
  const fromBuilder = createRequire(require.resolve('electron-builder'));
  const builder = fromBuilder('app-builder-lib/out/codeSign/macCodeSign');
  await builder.sign(withHelperOptions(options));
}

module.exports = { HELPER_IDENTIFIER, sign, withHelperOptions };
