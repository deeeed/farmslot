import { compareSemver, isVersionNewer } from '@farmslot/protocol/format';

export { compareSemver, isVersionNewer };

declare const __FARMSLOT_APP_VERSION__: string;
declare const __FARMSLOT_BUILD_SHA__: string;

/** Semver from `@farmslot/command-center-ui` package.json (injected at build time). */
export const COMMAND_CENTER_APP_VERSION =
  typeof __FARMSLOT_APP_VERSION__ !== 'undefined' ? __FARMSLOT_APP_VERSION__ : 'dev';

/** Short SHA of the last commit that changed the UI; empty outside a git checkout. */
export const COMMAND_CENTER_BUILD_SHA =
  typeof __FARMSLOT_BUILD_SHA__ !== 'undefined' ? __FARMSLOT_BUILD_SHA__ : '';
