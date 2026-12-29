// Seeds the private gateway of prove-evals-consistency.mjs with nothing, as on a first run.
import { mkdirSync, writeFileSync } from 'node:fs';

mkdirSync(process.env.FARMSLOT_PROJECTS_DIR!, { recursive: true });
writeFileSync(process.argv[2]!, '{}');
