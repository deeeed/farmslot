// Farmslot Command Center — UI entry point
// Register components (side-effect imports)
import './components/app-shell.js';
import './components/resource-store-notice.js';

import { reloadWindow } from './utils/app-shell-routing.js';
import { requestPermission } from './utils/notifications.js';
import { navigateHash } from './utils/url-state.js';
import { initializeDesktopAttention } from './desktop-attention.js';
import { gateway } from './gateway-client.js';
import { onGatewaySwitchedElsewhere } from './gateway-profiles.js';
import { initializeResourceCache } from './resource-cache.js';
import { initState, onWorkspaceOwnerChange } from './state.js';

// Wire up state management to gateway events
initializeResourceCache();
initState();
document.body.append(document.createElement('farm-resource-store-notice'));
initializeDesktopAttention();

// Tear down principal-owned views when the account changes. Pending reads may settle
// after disconnect, but their old components cannot render into the new workspace.
// A transient disconnect keeps the views mounted.
onWorkspaceOwnerChange(() => {
  if (gateway.workspaceAccess === 'native') navigateHash('#native', 'replace');
  const current = document.querySelector('farm-app');
  current?.replaceWith(document.createElement('farm-app'));
});

// Request browser notification permission (non-blocking)
requestPermission();

// macOS can leave a socket looking open after sleep even though its transport died.
window.farmslotDesktop?.onResume(() => gateway.reconnect());

// One browser is on one gateway: when another tab switches, follow it with a fresh document.
onGatewaySwitchedElsewhere(() => {
  gateway.disconnect();
  navigateHash('#home', 'replace', null, { inheritGlobalFilters: false });
  reloadWindow();
});

// Connect to the gateway
gateway.connect();
