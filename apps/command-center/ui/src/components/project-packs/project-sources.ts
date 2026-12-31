import type { ReactiveControllerHost } from 'lit';

import {
  Methods,
  type ProjectSourceStatus,
  type ProjectSourceStatusResult,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { gateway } from '../../gateway-client.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

/** Version and update status of every project, one shared read for each place that shows it. */
export class ProjectSources {
  private readonly query: ResourceQueryController<ProjectSourceStatusResult>;

  constructor(host: ReactiveControllerHost) {
    this.query = new ResourceQueryController<ProjectSourceStatusResult>(
      host,
      ({ error }) => {
        // A gateway older than this page has no such method: show nothing instead of an error.
        if (error?.code === 'METHOD_NOT_FOUND') this.query.setQuery(undefined);
      },
      () => gateway.isGlobalAdmin,
    );
    this.query.setQuery(resourceQuery(Methods.PROJECT_SOURCE_STATUS, {}));
  }

  /** Undefined until this gateway has answered. */
  get projects(): ProjectSourceStatus[] | undefined {
    return this.query.ready ? this.query.state.data?.projects : undefined;
  }

  get error(): string | undefined {
    return this.query.state.error?.message;
  }

  readonly reread = () => this.query.retryAfterWrite();
}
