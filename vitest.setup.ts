// Runs in each test file's worker before the file (vitest.config.ts `setupFiles`). Files run in parallel, so each gets
// a SWARM_HOME of its own under the run's temp folder: two files saving one state or secrets file at once break each
// other's renames, and an office a test starts must not load the state another file left there.
import path from 'node:path';

const runHome = process.env.SWARM_HOME;
const fileId = process.env.VITEST_WORKER_ID;
// Without them, server/core/config.ts would fall back to the live office's ~/.cubefarm.
if (!runHome || !fileId) throw new Error('vitest.setup.ts needs SWARM_HOME (vitest.config.ts) and VITEST_WORKER_ID (vitest)');
process.env.SWARM_HOME = path.join(runHome, `file-${fileId}`);
