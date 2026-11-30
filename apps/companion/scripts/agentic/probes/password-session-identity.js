const modules = Array.from(__r.getModules().values());
const connection = modules
  .find((m) => m.verboseName?.endsWith('/store/connection.ts'))
  ?.publicModule.exports.useConnectionStore.getState();
if (
  !connection ||
  connection.signedOut ||
  connection.status !== 'connected' ||
  !connection.gatewayUrl ||
  !connection.principalId ||
  !connection.personSession?.id
) {
  throw new Error('Companion is not connected with an active person device session');
}
const listed = await connection.client.request('auth.session.list', {});
const sessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
const activeOnGateway = sessions.some(
  (session) => session && session.id === connection.personSession.id && session.revokedAt === null,
);
if (!activeOnGateway) {
  throw new Error(`Device session ${connection.personSession.id} is not active on the gateway`);
}
return {
  gatewayUrl: connection.gatewayUrl,
  principalId: connection.principalId,
  sessionId: connection.personSession.id,
  activeOnGateway: true,
};
