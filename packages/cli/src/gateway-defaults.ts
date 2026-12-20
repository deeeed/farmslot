// The default gateway address, apart from gateway-profiles.ts so that the CLI entry can name it
// without loading the profile store and its dependencies.

export const DEFAULT_GATEWAY_PORT = 7777;
export const DEFAULT_GATEWAY_URL = `ws://localhost:${DEFAULT_GATEWAY_PORT}`;
