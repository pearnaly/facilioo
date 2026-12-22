import { asciiLower, decodeEntities } from '../output.js';

/**
 * The `sourceId` that the portal gives a process feed entry that was made from a reply by e-mail. Observed on the live
 * portal (design 2.7); the API document does not name it. Entries of the management company have 5.
 */
export const MAIL_SOURCE_ID = 3;

/**
 * The one tag that the text of a reply by e-mail has on the live portal: `<br>`, `<br/>` or `<br />`, in any case. It is the
 * line break, and there is no other markup in these entries.
 */
const BR_TAG = /<br(?:\/| \/)?>/gi;

/** Every line break that text can hold once it is text: a raw one, and the ones that an entity or a Unicode separator makes. */
const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;

const FROM_PREFIX = 'von ';

/** The account that is logged in, as far as telling its entries apart needs it. */
export interface OwnAccount {
  id: number;
  /** The address of the account; none, or a blank one, means that no entry can be told by it. */
  email?: string | null;
}

/** The fields of a process feed entry that the rule reads. All of them are what the portal sent, so none can be trusted to be there. */
export interface FeedEntryFacts {
  creatorId?: unknown;
  sourceId?: unknown;
  text?: unknown;
}

/**
 * The lines of the text of a reply by e-mail, each without the blanks around it: the `<br>` tags are line breaks, the character
 * references are decoded, and the text is split at every line break. undefined when the text has any other `<`: it is not
 * the exact form that this rule accepts, and no tag is interpreted here (`htmlToText` drops a `<style>` or a `<script>`
 * block, a comment, and what a `<x …>` swallows, so a part of the text would not be looked at). A `&lt;` is not a `<` until
 * it is decoded, which is after the check.
 */
function mailLines(raw: string): string[] | undefined {
  const withBreaks = raw.replace(BR_TAG, '\n');
  if (withBreaks.includes('<')) return undefined;
  return decodeEntities(withBreaks)
    .split(LINE_BREAK)
    .map((line) => line.trim());
}

/**
 * The address in a line that is exactly `von <Name> (<address>):`, else undefined. The name has at least one character and may
 * have parentheses of its own, the address has none, and the parenthesis in front of it comes after a blank. This is
 * `^von (.+) \(([^()]*)\):$` without the backtracking: the address starts after the last `(` of the line.
 */
function fromLineAddress(line: string): string | undefined {
  if (!line.startsWith(FROM_PREFIX) || !line.endsWith('):')) return undefined;
  const open = line.lastIndexOf('(');
  // "von " (4), a name of one character at least, a blank, then the parenthesis.
  if (open < FROM_PREFIX.length + 2 || line[open - 1] !== ' ') return undefined;
  const address = line.slice(open + 1, -2);
  return address.includes(')') ? undefined : address;
}

/**
 * Whether the account itself wrote this entry of a process feed. Two ways, and nothing else counts:
 * - `creatorId` is the id of the account (the API names it as the account that wrote the entry);
 * - `creatorId` is not: a reply sent by e-mail has a technical account of the portal as its creator, `sourceId` 3, and,
 *   as observed on the live portal (design 2.7), the text starts with `von <Name> (<address>):`, a `<br />`, the subject, and
 *   the text (the only markup in it is `<br />`). The entry is the account's own when it has that source and, in the raw text:
 *   a. every `<` belongs to a `<br>`, `<br/>` or `<br />` (any case): any other tag, comment or block means that this is not
 *      such a text, and the entry is shown;
 *   b. the first line that is not empty, with the `<br>` tags as line breaks and the entities decoded, is exactly
 *      `von <Name> (<address>):` with the account's own address (compared without regard to the case of the letters A to Z,
 *      and not otherwise: the Kelvin sign is not a K, a look-alike letter is another letter);
 *   c. no later line ends in `):`, with an @ or without.
 *
 * The tool does not treat that line as proof of who wrote an entry, whatever it contains: the text of an entry is data from
 * outside, and the rule accepts it as the account's own only in this one exact form. Rule c is part of the form: a text with a
 * later line that ends in `):` is not the exact form, so it is shown. A reply of the account that has such a line of its own
 * ("Bitte beachten (siehe oben):", a quoted "von Hans (…):") is shown too, which is the safe direction. This is a convenience
 * for the listing of the inbox, not a security measure; `processes show --feed` shows every entry.
 *
 * If in doubt, it is not the account's own, so that it is shown. Everything here is linear in the length of the text.
 */
export function ownFeedEntry(entry: FeedEntryFacts, account: OwnAccount): boolean {
  if (typeof entry.creatorId === 'number' && entry.creatorId === account.id) return true;
  const mine = asciiLower(account.email?.trim() ?? '');
  if (mine === '') return false;
  if (entry.sourceId !== MAIL_SOURCE_ID || typeof entry.text !== 'string') return false;
  const lines = mailLines(entry.text);
  if (lines === undefined) return false;
  const first = lines.findIndex((line) => line !== '');
  if (first < 0) return false;
  const address = fromLineAddress(lines[first]!);
  if (address === undefined || asciiLower(address) !== mine) return false;
  for (let i = first + 1; i < lines.length; i += 1) if (lines[i]!.endsWith('):')) return false;
  return true;
}
