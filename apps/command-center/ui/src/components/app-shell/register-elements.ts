// Core shell chrome and default fleet view registered eagerly for zero-flash initial paint.
// Non-default routes and modal overlays are registered on demand via `./lazy-panels.js`.
import '../shared/gateway-connection-indicator.js';
import '../shared/summary-bar.js';
import '../shared/global-filter-bar.js';
import '../shared/hydrating-placeholder.js';
import '../shared/update-banner.js';
import '../shared/ui-update-pill.js';
import '../shared/notification-tray.js';
import '../shared/file-transfer-progress-banner.js';
import '../runs/run-pipeline-mini.js';
import '../fleet-map/fleet-canvas.js';
