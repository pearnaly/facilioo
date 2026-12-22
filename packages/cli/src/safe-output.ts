import type { Writable } from './deps.js';

/**
 * C0 controls except TAB and LF (a CR that is not part of CRLF is among them), DEL, the C1 controls,
 * and the bidirectional controls that can reorder or hide text (the Arabic letter mark among them).
 */
const DANGEROUS =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Text that is safe to send to a terminal. A portal sends titles, names and error texts, and an escape
 * sequence in one of them could retitle the window, plant a hyperlink, write the clipboard, or hide or
 * overwrite lines.
 *
 * CRLF becomes LF. Every other dangerous character is replaced by its visible escape text, `\uXXXX`
 * (lowercase hex, four digits), and everything else is left alone. The escape is a valid JSON string escape
 * and these characters only occur inside JSON strings, so `--json` output stays valid and loses nothing.
 * In text output the character shows up as text instead of acting on the terminal.
 */
export function terminalSafe(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(DANGEROUS, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * A stream whose every write passes through {@link terminalSafe}. `main()` wraps `stdout` and `stderr`
 * with it before anything else runs, so no command has to remember to filter what it prints.
 *
 * There is deliberately no way around it: a command that wrote raw bytes to the terminal would need a
 * new, explicit dependency of its own, not a flag on these streams.
 *
 * It filters each write on its own. A CR at the end of one write and the LF that starts the next are not
 * seen as a CRLF; the CR then shows as `\u000d`, which is harmless.
 */
export function safeWritable(sink: Writable): Writable {
  // `String` keeps a chunk that is not a string (the type forbids it) from reaching the terminal unfiltered.
  return {
    write: (chunk, callback) =>
      callback === undefined
        ? sink.write(terminalSafe(String(chunk)))
        : sink.write(terminalSafe(String(chunk)), callback),
  };
}
