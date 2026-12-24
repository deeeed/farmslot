// Kills a gateway the moment it has saved a machine's enrollment and before it saves the credential.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const { renameSync } = fs;
let records = 0;
fs.renameSync = (from, to) => {
  renameSync(from, to);
  if (!String(to).endsWith('.node-enrollments.json')) return;
  records += 1;
  if (records === Number(process.env.KILL_AFTER_ENROLLMENT_RECORDS))
    process.kill(process.pid, 'SIGKILL');
};
syncBuiltinESMExports();
