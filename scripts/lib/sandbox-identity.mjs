// sandbox-identity.mjs <home> <gateway url> <machine>: give an authenticated slot sandbox its
// identity. Prints no credential; they stay in the home's private files.
import { sandboxGatewayIdentity } from './test-gateway-identity.mjs';

const [home, url, machine] = process.argv.slice(2);
if (!home || !url || !machine) {
  console.error('usage: sandbox-identity.mjs <home> <gateway url> <machine>');
  process.exit(2);
}
sandboxGatewayIdentity(home, url, machine);
