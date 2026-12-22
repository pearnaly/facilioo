import { CommanderError, InvalidArgumentError } from 'commander';
import type { CliDeps } from './deps.js';
import { EXIT, ExitSignal, exitCodeFor, formatError } from './errors.js';
import { buildProgram } from './program.js';
import { safeWritable } from './safe-output.js';

export async function main(argv: string[], callerDeps: CliDeps): Promise<number> {
  // First thing: from here on, everything the program prints (its own output, errors, commander's help and
  // messages) passes through terminalSafe, so text from the portal cannot act on the terminal.
  const deps: CliDeps = {
    ...callerDeps,
    stdout: safeWritable(callerDeps.stdout),
    stderr: safeWritable(callerDeps.stderr),
  };
  // A failing write (a closed pipe) must not replace the exit code of the error it was reporting.
  const report = (text: string): void => {
    try {
      deps.stderr.write(text);
    } catch {
      // Nothing more can be done about it.
    }
  };
  try {
    await buildProgram(deps).parseAsync(argv);
    return EXIT.OK;
  } catch (e) {
    // Thrown by parseId()/parseDate() inside an action: commander has not printed it.
    // (When commander itself rejects an argument it throws a plain CommanderError after printing.)
    // This check comes first: InvalidArgumentError is itself a CommanderError.
    if (e instanceof InvalidArgumentError) {
      report(`error: ${e.message}\n`);
      return EXIT.USAGE;
    }
    if (e instanceof CommanderError) return e.exitCode === 0 ? EXIT.OK : EXIT.USAGE; // commander printed it
    if (e instanceof ExitSignal) return e.code; // the command printed its own result
    report(formatError(e, { debug: deps.env.FACILIOO_DEBUG === '1' }));
    return exitCodeFor(e);
  }
}
