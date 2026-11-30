const modules = Array.from(__r.getModules().values());
const connection = modules
  .find((m) => m.verboseName?.endsWith('/store/connection.ts'))
  ?.publicModule.exports.useConnectionStore.getState();
if (!connection || connection.initializing || !connection.client) {
  throw new Error('Companion connection store has not finished restoring saved sessions yet.');
}
return {
  initialized: true,
  priorSessionId: connection.personSession?.id ?? null,
  priorGatewayUrl: connection.gatewayUrl ?? null,
};
