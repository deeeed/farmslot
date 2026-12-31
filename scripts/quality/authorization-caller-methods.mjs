// Methods classified by who calls them rather than by the proven-conformant allowlist.

// These methods expose only the caller's native workspace, not global farm state.
// Target ownership remains mandatory at runtime even for an enrolled principal.
export const nativeOwnerMethods = new Set([
  'gateway.ping',
  'native.profile.list',
  'native.profile.add',
  'native.profile.status',
  'native.profile.remove',
  'native.session.catalog',
  'native.node.listDir',
  'native.session.list',
  'native.session.create',
  'native.session.ensure',
  'native.session.read',
  'native.session.subscribe',
  'native.session.unsubscribe',
  'native.session.setApprovalMode',
  'native.session.switchProfile',
  'native.session.setModel',
  'native.session.restoreFiles',
  'native.session.rename',
  'native.session.attachment.read',
  'native.session.attachment.upload',
  'native.session.send',
  'native.session.respond',
  'native.session.interrupt',
  'native.session.cancel',
  'native.session.editQueued',
  'native.session.steerAllQueued',
  'native.session.close',
  ...['index', 'list', 'read', 'changes', 'diff', 'resolve'].map(
    (op) => `native.session.workspace.${op}`,
  ),
  ...['turn.diff', 'subagent.read', 'work.read', 'links.update', 'search'].map(
    (op) => `native.session.${op}`,
  ),
  ...['list', 'create', 'cancel'].map((op) => `native.session.watch.${op}`),
  ...['get', 'update'].map((op) => `native.session.outline.${op}`),
  ...['get', 'update'].map((op) => `native.session.cardReceipts.${op}`),
]);

// Every signed-in person or service may call these; their routes act only on the caller itself.
export const authenticatedClientMethods = new Set([
  'gateway.performance.report',
  ...['prefs', 'pins', 'quickAsks'].flatMap((name) => [
    `operator.${name}.get`,
    `operator.${name}.set`,
  ]),
]);

// A machine's own credential may call these and nothing else: to connect, and to leave for good.
export const nodeSubjectMethods = new Set(['node.connect', 'node.enrollment.leave']);
