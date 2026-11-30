const modules = Array.from(__r.getModules().values());
const connection = modules
  .find((m) => m.verboseName?.endsWith('/store/connection.ts'))
  ?.publicModule.exports.useConnectionStore.getState();
return {
  priorSessionId: connection?.personSession?.id ?? null,
  priorGatewayUrl: connection?.gatewayUrl ?? null,
};
