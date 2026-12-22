import { Command } from 'commander';
import { registerAuthCommands } from './commands/auth.js';
import { registerInboxCommand } from './commands/inbox.js';
import { registerMcpCommand } from './commands/mcp.js';
import { registerReadCommands } from './commands/read.js';
import { registerSyncCommand } from './commands/sync.js';
import { registerWriteCommands } from './commands/write.js';
import type { CliDeps } from './deps.js';
import { once } from './option-values.js';
import { VERSION } from './version.js';

/** The whole of commander's message for an option it does not know: the flag as typed, and perhaps a suggestion. */
const UNKNOWN_OPTION = /^error: unknown option '([\s\S]*?)'((?:\n\(Did you mean [^\n]*\?\))?)\n$/;

/**
 * Commander quotes an option it does not know exactly as it was typed, value included: `--pass=hunter2` or
 * `-phunter2` would be printed back, with whatever was typed after the "=". Only the name of the option is kept
 * (the part before "=" or a space; for a short option, its letter). A message of this kind in a shape that is not
 * recognised loses the option altogether. Other messages (an unknown command, too many arguments, a missing value)
 * do not quote what was typed, or quote a word that is not a secret, and pass as they are.
 */
export function redactCommanderError(text: string): string {
  if (!text.startsWith('error: unknown option')) return text;
  const m = UNKNOWN_OPTION.exec(text);
  if (!m) return 'error: unknown option\n';
  const flag = m[1]!;
  const name = flag.startsWith('--') ? flag.split(/[=\s]/, 1)[0]! : flag.slice(0, 2);
  return `error: unknown option '${name}'${m[2]}\n`;
}

export function buildProgram(deps: CliDeps): Command {
  const program = new Command('facilioo')
    .description('Unofficial command-line client for facilioo property-management portals')
    .version(VERSION, '-V, --version')
    .option(
      '--profile <name>',
      'profile to use (default: FACILIOO_PROFILE, the default profile, or the only one)',
      once('--profile'),
    )
    .option('--json', 'machine-readable JSON output')
    .showHelpAfterError()
    .exitOverride()
    .configureOutput({
      writeOut: (s) => void deps.stdout.write(s),
      writeErr: (s) => void deps.stderr.write(s),
      outputError: (s, write) => write(redactCommanderError(s)),
    });
  registerAuthCommands(program, deps);
  registerReadCommands(program, deps);
  registerWriteCommands(program, deps);
  registerSyncCommand(program, deps);
  registerInboxCommand(program, deps);
  registerMcpCommand(program, deps);
  // A new command is registered above. One made with `.command()` inherits exitOverride and the output config; one built
  // with `new Command()` and added with `.addCommand()` does not, and would have to set them itself.
  return program;
}
