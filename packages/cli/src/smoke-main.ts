// The program of `npm run smoke [-- <profile>]` (see smoke.ts for what it does).
import { defaultDeps } from './deps.js';
import { exitCodeFor } from './errors.js';
import { installProcessGuards } from './process-guards.js';
import { safeWritable } from './safe-output.js';
import { runSmoke, startupFailure } from './smoke.js';

async function main(): Promise<void> {
  installProcessGuards(process, process.stderr);
  try {
    // The profile, if one is named, is the first argument: `npm run smoke -- <profile>`.
    const failures = await runSmoke(defaultDeps(), safeWritable(process.stdout), process.argv[2]);
    process.exitCode = failures > 0 ? 1 : 0;
  } catch (e) {
    safeWritable(process.stderr).write(startupFailure(e, process.env.FACILIOO_DEBUG === '1'));
    process.exitCode = exitCodeFor(e);
  }
}

await main();
