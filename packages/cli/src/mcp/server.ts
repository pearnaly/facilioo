import { PassThrough } from 'node:stream';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type {
  CallToolResult,
  ServerNotification,
  ServerRequest,
  ToolAnnotations,
} from '@modelcontextprotocol/sdk/types.js';
import { FaciliooError, type FaciliooClient } from '@pearnaly/facilioo';
import type { z } from 'zod';
import { loadConfig, profileOf, resolveProfile, type Config } from '../config.js';
import type { CliDeps, InputStream } from '../deps.js';
import { configDir } from '../paths.js';
import { openClient } from '../session.js';
import { VERSION } from '../version.js';
import { mcpErrorText, resultThatFits } from './format.js';
import { INSTRUCTIONS } from './instructions.js';
import { registerReadTools } from './read-tools.js';
import { registerWriteTools } from './write-tools.js';

export const READ_ONLY: ToolAnnotations = { readOnlyHint: true, openWorldHint: true };
/** Reads the portal and writes local files only. */
export const LOCAL_WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: true,
};
/** Changes the portal, which cannot be undone from here, and a second call is a second change. */
export const PORTAL_WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

export interface Current {
  dir: string;
  cfg: Config;
  profile: string;
  client: FaciliooClient;
}

/**
 * Resolves the profile and the client on every call, so that a `facilioo login` in a terminal takes effect at once. One client
 * is kept for as long as the profile, its user name and its portal stay the same; with another portal or user name a new one
 * is made. The tokens in the keychain are bound to the portal only: with another portal they read as not stored. Only the
 * remembered password is bound to the user name as well.
 */
export class McpSession {
  private cached: { key: string; client: FaciliooClient } | undefined;

  constructor(
    readonly deps: CliDeps,
    private readonly profileFlag?: string,
  ) {}

  current(): Current {
    const dir = configDir(this.deps.env, this.deps.platform, this.deps.homedir);
    const cfg = loadConfig(dir);
    const profile = resolveProfile(cfg, this.profileFlag, this.deps.env);
    const settings = profileOf(cfg, profile);
    const key = JSON.stringify([profile, settings?.username, settings?.baseUrl]);
    if (this.cached?.key !== key)
      this.cached = { key, client: openClient(this.deps, cfg, profile) };
    return { dir, cfg, profile, client: this.cached.client };
  }
}

/**
 * The deps the server and its tools use. The protocol runs on the process's own stdin and stdout, so nothing else may use
 * them: what shared code writes to `stdout` goes to stderr instead (ground rule 8), and `stdin` is one that has ended (a
 * tool that reads "the text on stdin" gets nothing, and cannot take bytes of the protocol). Every access gives a new stream
 * that has ended: one that was read to its end cannot be read again, and a second reader would fail.
 */
export function forMcp(deps: CliDeps): CliDeps {
  return {
    ...deps,
    stdout: deps.stderr,
    get stdin(): InputStream {
      const ended: InputStream = new PassThrough();
      ended.push(null);
      return ended;
    },
  };
}

/** What a tool can use of the call it is part of. */
export interface ToolCall {
  /** Aborted when the client cancels the call. */
  signal: AbortSignal;
  /** Tells the client how far a long call is; there only when the client asked for progress (it sent a progress token). */
  progress?: (done: number, total: number) => void;
}

export interface ToolSpec<T extends z.ZodObject> {
  name: string;
  description: string;
  /** A strict object schema: z.object({...}).strict() */
  schema: T;
  annotations: ToolAnnotations;
  run: (args: z.output<T>, current: Current, call: ToolCall) => Promise<unknown>;
  /** What the assistant is told to do when the result is too large, in the parameters that this tool has. */
  narrow?: string;
  /**
   * For a tool that has changed something before it answers: a smaller version of its result, or undefined when there is
   * none. Such a tool is never refused for the size of its result; it is made smaller until it fits (see `resultThatFits`).
   */
  trim?: (result: unknown) => unknown;
}

export function addTool<T extends z.ZodObject>(
  server: McpServer,
  session: McpSession,
  spec: ToolSpec<T>,
): void {
  // Registered with the general type: the callback gets what the SDK has parsed as a plain object, and parses it again below
  // with the exact schema, which is what gives `run` its type.
  const inputSchema: z.ZodObject = spec.schema;
  server.registerTool(
    spec.name,
    { description: spec.description, inputSchema, annotations: spec.annotations },
    async (
      args: unknown,
      extra: RequestHandlerExtra<ServerRequest, ServerNotification>,
    ): Promise<CallToolResult> => {
      // Progress notifications are sent as the tool reports them, and all of them are on their way before the answer is.
      const sent: Promise<unknown>[] = [];
      const token = extra._meta?.progressToken;
      const call: ToolCall = { signal: extra.signal };
      if (token !== undefined) {
        call.progress = (progress, total) => {
          sent.push(
            extra
              .sendNotification({
                method: 'notifications/progress',
                params: { progressToken: token, progress, total },
              })
              .catch(() => undefined),
          );
        };
      }
      try {
        // The SDK has checked the arguments against this schema already; checking again keeps unknown keys out whatever the SDK does.
        const parsed = spec.schema.parse(args);
        const current = session.current();
        // Re-read the stored session once per call, so that a terminal login or logout takes effect at once. With no session
        // at all no request can succeed (a session that is gone stays gone), so none is sent.
        if ((await current.client.auth.state()) === 'none')
          throw new FaciliooError('AUTH_REQUIRED', 'not logged in');
        const data = await spec.run(parsed, current, call);
        return {
          content: [
            {
              type: 'text',
              text: resultThatFits(data, {
                ...(spec.narrow !== undefined ? { narrow: spec.narrow } : {}),
                ...(spec.trim ? { trim: spec.trim } : {}),
              }),
            },
          ],
        };
      } catch (e) {
        return { content: [{ type: 'text', text: mcpErrorText(e) }], isError: true };
      } finally {
        await Promise.all(sent);
      }
    },
  );
}

export function createMcpServer(deps: CliDeps, profileFlag?: string): McpServer {
  const server = new McpServer(
    { name: 'facilioo', version: VERSION },
    { instructions: INSTRUCTIONS },
  );
  const session = new McpSession(forMcp(deps), profileFlag);
  registerReadTools(server, session);
  registerWriteTools(server, session);
  return server;
}
