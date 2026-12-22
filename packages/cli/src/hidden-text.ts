import { CliError, EXIT } from './errors.js';

// What the person cannot see, or that changes what they see: C0 and C1 controls (but not a line break or a tab), the soft
// hyphen, the Arabic letter mark, the Mongolian vowel separator, zero-width and direction marks and isolates, the BOM, the
// variation selectors and the Unicode tag characters. In text written by third parties these can hide an instruction from the
// person who reads it (a variation selector or a tag character is shown as nothing, or as the character before it).
// The variation selectors are combining marks, and each is meant on its own here (the class is of single code points).
export const HIDDEN =
  // eslint-disable-next-line no-control-regex, no-misleading-character-class
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufe00-\ufe0f\ufeff\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;

/**
 * Characters that are drawn as a blank although they are no white space and no part of {@link HIDDEN}: the braille pattern blank
 * (U+2800) and the hangul fillers (U+115F, U+1160, U+3164, U+FFA0). A text made of them looks empty. Used only to decide whether
 * a text is empty: they are not taken out of a text.
 */
const BLANK_LOOKING = /[\u115f\u1160\u2800\u3164\uffa0]/g;

/**
 * True when nothing of `text` can be seen: it is empty, white space, or only characters of {@link HIDDEN} and
 * {@link BLANK_LOOKING}.
 */
export function hasNothingToSee(text: string): boolean {
  return text.toWellFormed().replace(HIDDEN, '').replace(BLANK_LOOKING, '').trim() === '';
}

/**
 * `text` itself, or exit 4 when it has nothing that can be seen (see {@link hasNothingToSee}): a message that looks empty
 * must not be sent. `what` is "text" or "subject". The client refuses an empty one too, but its check does not know
 * the characters that are shown as nothing.
 */
export function requireVisible(what: 'text' | 'subject', text: string): string {
  if (hasNothingToSee(text)) {
    throw new CliError(`${what} is empty: there is nothing in it that can be seen`, EXIT.USAGE, {
      hint: 'white space and characters that are shown as nothing do not count as a message',
    });
  }
  return text;
}
