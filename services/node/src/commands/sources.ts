import path from 'node:path';

import type { SourceLock, SourceMaterialization, SourceNodeStatus } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { SourceMaterializer } from '@farmslot/slot-config/sources';

/** No ref resolver here: nodes receive exact authoritative locks only. */
export class NodeSources {
  private materializer: SourceMaterializer;

  constructor(nodeId: string, root = path.join(currentFarmPaths('node').state.sources, 'node')) {
    this.materializer = new SourceMaterializer(nodeId, root);
  }

  /**
   * Local patch bytes arrive with the lock, keyed by digest. Each is re-verified and sealed
   * read-only before the patched tree is built; a lock never applies an unsealed patch.
   */
  async materialize(
    lock: SourceLock,
    patches: Record<string, string> = {},
  ): Promise<SourceMaterialization> {
    const required = new Set(lock.entries.flatMap((entry) => entry.patchSha256 ?? []));
    for (const [patchSha256, content] of Object.entries(patches)) {
      if (!required.has(patchSha256)) throw new Error('Source patch is not part of the lock');
      await this.materializer.patches.seal(content, patchSha256);
    }
    return this.materializer.materialize(lock);
  }
  verify(lock: SourceLock): Promise<SourceMaterialization> {
    return this.materializer.verify(lock);
  }
  status(): Promise<SourceNodeStatus> {
    return this.materializer.status();
  }
}
