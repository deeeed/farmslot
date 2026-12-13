// sandbox-identity.mjs <home> <gateway url> <machine>: give an authenticated slot sandbox its
// identity. Prints the principal that owns its native sessions, never a credential.
import { sandboxGatewayIdentity } from './test-gateway-identity.mjs';

const [home, url, machine] = process.argv.slice(2);
if (!home || !url || !machine) {
  console.error('usage: sandbox-identity.mjs <home> <gateway url> <machine>');
  process.exit(2);
}
console.log(sandboxGatewayIdentity(home, url, machine));
