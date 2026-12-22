export interface Column<T> {
  header: string;
  value: (row: T) => unknown;
  max?: number;
}

let segmenter: Intl.Segmenter | null | undefined; // undefined: not made yet; null: this runtime has none

/** The characters of `text` as a reader sees them: an emoji sequence or a letter with its accent is one. */
function characters(text: string): string[] {
  if (segmenter === undefined) {
    // Made on first use, because most runs never cut a cell. Without Intl.Segmenter, whole code points are the best left.
    try {
      segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
    } catch {
      segmenter = null;
    }
  }
  return segmenter ? Array.from(segmenter.segment(text), (part) => part.segment) : Array.from(text);
}

/**
 * The text as one line, whole: every run of white space (line breaks, tabs, the line and paragraph separators, and the
 * next-line character, which \s leaves out) is one space, and none is left at either end; empty for nothing. Text from the
 * portal cannot then start a line of its own.
 */
export const oneLine = (v: unknown): string =>
  v === null || v === undefined
    ? ''
    : String(v)
        .replace(/[\s\u0085]+/g, ' ')
        .trim();

/**
 * One table cell on one line, at most `max` characters. It counts and cuts whole characters as a reader sees them
 * (an emoji, an emoji sequence, a letter with its accent), never half of one.
 */
export function cell(v: unknown, max = 60): string {
  const s = oneLine(v);
  if (s.length <= max) return s; // no more characters than UTF-16 units
  const chars = characters(s);
  return chars.length > max ? `${chars.slice(0, Math.max(max - 1, 0)).join('')}…` : s;
}

/**
 * Like {@link cell}, but keeps the end and cuts the start, with the ellipsis in front: for a path, whose last part says the
 * most.
 */
export function cellEnd(v: unknown, max = 60): string {
  const s = oneLine(v);
  if (s.length <= max) return s;
  const chars = characters(s);
  return chars.length > max ? `…${chars.slice(chars.length - Math.max(max - 1, 0)).join('')}` : s;
}

export function table<T>(rows: T[], columns: Column<T>[]): string {
  if (rows.length === 0) return '(none)\n';
  const cells = rows.map((r) => columns.map((c) => cell(c.value(r), c.max)));
  const widths = columns.map((c, i) =>
    Math.max(c.header.length, ...cells.map((row) => row[i]!.length)),
  );
  const line = (values: string[]) =>
    values
      .map((v, i) => (i === values.length - 1 ? v : v.padEnd(widths[i]!)))
      .join('  ')
      .trimEnd();
  return `${[line(columns.map((c) => c.header)), ...cells.map(line)].join('\n')}\n`;
}

export function kv(entries: [string, unknown][]): string {
  const shown = entries.filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (shown.length === 0) return '';
  const width = Math.max(...shown.map(([k]) => k.length));
  return `${shown.map(([k, v]) => `${k.padEnd(width)}  ${String(v)}`).join('\n')}\n`;
}

const NOISE = new Set([
  'created',
  'lastModified',
  'deleted',
  'externalId',
  'externalIdOld',
  'externalOldId',
]);

/** A table of the first row's simple fields (at most 6), for records whose fields vary by portal. */
export function autoTable(rows: object[]): string {
  const first = rows[0] as Record<string, unknown> | undefined;
  if (!first) return '(none)\n';
  const keys = Object.keys(first)
    .filter((k) => !NOISE.has(k) && ['string', 'number', 'boolean'].includes(typeof first[k]))
    .slice(0, 6);
  return table(
    rows as Record<string, unknown>[],
    keys.map((k) => ({
      header: k.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase(),
      value: (r) => r[k],
    })),
  );
}

export function field(o: object, key: string): unknown {
  return (o as Record<string, unknown>)[key];
}

/** JSON for `--json`. Something JSON cannot hold (undefined, a function) prints as null, not as the text "undefined". */
export function toJson(v: unknown): string {
  const text: string | undefined = JSON.stringify(v, null, 2);
  return `${text ?? 'null'}\n`;
}

