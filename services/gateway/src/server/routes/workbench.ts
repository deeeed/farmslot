// workbench.ts — ADR-080 Part A unified `#sessions` workbench routes (admin-only in Part A)
import { Methods } from '@farmslot/protocol';

import { currentSessionPrincipal } from '../../security/work-originator.js';
import { workbenchGet, workbenchList } from '../../workbench/service.js';

import type { DomainRouteTable } from './types.js';

export const workbenchRoutes: DomainRouteTable = {
  [Methods.WORKBENCH_LIST]: (p) => workbenchList(p, currentSessionPrincipal()),
  [Methods.WORKBENCH_GET]: (p) => workbenchGet(p, currentSessionPrincipal()),
};
