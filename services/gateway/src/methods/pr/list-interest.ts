import { Methods } from '@farmslot/protocol';

import { hasMemberReaders } from '../../member/readers.js';
import { upstreamObservers } from '../../resources/upstream-observers.js';

export function observerInterest(project?: string): boolean {
  // Members read the farm list through their filtered board, so they keep it collected too.
  if (project === undefined && hasMemberReaders()) return true;
  return upstreamObservers.hasInterest(Methods.PR_LIST, project === undefined ? {} : { project });
}