/** The portal's time zone: the API sends a date-only value as Berlin midnight in UTC, so a plain UTC cut shows the day before. */
const PORTAL_ZONE = 'Europe/Berlin';

// A date, and perhaps a time with seconds and a zone. Read from the start of the text; what follows is of no interest.
const MOMENT =
  /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})(?:[T ](?<hour>\d{2}):(?<minute>\d{2})(?::(?<second>\d{2})(?:[.,]\d+)?)?(?<zone>Z|[+-]\d{2}(?::?\d{2})?)?)?/i;

let portalClock: Intl.DateTimeFormat | null | undefined; // undefined: not made yet; null: this runtime cannot do it

/** The formatter for the portal's time zone, or null when this runtime has none (no Intl, or no data for the zone). */
function portalFormat(): Intl.DateTimeFormat | null {
  if (portalClock === undefined) {
    // Made on first use, like the segmenter above. Without full ICU data, or without Intl at all, it cannot be made.
    try {
      portalClock = new Intl.DateTimeFormat('en-CA', {
        timeZone: PORTAL_ZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      });
    } catch {
      portalClock = null;
    }
  }
  return portalClock;
}

/**
 * The date and the time of day (HH:MM:SS) in the portal's time zone at this moment (ms since the epoch). A runtime without
 * the zone gets the UTC date and time instead: the day can then be the one before, which is what the portal's own
 * date-only values would show to a plain UTC cut, but nothing breaks.
 */
function inPortalZone(ms: number): { date: string; time: string } {
  const part: Record<string, string> = {};
  for (const { type, value } of portalFormat()?.formatToParts(ms) ?? []) part[type] = value;
  if (
    ['year', 'month', 'day', 'hour', 'minute', 'second'].every((type) =>
      /^\d+$/.test(part[type] ?? ''),
    )
  ) {
    return {
      date: `${part.year}-${part.month}-${part.day}`,
      time: `${part.hour}:${part.minute}:${part.second}`,
    };
  }
  const utc = new Date(ms).toISOString();
  return { date: utc.slice(0, 10), time: utc.slice(11, 19) };
}

/**
 * The moment (ms since the epoch) at which the day `date` (YYYY-MM-DD, a day the calendar has) begins in the portal's time
 * zone: for 2026-12-01 that is 2026-11-30T23:00:00Z, in summer an hour earlier. A runtime without the zone gets UTC midnight,
 * the same fallback as {@link day}, since its notion of the zone is UTC.
 */
export function portalMidnight(date: string): number {
  const utcMidnight = Date.parse(`${date}T00:00:00Z`);
  // How far the zone is ahead of UTC at an instant: its wall-clock read as if it were UTC, minus the instant.
  const aheadAt = (ms: number): number => {
    const { date: d, time } = inPortalZone(ms);
    return Date.parse(`${d}T${time}Z`) - ms;
  };
  // The offset is that of the instant looked for, which is not known yet: ask at UTC midnight, then again at the result. The
  // clocks change at 01:00 UTC, never between the two moments, so the second answer is the final one.
  const first = aheadAt(utcMidnight);
  // Where an answer is no number, UTC midnight stands in, as it does without the zone: the formatter writes a year before 1000
  // without its leading zeros, which Date.parse cannot read (and the second look can land in such a year), and nobody asks for
  // such a day on purpose.
  if (!Number.isFinite(first)) return utcMidnight;
  const result = utcMidnight - aheadAt(utcMidnight - first);
  return Number.isFinite(result) ? result : utcMidnight;
}

/** Minutes east of UTC that a `Z`, `+01:00`, `+0100` or `+01` says. */
function offsetMinutes(zone: string): number {
  if (zone.toUpperCase() === 'Z') return 0;
  const digits = zone.slice(1).replace(':', '');
  const minutes = Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2) || 0);
  return zone.startsWith('-') ? -minutes : minutes;
}

