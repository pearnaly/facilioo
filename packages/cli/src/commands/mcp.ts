import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { Command } from 'commander';
import type { CliDeps } from '../deps.js';
import { messageOf } from '../errors.js';
import { createMcpServer } from '../mcp/server.js';
import { globals } from '../session.js';

/**
 * Runs the MCP server on `transport` until the client disconnects or `input` ends.
 *
 * The SDK's stdio transport closes when it is told to, but does not notice that stdin has ended (the host that started the
 * server is gone): without this, the promise would never settle, and the process would end by itself with Node's "unsettled
 * top-level await" exit code 13, not 0.
 */
export async function serveMcp(
  deps: CliDeps,
  profile: string | undefined,
  transport: Transport,
  input: Pick<NodeJS.ReadableStream, 'once'>,
): Promise<void> {
  const server = createMcpServer(deps, profile);
  // Errors of the protocol layer (a frame that is not JSON-RPC, a failed send): to stderr, which is the log; never to stdout.
  server.server.onerror = (error) => void deps.stderr.write(`facilioo mcp: ${messageOf(error)}\n`);
  const closed = new Promise<void>((resolve) => {
    server.server.onclose = () => resolve();
  });
  await server.connect(transport);
  const end = (): void => void server.close().catch(() => undefined);
  input.once('end', end);
  input.once('close', end);
  await closed;
}

export function registerMcpCommand(program: Command, deps: CliDeps): void {
  program
    .command('mcp')
    .description('run the MCP server on stdin/stdout, for AI assistants')
    .action(async (_o, cmd: Command) => {
      // The one command that speaks on the process's own streams (ground rule 8): the transport writes the protocol to
      // process.stdout, so nothing else may. The deps of the server send what it would write to stdout to stderr.
      await serveMcp(deps, globals(cmd).profile, new StdioServerTransport(), process.stdin);
    });
}
