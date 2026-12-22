import { CliError, EXIT } from './errors.js';

/**
 * A value that may be given once. A command that sends at once cannot let an option that is given twice, of which the last
 * would win in silence, go by: it is refused (exit 4, before any request). Commander hands over the earlier value as
 * `previous`. A CliError thrown here is not caught by commander: it reaches main(), which prints it and exits with its code.
 */
export const once =
  <T = string>(name: string, parse: (value: string) => T = (v) => v as T) =>
  (value: string, previous: T | undefined): T => {
    if (previous !== undefined)
      throw new CliError(`${name} was given more than once; give it once`, EXIT.USAGE);
    return parse(value);
  };

/**
 * Whether a value that was typed for an option that takes one is really the next option: commander gives an option that
 * needs a value whatever follows it, so `--text --dry-run` would send the text "--dry-run". A shell can bring that about
 * by itself: Windows PowerShell 5.1 drops an empty argument, so `--text "" --dry-run` arrives as `--text --dry-run`. Taken as
 * missing: anything that starts with `--`, and `-h` (help). So is an em dash or an en dash followed directly by a letter
 * (`—dry-run`): that is what a word processor or an autocorrecting chat makes of `--dry-run`. A lone `-` (stdin),
 * `- Punkt 1`, `-5 Grad`, and a dash followed by a space or a digit (`— Punkt 1`, `–5 Grad`) are texts.
 */
export const looksLikeOption = (value: string): boolean =>
  value.startsWith('--') || value === '-h' || /^[\u2013\u2014]\p{L}/u.test(value);

/**
 * The parser of `--text` and `--subject`: given once, and refused (exit 4) when the value looks like the next option, as it
 * does when the real value went missing. Nothing the person typed is echoed back. A subject of `-` is refused too: only
 * `--text -` reads from stdin, so `--subject -` can only be a subject that went missing.
 */
export function freeText(
  name: '--text' | '--subject',
): (value: string, previous?: string) => string {
  const what = name === '--text' ? 'text' : 'subject';
  return once(name, (value) => {
    if (name === '--subject' && value === '-')
      throw new CliError(
        'the subject after --subject seems to be missing: "-" is no subject',
        EXIT.USAGE,
        { hint: 'only --text reads from stdin, with "-"; give the subject itself' },
      );
    if (!looksLikeOption(value)) return value;
    throw new CliError(
      `the ${what} after ${name} seems to be missing: the value looks like an option`,
      EXIT.USAGE,
      {
        hint:
          'a shell can drop an empty argument, and the next option is then taken for the value' +
          (name === '--text'
            ? '; to send a text that really starts like this, pipe it in and pass --text -'
            : ''),
      },
    );
  });
}

/** The parser of `--attach`, which may be repeated: a file whose name starts with `--` is refused as a missing value. */
export function attachPath(value: string, previous: string[]): string[] {
  if (looksLikeOption(value)) {
    throw new CliError(
      `the file after --attach seems to be missing: the value looks like an option`,
      EXIT.USAGE,
      {
        hint: 'a shell can drop an empty argument; for a file whose name starts like an option, give its path as ./<name>',
      },
    );
  }
  return [...previous, value];
}