interface Moment {
  /** YYYY-MM-DD */
  date: string;
  /** HH:MM:SS; missing for a date alone */
  time: string | undefined;
  /** False for a date or time the calendar or the clock does not have (2026-02-30, 24:00): it is shown as written, and not sorted. */
  real: boolean;
}

/**
 * What a timestamp from the portal says: a value with a zone (`Z` or an offset) in the portal's time zone, a value
 * without one as it is written (the portal's wall-clock, as far as anyone can tell). A date or time that the calendar or
 * the clock does not have is shown as written, never moved by a roll-over to another day. Undefined for text that does
 * not start with a date.
 */
function readMoment(iso: string | null | undefined): Moment | undefined {
  const g = (iso ? MOMENT.exec(iso) : null)?.groups;
  if (!g) return undefined;
  const [year, month, dayOfMonth, hour, minute, second] = [
    g.year,
    g.month,
    g.day,
    g.hour ?? '0',
    g.minute ?? '0',
    g.second ?? '0',
  ].map(Number) as [number, number, number, number, number, number];
  const naive = new Date(Date.UTC(year, month - 1, dayOfMonth, hour, minute, second));
  // The date reads back as it was written only if the calendar has it (Date.UTC rolls 02-30 over to 03-02, and treats years 0 to 99 as 19xx).
  const real =
    naive.getUTCFullYear() === year &&
    naive.getUTCMonth() === month - 1 &&
    naive.getUTCDate() === dayOfMonth &&
    naive.getUTCHours() === hour &&
    naive.getUTCMinutes() === minute &&
    naive.getUTCSeconds() === second;
  if (g.zone !== undefined && g.hour !== undefined && real) {
    return { ...inPortalZone(naive.getTime() - offsetMinutes(g.zone) * 60_000), real };
  }
  return {
    date: `${g.year}-${g.month}-${g.day}`,
    time: g.hour === undefined ? undefined : `${g.hour}:${g.minute}:${g.second ?? '00'}`,
    real,
  };
}

/** The day, as YYYY-MM-DD, in the portal's time zone; empty for what is no date. */
export function day(iso: string | null | undefined): string {
  return readMoment(iso)?.date ?? '';
}

/** The day and the time, as YYYY-MM-DD HH:MM, in the portal's time zone (the day alone for a date without a time); empty for what is no date. */
export function dateTime(iso: string | null | undefined): string {
  const m = readMoment(iso);
  return m ? (m.time === undefined ? m.date : `${m.date} ${m.time.slice(0, 5)}`) : '';
}

/**
 * What a timestamp sorts by: the date and time as shown (YYYY-MM-DDTHH:MM:SS, in the portal's time zone for a value with a
 * zone, as written for one without, a date alone being midnight), so that the order agrees with what the person reads.
 * Undefined for what is no timestamp, and for a date or time that does not exist.
 *
 * Two different moments can have the same key, or the wrong order: the hour from 02:00 to 03:00 is repeated when the
 * clocks go back in October, so 02:30 CEST and 02:30 CET (and a value written without a zone in that hour) cannot be told
 * apart. That is ambiguous in the value itself, and the text breaks the tie.
 */
function sortKey(iso: string | null | undefined): string | undefined {
  const m = readMoment(iso);
  return m?.real ? `${m.date}T${m.time ?? '00:00:00'}` : undefined;
}

/**
 * For `sort`: the newest timestamp first, by what is displayed (see `sortKey`). What has no timestamp comes last, and the
 * rest of the order (between equal keys, and among what is no timestamp) is by the text, larger first, so it is fixed.
 */
export function newestFirst(a: string | null | undefined, b: string | null | undefined): number {
  const x = sortKey(a);
  const y = sortKey(b);
  if ((x === undefined) !== (y === undefined)) return x === undefined ? 1 : -1;
  if (x !== undefined && y !== undefined && x !== y) return x < y ? 1 : -1;
  const s = a ?? '';
  const t = b ?? '';
  return s < t ? 1 : s > t ? -1 : 0;
}

