// The auto-resume proof starts from an empty gateway: every chat is made through its RPC.
import { writeFileSync } from 'node:fs';

writeFileSync(process.argv[2]!, '{}');
