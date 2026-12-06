import { compareSemver, isVersionNewer } from '@farmslot/protocol/format';

import releaseNotesJson from './generated/release-notes.json';

export { compareSemver, isVersionNewer };

declare const __FARMSLOT_APP_VERSION__: string;

export interface ReleaseNotesPayload {
  version: string;
  date: string | null;
  items: string[];
}

/** Semver from `@farmslot/command-center-ui` package.json (injected at build time). */
export const COMMAND_CENTER_APP_VERSION =
  typeof __FARMSLOT_APP_VERSION__ !== 'undefined' ? __FARMSLOT_APP_VERSION__ : 'dev';

const releaseNotesSource = releaseNotesJson as ReleaseNotesPayload;

export const COMMAND_CENTER_RELEASE_NOTES: ReleaseNotesPayload = {
  version: releaseNotesSource.version ?? COMMAND_CENTER_APP_VERSION,
  date: releaseNotesSource.date ?? null,
  items: Array.isArray(releaseNotesSource.items)
    ? releaseNotesSource.items.filter(
        (item): item is string => typeof item === 'string' && item.length > 0,
      )
    : [],
};