/** For `sort`: newest first by the `created` time of a record; a record without one comes last. */
export const byCreated = <T extends { created?: string | null }>(a: T, b: T): number =>
  newestFirst(a.created, b.created);

/** For `sort`: oldest first by the `created` time of a record (a feed reads from the top down); a record without one comes first. */
export const byCreatedOldestFirst = <T extends { created?: string | null }>(a: T, b: T): number =>
  byCreated(b, a);

const NAMED_ENTITIES = new Map<string, string>(
  Object.entries({
    nbsp: ' ',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    amp: '&',
    auml: 'ä',
    ouml: 'ö',
    uuml: 'ü',
    Auml: 'Ä',
    Ouml: 'Ö',
    Uuml: 'Ü',
    szlig: 'ß',
    euro: '€',
    ndash: '–',
    mdash: '—',
    hellip: '…',
    bdquo: '„',
    ldquo: '“',
    rdquo: '”',
    lsquo: '‘',
    rsquo: '’',
    sbquo: '‚',
    laquo: '«',
    raquo: '»',
    copy: '©',
    reg: '®',
    deg: '°',
    sect: '§',
  }),
);

/** A character a numeric entity may produce: text, not a control character, and a real code point. */
function isTextCodePoint(cp: number): boolean {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    (cp >= 0x20 && cp <= 0x7e) ||
    (cp >= 0xa0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff))
  );
}

/** What &#128; to &#159; mean in HTML: the Windows-1252 characters. undefined: no character, the entity stays as written. */
const WINDOWS_1252: readonly (number | undefined)[] = [
  0x20ac,
  undefined,
  0x201a,
  0x0192,
  0x201e,
  0x2026,
  0x2020,
  0x2021, // 128-135
  0x02c6,
  0x2030,
  0x0160,
  0x2039,
  0x0152,
  undefined,
  0x017d,
  undefined, // 136-143
  undefined,
  0x2018,
  0x2019,
  0x201c,
  0x201d,
  0x2022,
  0x2013,
  0x2014, // 144-151
  0x02dc,
  0x2122,
  0x0161,
  0x203a,
  0x0153,
  undefined,
  0x017e,
  0x0178, // 152-159
];

