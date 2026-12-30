// Seeds nothing: prove-child-callbacks.mjs starts from an empty farm.
import { writeFileSync } from 'node:fs';

writeFileSync(process.argv[2]!, '{}');
