import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import type { FileInput } from '@pearnaly/facilioo';
import type { InputStream } from './deps.js';
import { CliError, codeOf, EXIT } from './errors.js';
import { localFileError, statEntry } from './local-files.js';

const MIB = 1024 * 1024;

/** The largest attachment, in bytes. A file is read into memory whole, and held there with a copy and a hash. */
export const MAX_ATTACHMENT_BYTES = 100 * MIB;

/** The most that the attachments of one write may add up to, in bytes: they are all held in memory together. */
export const MAX_ATTACHMENTS_TOTAL_BYTES = 200 * MIB;

/** A size in MiB with one decimal, rounded up, so that a size just over a limit does not read as exactly the limit. */
function mib(bytes: number): string {
  return `${(Math.ceil((bytes / MIB) * 10) / 10).toFixed(1)} MiB`;
}

const tooLarge = (name: string, size: number) =>
  new CliError(
    `attachment ${name} is too large: ${mib(size)}, and the limit is ${MAX_ATTACHMENT_BYTES / MIB} MiB`,
    EXIT.USAGE,
  );

const tooLargeTogether = (total: number) =>
  new CliError(
    `the attachments are too large together: ${mib(total)}, and the limit is ${MAX_ATTACHMENTS_TOTAL_BYTES / MIB} MiB`,
    EXIT.USAGE,
  );

/**
 * Reads local files to attach; paths are resolved against `cwd`. A file that is not there, is not a file, is too large
 * (alone, or together with the others), is named twice, or cannot be looked at or read is a mistake in the arguments or
 * on the machine (exit 4, design 5.1): the error says which and why, and is no bug. Every file is checked, by its stat, before
 * any is read. A file can grow between the stat and the read, so what was read is checked against the limits again, and
 * the total is kept with the sizes that were read.
 */
export async function readFileInputs(
  paths: string[],
  cwd: string,
  platform: NodeJS.Platform,
): Promise<FileInput[]> {
  const seen = new Set<string>();
  const found: { p: string; full: string; size: number }[] = [];
  let total = 0;
  for (const p of paths) {
    const full = resolve(cwd, p);
    // Windows paths differ in case only by how they were typed.
    const key = platform === 'win32' ? full.toLowerCase() : full;
    if (seen.has(key)) throw new CliError(`the same file is attached twice: ${p}`, EXIT.USAGE);
    seen.add(key);
    const info = statEntry(full, platform, 'read');
    if (!info) throw new CliError(`attachment not found: ${p}`, EXIT.USAGE);
    if (!info.isFile()) throw new CliError(`attachment is not a file: ${p}`, EXIT.USAGE);
    if (info.size > MAX_ATTACHMENT_BYTES) throw tooLarge(p, info.size);
    total += info.size;
    found.push({ p, full, size: info.size });
  }
  if (total > MAX_ATTACHMENTS_TOTAL_BYTES) throw tooLargeTogether(total);

  const inputs: FileInput[] = [];
  for (const { p, full, size } of found) {
    let bytes: Uint8Array;
    try {
      bytes = await readFile(full); // the client makes its own copy
    } catch (e) {
      throw localFileError(full, e, platform, 'read');
    }
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) throw tooLarge(p, bytes.byteLength);
    total += bytes.byteLength - size;
    if (total > MAX_ATTACHMENTS_TOTAL_BYTES) throw tooLargeTogether(total);
    inputs.push({ filename: basename(full), bytes });
  }
  return inputs;
}

/** The most text `--text -` reads from stdin, in bytes. No message comes near it; a file given by mistake does. */
export const MAX_TEXT_BYTES = MIB;

/**
 * All of stdin as UTF-8 text. One decoder sees every chunk, so a character that arrives in two pieces is whole; a
 * byte order mark at the start is dropped. More than MAX_TEXT_BYTES is refused (exit 4) before the chunk that would
 * go over is decoded or kept, without reading the rest, and so is what is not UTF-8: a message with replacement
 * characters in it must not be sent. A stdin that fails to be read (an error with a code, such as EIO) is exit 4 too.
 */
export async function readAll(stdin: InputStream): Promise<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  /** The decoder throws a TypeError for a byte sequence that is not UTF-8. */
  const decode = (chunk?: Uint8Array): string => {
    try {
      return decoder.decode(chunk, chunk ? { stream: true } : undefined);
    } catch (cause) {
      throw new CliError('the text on stdin is not valid UTF-8', EXIT.USAGE, {
        cause,
        hint: 'save the text as UTF-8 (not as Windows-1252 or another code page), then try again',
      });
    }
  };
  let text = '';
  let bytes = 0;
  try {
    for await (const chunk of stdin) {
      bytes +=
        typeof chunk === 'string'
          ? Buffer.byteLength(chunk, 'utf8')
          : (chunk as Uint8Array).byteLength;
      if (bytes > MAX_TEXT_BYTES) {
        throw new CliError('the text on stdin is longer than 1 MiB', EXIT.USAGE, {
          hint: 'send a shorter text',
        });
      }
      text += typeof chunk === 'string' ? chunk : decode(chunk as Uint8Array);
    }
    return text + decode();
  } catch (e) {
    if (e instanceof CliError) throw e;
    const code = codeOf(e);
    // The message of the original error can name paths; it stays as the cause.
    if (code !== undefined)
      throw new CliError(`cannot read the text from stdin: ${code}`, EXIT.USAGE, { cause: e });
    throw e;
  }
}

/** `-` means: read the text from stdin. There is nothing to read at a terminal, where it would wait for typing. */
export async function textArg(value: string, stdin: InputStream): Promise<string> {
  if (value !== '-') return value;
  if (stdin.isTTY) {
    throw new CliError('--text - reads the text from stdin, but stdin is a terminal', EXIT.USAGE, {
      hint: 'pipe the text in, or pass --text <text>',
    });
  }
  return readAll(stdin);
}
