import { StringDecoder } from 'node:string_decoder';
import type { InputStream, Writable } from './deps.js';
import { CliError, EXIT } from './errors.js';

/** The longest first line of stdin (without its line ending) that is taken for a password. No password is nearly this long; a file is not one. */
export const MAX_STDIN_LINE_CHARS = 4096;

const ESC = '\u001b';
const CTRL_C = '\u0003';
const CTRL_D = '\u0004';
const BACKSPACE = new Set(['\u007f', '\b']);

const cancelled = () => new CliError('cancelled', EXIT.USAGE);

/** What the hint for a missing terminal depends on; `facilioo` passes its own `deps.platform` and `deps.env`. */
export interface PromptContext {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
}

function noTerminalHint({ platform, env }: PromptContext): string {
  const pipe =
    'pipe it in, e.g. `<password manager> | facilioo login --password-stdin` (typed here it would show)';
  // Git Bash (mintty) gives programs a pipe instead of a terminal; winpty puts a terminal between them.
  return platform === 'win32' && env?.MSYSTEM
    ? `${pipe}; in Git Bash, \`winpty facilioo login\` gives it a terminal`
    : pipe;
}

/**
 * Asks for a secret without echoing it, on a terminal in raw mode: the terminal shows nothing, and this reads the keys.
 * The prompt and the line break after Enter go to `out` (stderr, so that stdout stays clean for `--json`); what is
 * typed goes nowhere but the return value.
 *
 * - Enter (CR or LF) ends the line; what is typed ahead of it in the same chunk after Enter is dropped.
 * - Backspace removes the last character (a whole code point: an emoji is one key press away from gone).
 * - Ctrl+C and Ctrl+D cancel with a CliError, and so does a terminal that closes before Enter.
 * - Arrow keys, function keys and other escape sequences (also Alt+key, and the Linux console's `ESC [ [ A`), and
 *   every other control character, are ignored rather than becoming part of the password. A key's escape sequence
 *   arrives in one piece, so nothing is carried from one chunk to the next: a lone Escape does not swallow the next key.
 *
 * It settles exactly once: the first Enter, Ctrl+C, end of input or failure decides, and whatever is delivered after
 * that (a second Enter that was waiting in the same read) is ignored, and not even echoed as a line break. It settles
 * before it writes the line break, so a terminal that cannot take that write loses neither the password nor the cancel.
 *
 * Without a terminal (stdin piped, or a stream that cannot switch to raw mode) it refuses, before it writes the prompt
 * or reads anything: the answer could not be hidden, and a prompt nobody sees would wait forever.
 * Whatever ends the read, the listeners are removed, stdin is paused (not destroyed: whoever reads next gets what comes
 * after the Enter) and raw mode is switched off again, in that order.
 */
