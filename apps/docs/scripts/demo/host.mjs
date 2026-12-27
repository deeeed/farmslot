// Preloaded into every process of the demo stack, so captures show a demo machine name.
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';

os.hostname = () => process.env.DEMO_MACHINE;
syncBuiltinESMExports();
