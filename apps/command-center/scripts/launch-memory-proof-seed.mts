// prove-launch-memory.mjs starts from an empty gateway: no runs to seed.
import { writeFileSync } from 'node:fs';

writeFileSync(process.argv[2]!, '{}');