export async function readHidden(
  stdin: InputStream,
  out: Writable,
  prompt: string,
  context: PromptContext = {},
): Promise<string> {
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    throw new CliError('cannot ask for the password: stdin is not a terminal', EXIT.USAGE, {
      hint: noTerminalHint(context),
    });
  }
  const decoder = new StringDecoder('utf8'); // a character can arrive in two pieces
  let onData: ((chunk: Buffer | string) => void) | undefined;
  let onClosed: (() => void) | undefined;
  let onError: ((e: Error) => void) | undefined;
  let rawTouched = false;
  try {
    try {
      out.write(prompt);
    } catch (cause) {
      throw new CliError('could not write the password prompt', EXIT.BUG, { cause });
    }
    try {
      rawTouched = true; // a switch that fails may have half happened: it is switched off again either way
      stdin.setRawMode(true);
    } catch (cause) {
      throw new CliError(
        'cannot hide the password: the terminal cannot be switched to raw mode',
        EXIT.USAGE,
        {
          cause,
          hint: 'pipe the password in with --password-stdin',
        },
      );
    }
    return await new Promise<string>((resolve, reject) => {
      let value = '';
      let settled = false;
      /** Runs `decide` (a resolve or a reject) if nothing has been decided yet; says whether it did. */
      const settle = (decide: () => void): boolean => {
        if (settled) return false;
        settled = true;
        decide();
        return true;
      };
      const lineBreak = () => {
        try {
          out.write('\n');
        } catch {
          // Only the look of the screen: the outcome is decided already.
        }
      };
      onData = (chunk) => {
        if (settled) return;
        try {
          const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
          let sequence: 'none' | 'escape' | 'csi-start' | 'csi' | 'ss3' = 'none';
          for (const ch of text) {
            if (sequence === 'escape') {
              // ESC ESC is Alt+key of a key that sends an escape sequence (Alt+Up): the second one starts it.
              sequence =
                ch === ESC ? 'escape' : ch === '[' ? 'csi-start' : ch === 'O' ? 'ss3' : 'none'; // else Alt+key: dropped
              continue;
            }
            if (sequence === 'csi-start') {
              sequence = 'csi';
              if (ch === '[') continue; // the Linux console's F1 to F5 are ESC [ [ A to E
            }
            if (sequence === 'csi') {
              if (ch >= '@' && ch <= '~') sequence = 'none'; // the final byte; before it come parameters
              continue;
            }
            if (sequence === 'ss3') {
              sequence = 'none';
              continue;
            }
            if (ch === '\r' || ch === '\n') {
              if (settle(() => resolve(value))) lineBreak();
              return;
            }
            if (ch === CTRL_C || ch === CTRL_D) {
              if (settle(() => reject(cancelled()))) lineBreak();
              return;
            }
            if (BACKSPACE.has(ch)) {
              value = Array.from(value).slice(0, -1).join('');
            } else if (ch === ESC) {
              sequence = 'escape';
            } else if (ch >= ' ' && !(ch >= '\u007f' && ch <= '\u009f')) {
              value += ch;
            } // any other control character is ignored
          }
        } catch (cause) {
          // Nothing here is meant to throw. If it does, the read is over: it must not hang, and say nothing of the keys.
          settle(() =>
            reject(
              new CliError('could not read the password from the terminal', EXIT.BUG, { cause }),
            ),
          );
        }
      };
      onClosed = () =>
        void settle(() =>
          reject(new CliError('the input ended before the password was entered', EXIT.USAGE)),
        );
      onError = (cause) =>
        void settle(() =>
          reject(
            new CliError('could not read the password from the terminal', EXIT.BUG, { cause }),
          ),
        );
      stdin.on('data', onData);
      stdin.once('end', onClosed);
      stdin.once('close', onClosed);
      stdin.once('error', onError);
      stdin.resume();
    });
  } finally {
    if (onData) stdin.removeListener('data', onData);
    if (onClosed) {
      stdin.removeListener('end', onClosed);
      stdin.removeListener('close', onClosed);
    }
    if (onError) stdin.removeListener('error', onError);
    if (onData) stdin.pause(); // before raw mode goes off: nothing typed in between is read as keys
    if (rawTouched) {
      try {
        stdin.setRawMode(false);
      } catch {
        // Best effort: Node resets the terminal when the process ends, and what happened first is what to report.
      }
    }
  }
}

/** The first line of stdin, without its line ending (and without a byte order mark at the start). Not a terminal prompt. */
export async function readFirstLine(stdin: InputStream): Promise<string> {
  const decoder = new StringDecoder('utf8');
  let text = '';
  for await (const chunk of stdin) {
    text += typeof chunk === 'string' ? chunk : decoder.write(chunk as Buffer);
    const newline = text.indexOf('\n');
    // The line so far (all of it, once its end is in): the same answer however the input is cut into chunks.
    const line = clean(newline >= 0 ? text.slice(0, newline) : text);
    if (line.length > MAX_STDIN_LINE_CHARS) throw tooLong();
    if (newline >= 0) return line;
  }
  const line = clean(text + decoder.end());
  if (line.length > MAX_STDIN_LINE_CHARS) throw tooLong();
  return line;
}

function tooLong(): CliError {
  return new CliError('the first line of stdin is too long to be a password', EXIT.USAGE, {
    hint: 'pass only the password, on one line',
  });
}

/** A Windows editor or `echo` leaves a CR before the LF, and some a byte order mark at the very start. */
function clean(line: string): string {
  return line.replace(/^\ufeff/, '').replace(/\r$/, '');
}