// At most eight digits: more cannot be a code point. Anything that does not match stays as it is.
const ENTITY = /&(#[0-9]{1,8}|#[xX][0-9a-fA-F]{1,8}|[A-Za-z][A-Za-z0-9]*);/g;

/**
 * `text` with its character references decoded (`&amp;`, `&#10;`, `&#x2028;`), one pass, so that what an entity decodes to is
 * never decoded again. A reference that is not one stays as it is. Linear in the length of the text.
 */
export function decodeEntities(text: string): string {
  return text.replace(ENTITY, decodeEntity);
}

function decodeEntity(whole: string, body: string): string {
  if (!body.startsWith('#')) return NAMED_ENTITIES.get(body) ?? whole;
  const hex = body[1] === 'x' || body[1] === 'X';
  const cp = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
  if (cp === 0x0d) return ''; // so that a CRLF written as entities is one line break
  if (cp >= 0x80 && cp <= 0x9f) {
    const mapped = WINDOWS_1252[cp - 0x80];
    return mapped === undefined ? whole : String.fromCodePoint(mapped);
  }
  if (!isTextCodePoint(cp)) return whole;
  return cp === 0xa0 ? ' ' : String.fromCodePoint(cp); // like &nbsp;
}

/**
 * Lower case for the letters A to Z only. An index into the result is an index into the original, and two texts that are the
 * same after it differ in the case of those letters and in nothing else: `toLowerCase` also folds characters that are not
 * those letters (the Kelvin sign U+212A becomes a `k`, the ASCII letter, which is another character).
 */
export const asciiLower = (text: string): string =>
  text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

const BLOCKS = [
  { open: '<style', close: '</style' },
  { open: '<script', close: '</script' },
];

const isNameCharacter = (c: string | undefined): boolean => c !== undefined && /[a-z0-9]/.test(c);

/**
 * Takes out comments (conditional comments are comments), and style and script blocks, with what they hold. It looks
 * at each "<" once, with `indexOf` and `startsWith`, so a long run of them costs no more than other text. A block that is
 * never closed takes the rest of the text with it.
 */
function dropBlocks(html: string): string {
  const lower = asciiLower(html);
  const kept: string[] = [];
  let from = 0; // where the text that is kept so far ends
  let at = lower.indexOf('<');
  while (at >= 0) {
    let end: number | undefined; // just after the block that starts here, if one does
    if (lower.startsWith('<!--', at)) {
      const close = lower.indexOf('-->', at + 2);
      end = close < 0 ? html.length : close + 3;
    } else {
      for (const { open, close } of BLOCKS) {
        if (!lower.startsWith(open, at) || isNameCharacter(lower[at + open.length])) continue;
        let closing = lower.indexOf(close, at + open.length);
        while (closing >= 0 && isNameCharacter(lower[closing + close.length]))
          closing = lower.indexOf(close, closing + 1);
        const tagEnd = closing < 0 ? -1 : lower.indexOf('>', closing);
        end = tagEnd < 0 ? html.length : tagEnd + 1;
        break;
      }
    }
    if (end === undefined) {
      at = lower.indexOf('<', at + 1);
      continue;
    }
    kept.push(html.slice(from, at));
    from = end;
    at = lower.indexOf('<', end);
  }
  kept.push(html.slice(from));
  return kept.join('');
}

const TAG_NAME = /^<(\/?)([A-Za-z][A-Za-z0-9]*)/;

/** A tag is a "<", then no "<" or ">", then a ">": the "[^<>]" keeps a long run of "<" from being scanned again and again. */
const TAG = /<[^<>]*>/g;

export function htmlToText(html: string | null | undefined): string {
  if (!html) return '';
  const text = dropBlocks(html);
  const out: string[] = [];
  let atLineStart = true; // nothing but spaces since the last line break
  let cellsInRow = 0;
  const put = (piece: string): void => {
    out.push(piece);
    if (piece !== '') atLineStart = piece.endsWith('\n') || (atLineStart && piece.trim() === '');
  };
  /** Ends the line, unless nothing is on it. */
  const endLine = (): void => {
    if (!atLineStart) put('\n');
  };
  let from = 0;
  for (const tag of text.matchAll(TAG)) {
    const between = text.slice(from, tag.index);
    from = tag.index + tag[0].length;
    if (between !== '') put(between);
    const m = TAG_NAME.exec(tag[0]);
    const closing = m?.[1] === '/';
    const name = m?.[2]?.toLowerCase() ?? '';
    if (name === 'br') {
      if (!closing) put('\n');
    } else if (name === 'li') {
      // One item to a line, closed or not: an item starts on a line of its own and ends the one before it.
      endLine();
      if (!closing) put('- ');
    } else if (name === 'ul' || name === 'ol') {
      if (closing) endLine(); // what follows a list is not part of its last item
    } else if (name === 'p' || name === 'div' || /^h\d$/.test(name)) {
      if (closing) put('\n');
    } else if (name === 'tr') {
      cellsInRow = 0;
      if (closing) endLine();
    } else if ((name === 'td' || name === 'th') && !closing && cellsInRow++ > 0) {
      put('\t');
    }
  }
  put(text.slice(from));
  return (
    out
      .join('')
      // One pass over the text, so what an entity decodes to is never decoded again (&amp;lt; is &lt;, not <).
      .replace(ENTITY, decodeEntity)
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}

export const READ_STATUS: Record<number, string> = { 0: 'unread', 1: 'accepted', 2: 'rejected' };
export const ATTENDANCE_LABEL: Record<number, string> = {
  1: 'online',
  2: 'on site',
  3: 'represented',
  4: 'not taking part',
};

export function label(map: Record<number, string>, v: unknown): string {
  return typeof v === 'number' ? (map[v] ?? String(v)) : '';
}
