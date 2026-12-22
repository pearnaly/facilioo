import type { Command } from 'commander';

/**
 * Finds a top-level command group, creating it if needed. The read and the write commands of one area
 * (`documents`, `processes`, `inquiries`, `conferences`) are registered by different modules and add to the same group.
 */
export function group(program: Command, name: string, description: string): Command {
  return (
    program.commands.find((c) => c.name() === name) ??
    program.command(name).description(description)
  );
}
