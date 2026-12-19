// What the gateway keeps watching for native chats, started once at boot.
import type { GatewayAuthRuntime } from '../security/auth.js';

import { watchNativeSessionTasks } from './session-task.js';
import { startNativeSessionWatches } from './session-watches-route.js';

export function startNativeControl(runtime: GatewayAuthRuntime): void {
  startNativeSessionWatches(runtime);
  watchNativeSessionTasks();
}
