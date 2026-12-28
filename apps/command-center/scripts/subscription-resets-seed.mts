// prove-subscription-resets.mjs needs no history; the shared stack asks for a seed file.
import { writeFileSync } from 'node:fs';

writeFileSync(process.argv[2]!, '{}');
