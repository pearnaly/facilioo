import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  byCreated,
  byCreatedOldestFirst,
  cell,
  cellEnd,
  dateTime,
  day,
  htmlToText,
  newestFirst,
  oneLine,
  portalMidnight,
  table,
  toJson,
} from '../src/output.js';

describe('toJson', () => {
  it('prints null for what JSON cannot hold, instead of the text "undefined"', () => {
    expect(toJson(undefined)).toBe('null\n');
    expect(toJson(() => 1)).toBe('null\n');
    expect(toJson(Symbol('x'))).toBe('null\n');
    expect(toJson(null)).toBe('null\n');
    expect(toJson({ a: undefined, b: 1 })).toBe('{\n  "b": 1\n}\n');
    expect(toJson([undefined])).toBe('[\n  null\n]\n');
  });
});

/** No half of a surrogate pair (String.prototype.isWellFormed needs a newer lib than this project targets). */
const wellFormed = (s: string | undefined) =>
  !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s ?? '');

describe('table cells', () => {
  const one = (value: string, max: number) =>
    table([{ v: value }], [{ header: 'V', value: (r) => r.v, max }]).split('\n')[1];

  it('shortens by characters, never cutting an emoji in half', () => {
    const cut = one('😀'.repeat(20), 5);
    expect(cut).toBe(`${'😀'.repeat(4)}…`);
    expect(wellFormed(cut)).toBe(true);
    for (let max = 1; max <= 8; max += 1)
      expect(wellFormed(one('a😀b😀c😀d😀e', max)), `max ${max}`).toBe(true);
  });

  it('does not cut inside an emoji sequence or between a letter and its accent', () => {
    const family = '👨‍👩‍👧‍👦';
    expect(one(`${family}${family}${family}`, 2)).toBe(`${family}…`);
    expect(one('Ü'.normalize('NFD').repeat(5), 3)).toBe(`${'Ü'.normalize('NFD').repeat(2)}…`);
  });

  it('counts characters, not UTF-16 units: a text that fits is not shortened', () => {
    expect(one('😀'.repeat(10), 10)).toBe('😀'.repeat(10));
    expect(one('x'.repeat(10), 10)).toBe('x'.repeat(10));
    expect(one('x'.repeat(11), 10)).toBe(`${'x'.repeat(9)}…`);
  });
});

describe('htmlToText entities', () => {
  it('decodes numeric entities, decimal and hexadecimal', () => {
    expect(htmlToText('&#65;&#x42;&#X43; &#8364; &#x20AC; &#128512;')).toBe('ABC € € 😀');
    expect(htmlToText('a&#160;b&#xA0;c&nbsp;d')).toBe('a b c d');
    expect(htmlToText('a&#10;b&#9;c')).toBe('a\nb\tc');
  });

  it('leaves an entity as it is when it is not a valid character', () => {
    for (const bad of [
      '&#0;',
      '&#1;',
      '&#27;',
      '&#x1b;',
      '&#127;',
      '&#129;',
      '&#x8d;',
      '&#xD800;',
      '&#xDFFF;',
      '&#1114112;',
      '&#x110000;',
      '&#99999999999999999999;',
      '&#xZZ;',
      '&#;',
      '&#x;',
      '&#-5;',
    ]) {
      expect(htmlToText(`a${bad}b`), bad).toBe(`a${bad}b`);
    }
    expect(htmlToText('&#x10FFFF;').codePointAt(0)).toBe(0x10ffff);
  });

  it.each([
    ['auml', 'ä'],
    ['ouml', 'ö'],
    ['uuml', 'ü'],
    ['Auml', 'Ä'],
    ['Ouml', 'Ö'],
    ['Uuml', 'Ü'],
    ['szlig', 'ß'],
    ['euro', '€'],
    ['ndash', '–'],
    ['mdash', '—'],
    ['hellip', '…'],
    ['bdquo', '„'],
    ['ldquo', '“'],
    ['rdquo', '”'],
    ['lsquo', '‘'],
    ['rsquo', '’'],
    ['sbquo', '‚'],
    ['laquo', '«'],
    ['raquo', '»'],
    ['copy', '©'],
    ['reg', '®'],
    ['deg', '°'],
    ['sect', '§'],
    ['nbsp', ' '],
    ['lt', '<'],
    ['gt', '>'],
    ['quot', '"'],
    ['amp', '&'],
    ['apos', "'"],
  ])('decodes &%s;', (name, text) => {
    expect(htmlToText(`a&${name};b`)).toBe(`a${text}b`);
  });

  it('decodes once: an escaped ampersand never turns into a second entity', () => {
    expect(htmlToText('&amp;lt;')).toBe('&lt;');
    expect(htmlToText('&amp;#65;')).toBe('&#65;');
    expect(htmlToText('&amp;amp;')).toBe('&amp;');
    expect(htmlToText('&#38;lt;')).toBe('&lt;');
    expect(htmlToText('&#x26;#65;')).toBe('&#65;');
    // Decoded text is not tags either: a tag is only what was a tag before decoding.
    expect(htmlToText('&lt;b&gt;bold&lt;/b&gt;')).toBe('<b>bold</b>');
  });

  it('leaves unknown, misspelled and unterminated entities alone, and is case sensitive', () => {
    expect(htmlToText('&foo; &AUML; &auml &amp')).toBe('&foo; &AUML; &auml &amp');
    expect(htmlToText('R&D & Co; AT&T;')).toBe('R&D & Co; AT&T;');
  });

  it('keeps what it did before: tags, line breaks and lists', () => {
    expect(htmlToText('<p>Hallo&nbsp;<b>Welt</b></p><ul><li>a</li></ul>')).toBe('Hallo Welt\n- a');
    expect(htmlToText('Gr&uuml;&szlig;e<br/>Stra&szlig;e 1')).toBe('Grüße\nStraße 1');
  });
});

describe('htmlToText: carriage returns and Windows-1252 entities', () => {
  it('decodes a carriage return to nothing, so a CRLF written as entities gives one line feed', () => {
    expect(htmlToText('a&#13;&#10;b')).toBe('a\nb');
    expect(htmlToText('a&#xD;&#xA;b&#x0d;')).toBe('a\nb');
    expect(htmlToText('line&#13;')).toBe('line');
  });

  it('maps &#128; to &#159; to the characters of the HTML5 table (Windows-1252)', () => {
    const undefinedOnes = new Set([129, 141, 143, 144, 157]);
    const windows1252 = new TextDecoder('windows-1252'); // an independent source for the table
    let checked = 0;
    for (let cp = 128; cp <= 159; cp += 1) {
      const decimal = `&#${cp};`;
      const hex = `&#x${cp.toString(16)};`;
      if (undefinedOnes.has(cp)) {
        expect(htmlToText(`a${decimal}b`), decimal).toBe(`a${decimal}b`);
        expect(htmlToText(`a${hex}b`), hex).toBe(`a${hex}b`);
        continue;
      }
      const expected = windows1252.decode(Uint8Array.of(cp));
      expect(expected).not.toMatch(/[\u0080-\u009f]/);
      expect(htmlToText(`a${decimal}b`), decimal).toBe(`a${expected}b`);
      expect(htmlToText(`a${hex}b`), hex).toBe(`a${expected}b`);
      checked += 1;
    }
    expect(checked).toBe(27);
  });

  it('spells out the usual ones, as old portals write them', () => {
    expect(htmlToText('&#128; &#133; &#146; &#147;x&#148; &#150; &#151; &#153;')).toBe(
      '€ … ’ “x” – — ™',
    );
    expect(htmlToText('Gr&#252;&#223;e')).toBe('Grüße');
  });

  it('never produces a C1 control character from an entity', () => {
    for (let cp = 0x80; cp <= 0x9f; cp += 1)
      expect(htmlToText(`&#${cp};`)).not.toMatch(/[\u0080-\u009f]/);
  });
});

describe('table cells: the segmenter', () => {
  const original = Object.getOwnPropertyDescriptor(Intl, 'Segmenter')!;
  afterEach(() => {
    Object.defineProperty(Intl, 'Segmenter', original);
    vi.resetModules();
  });

  /** A fresh copy of output.ts, so its lazily created segmenter starts empty. */
  async function freshTable() {
    vi.resetModules();
    return (await import('../src/output.js')).table;
  }

  it('is created on first use, once, and not for cells that fit', async () => {
    let created = 0;
    class Counting extends original.value {
      constructor(...args: ConstructorParameters<typeof Intl.Segmenter>) {
        super(...args);
        created += 1;
      }
    }
    Object.defineProperty(Intl, 'Segmenter', { ...original, value: Counting });
    const freshTableFn = await freshTable();
    expect(created).toBe(0); // not at import
    const cut = (value: string, max: number) =>
      freshTableFn([{ v: value }], [{ header: 'V', value: (r) => r.v, max }]);
    cut('short', 60);
    cut('😀😀😀', 10);
    expect(created).toBe(0); // everything fitted
    cut('x'.repeat(30), 10);
    expect(created).toBe(1);
    cut('y'.repeat(30), 10);
    cut('😀'.repeat(30), 10);
    expect(created).toBe(1); // reused
  });

  it.each([
    ['is missing', undefined],
    [
      'throws',
      function Broken() {
        throw new Error('no ICU');
      },
    ],
  ])('falls back to code points when Intl.Segmenter %s', async (_name, replacement) => {
    Object.defineProperty(Intl, 'Segmenter', { ...original, value: replacement });
    const cutTable = await freshTable();
    const text = cutTable(
      [{ v: '😀'.repeat(20) }],
      [{ header: 'V', value: (r) => r.v, max: 5 }],
    ).split('\n')[1];
    expect(text).toBe(`${'😀'.repeat(4)}…`);
    expect(text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    // And a second call does not try to create it again.
    expect(
      cutTable([{ v: 'x'.repeat(20) }], [{ header: 'V', value: (r) => r.v, max: 5 }]).split(
        '\n',
      )[1],
    ).toBe('xxxx…');
  });
});

describe('htmlToText: what is not text', () => {
  it('takes linear time for tags that never close', () => {
    for (const html of [
      '<'.repeat(200_000),
      '<br'.repeat(70_000),
      '<li'.repeat(70_000),
      '<a '.repeat(70_000),
      '<!--'.repeat(50_000),
    ]) {
      const started = performance.now();
      htmlToText(html);
      expect(performance.now() - started, html.slice(0, 6)).toBeLessThan(200);
    }
    // blocks that do close, a great many of them
    const started = performance.now();
    expect(htmlToText(`${'<!---->'.repeat(100_000)}${'<style></style>'.repeat(30_000)}x`)).toBe(
      'x',
    );
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('leaves a "<" that opens no tag as it is', () => {
    expect(htmlToText('<<<b>x</b>')).toBe('<<x');
    expect(htmlToText('a <b> c')).toBe('a  c');
  });

  it('drops style and script blocks, comments and conditional comments with what they hold', () => {
    const word =
      '<html><head><meta charset=utf-8><style><!-- p.MsoNormal {margin:0cm} --></style>' +
      '<!--[if gte mso 9]><xml><o:OfficeDocumentSettings>junk</o:OfficeDocumentSettings></xml><![endif]-->' +
      '<SCRIPT type="text/javascript">alert(1)</SCRIPT></head><body><p class=MsoNormal>Guten Tag<o:p></o:p></p>' +
      '<!-- eine Notiz --><p>Bis bald</p></body></html>';
    const text = htmlToText(word);
    expect(text).toBe('Guten Tag\nBis bald');
    for (const never of ['MsoNormal', 'alert', 'junk', 'Notiz', 'margin'])
      expect(text).not.toContain(never);
  });

  it('drops the rest of the text after a block that is never closed', () => {
    expect(htmlToText('vorher<style>p{color:red}')).toBe('vorher');
    expect(htmlToText('vorher<script>alert(1)')).toBe('vorher');
    expect(htmlToText('vorher<!-- und dann nichts mehr')).toBe('vorher');
    expect(htmlToText('vorher<style>p{}</style')).toBe('vorher');
  });

  it('knows a style tag by its name only', () => {
    expect(htmlToText('a<styles>b</styles>c<scripture>d</scripture>')).toBe('abcd');
    expect(htmlToText('a<style\n type="text/css">p{}</style >b')).toBe('ab');
    // what is escaped is text, not markup
    expect(htmlToText('&lt;style&gt;p{}&lt;/style&gt;')).toBe('<style>p{}</style>');
    expect(htmlToText('<p>&lt;!-- kein Kommentar --&gt;</p>')).toBe('<!-- kein Kommentar -->');
  });

  it('puts every table row on a line of its own, with tabs between the cells', () => {
    const table =
      '<table><thead><tr><th>Nr</th><th>Name</th><th>Betrag</th></tr></thead>' +
      '<tbody><tr><td>1</td><td>M&uuml;ller</td><td>12,50&nbsp;&euro;</td></tr>' +
      '<tr><td>2</td><td></td><td>7</td></tr></tbody></table>';
    expect(htmlToText(table)).toBe('Nr\tName\tBetrag\n1\tMüller\t12,50 €\n2\t\t7');
    expect(htmlToText('<table><tr><td>a</td></tr><tr><td>b</td></tr></table>')).toBe('a\nb');
  });

  it('does not take a link for a list item', () => {
    expect(htmlToText('<link rel="x" href="y"><ul><li>eins</li></ul>')).toBe('- eins');
  });

  it('puts every list item on a line of its own, whether or not the item is closed', () => {
    expect(htmlToText('<ul><li>eins<li class="a">zwei</li></ul>')).toBe('- eins\n- zwei');
    expect(htmlToText('<ul><li>eins</li><li>zwei</li><li>drei</li></ul>')).toBe(
      '- eins\n- zwei\n- drei',
    );
    expect(htmlToText('Liste:<ul><li>a<li>b</ul>Danke')).toBe('Liste:\n- a\n- b\nDanke');
    expect(htmlToText('<ul><li>a</li></ul>danach')).toBe('- a\ndanach');
    expect(htmlToText('<ul><li><p>Absatz</p></li><li>nach</li></ul>')).toBe('- Absatz\n- nach');
    expect(htmlToText('<p>Hallo&nbsp;<b>Welt</b></p><ul><li>a</li></ul>')).toBe('Hallo Welt\n- a');
  });
});

describe('dates are shown in the portal time zone', () => {
  it('converts a value with a zone to Europe/Berlin', () => {
    expect(day('2026-11-29T23:00:00Z')).toBe('2026-11-30');
    expect(dateTime('2026-07-01T16:30:00Z')).toBe('2026-07-01 18:30');
    expect(dateTime('2026-07-01T16:30:00.123Z')).toBe('2026-07-01 18:30');
    expect(day('2026-12-19T19:30:00+05:00')).toBe('2026-12-19');
    expect(day('2026-12-20T00:30:00+05:00')).toBe('2026-12-19');
    expect(dateTime('2026-11-29T23:00:00-05:00')).toBe('2026-11-30 05:00');
    expect(day('2026-11-30T00:00:00+01:00')).toBe('2026-11-30');
    expect(day('2026-12-20T12:00:00z')).toBe('2026-12-20');
  });

  it('takes a value without a zone as written', () => {
    expect(day('2026-11-30T00:00:00')).toBe('2026-11-30');
    expect(day('2026-11-30T23:59:59')).toBe('2026-11-30');
    expect(dateTime('2026-11-30T18:00:00')).toBe('2026-11-30 18:00');
    expect(day('2026-11-30')).toBe('2026-11-30');
    expect(dateTime('2026-11-30')).toBe('2026-11-30');
  });

  it('follows the change to summer and winter time', () => {
    expect(dateTime('2026-03-29T00:30:00Z')).toBe('2026-03-29 01:30');
    expect(dateTime('2026-03-29T01:30:00Z')).toBe('2026-03-29 03:30');
    expect(dateTime('2026-10-25T00:30:00Z')).toBe('2026-10-25 02:30');
    expect(dateTime('2026-10-25T01:30:00Z')).toBe('2026-10-25 02:30');
    expect(day('2026-03-28T23:30:00Z')).toBe('2026-03-29');
  });

  it('shows a date or time the calendar does not have as it is written, not moved by a roll-over', () => {
    expect(day('2026-02-30T10:00:00Z')).toBe('2026-02-30');
    expect(dateTime('2026-02-30T10:00:00Z')).toBe('2026-02-30 10:00');
    expect(dateTime('2026-04-31T23:30:00+02:00')).toBe('2026-04-31 23:30');
    expect(dateTime('2026-02-29T10:00:00Z')).toBe('2026-02-29 10:00'); // 2026 is no leap year
    expect(dateTime('2026-13-01T10:00:00Z')).toBe('2026-13-01 10:00');
    expect(dateTime('2026-11-30T24:00:00Z')).toBe('2026-11-30 24:00');
    expect(dateTime('2026-11-30T10:60:00Z')).toBe('2026-11-30 10:60');
    expect(dateTime('2028-02-29T23:30:00Z')).toBe('2028-03-01 00:30'); // 2028 is a leap year
  });

  it('says nothing for what is no date', () => {
    for (const bad of [null, undefined, '', 'nonsense', '20261130', '30.11.2026']) {
      expect(day(bad)).toBe('');
      expect(dateTime(bad)).toBe('');
    }
  });
});

describe('byCreated', () => {
  const records = [
    { id: 1, created: '2026-12-01T10:00:00Z' },
    { id: 2, created: null },
    { id: 3, created: '2026-12-03T10:00:00Z' },
    { id: 4 },
    { id: 5, created: '2026-12-02T10:00:00Z' },
  ];

  it('sorts records newest first by their created time, those without one last', () => {
    expect([...records].sort(byCreated).map((r) => r.id)).toEqual([3, 5, 1, 2, 4]);
  });

  it('has an oldest-first counterpart for a feed that reads top to bottom, with those without a time first', () => {
    expect([...records].sort(byCreatedOldestFirst).map((r) => r.id)).toEqual([2, 4, 1, 5, 3]);
  });
});

describe('newestFirst', () => {
  const order = (...values: (string | null | undefined)[]) => [...values].sort(newestFirst);

  it('sorts a value without a zone as the Berlin wall-clock it is shown as', () => {
    // 2026-12-15T23:45:00Z shows as 00:45 on the 16th, so the zoneless 00:30 on the 16th is the older one
    expect(dateTime('2026-12-15T23:45:00Z')).toBe('2026-12-16 00:45');
    expect(order('2026-12-16T00:30:00', '2026-12-15T23:45:00Z')).toEqual([
      '2026-12-15T23:45:00Z',
      '2026-12-16T00:30:00',
    ]);
    expect(order('2026-12-15T23:45:00Z', '2026-12-16T00:30:00')).toEqual([
      '2026-12-15T23:45:00Z',
      '2026-12-16T00:30:00',
    ]);
    expect(order('2026-12-16T01:00:00', '2026-12-15T23:45:00Z')).toEqual([
      '2026-12-16T01:00:00',
      '2026-12-15T23:45:00Z',
    ]);
    // in summer the offset is two hours: 22:30Z is 00:30 on the 16th
    expect(order('2026-07-16T00:15:00', '2026-07-15T22:30:00Z', '2026-07-16T00:45:00')).toEqual([
      '2026-07-16T00:45:00',
      '2026-07-15T22:30:00Z',
      '2026-07-16T00:15:00',
    ]);
    // a date alone is midnight; seconds count
    expect(order('2026-12-16', '2026-12-15T23:00:01Z', '2026-12-15T23:00:00Z')).toEqual([
      '2026-12-15T23:00:01Z',
      '2026-12-16',
      '2026-12-15T23:00:00Z',
    ]);
  });

  it('puts a value the calendar does not have last, like text that is no date', () => {
    expect(order('2026-02-30T10:00:00Z', '2026-01-01', '2026-02-30', 'x')).toEqual([
      '2026-01-01',
      'x',
      '2026-02-30T10:00:00Z',
      '2026-02-30',
    ]);
  });

  it('sorts by the moment, not by the text', () => {
    expect(
      order('2026-07-01T10:00:00+02:00', '2026-07-01T09:00:00Z', '2026-07-01T07:30:00Z'),
    ).toEqual(['2026-07-01T09:00:00Z', '2026-07-01T10:00:00+02:00', '2026-07-01T07:30:00Z']);
    expect(order('2026-05-02', '2026-11-30T00:00:00', '2025-12-31T23:59:59Z')).toEqual([
      '2026-11-30T00:00:00',
      '2026-05-02',
      '2025-12-31T23:59:59Z',
    ]);
  });

  it('puts what has no date after what has one, in a fixed order', () => {
    const sorted = order(undefined, '2026-01-01', null, 'b', '', 'a', '2026-02-01');
    expect(sorted.slice(0, 4)).toEqual(['2026-02-01', '2026-01-01', 'b', 'a']);
    expect(sorted.slice(4).every((v) => !v)).toBe(true);
    expect(order('a', 'b', 'a')).toEqual(order('a', 'a', 'b'));
  });
});

describe('oneLine', () => {
  it('makes every kind of line break and run of white space one space, and cuts nothing', () => {
    expect(oneLine('a\nb\r\nc\rd\u0085e\u2028f\u2029g\vh\fi\tj  k')).toBe('a b c d e f g h i j k');
    expect(oneLine('  x  ')).toBe('x');
    expect(oneLine('y'.repeat(500))).toBe('y'.repeat(500));
    expect(oneLine(null)).toBe('');
    expect(oneLine(undefined)).toBe('');
  });
});

describe('cell and cellEnd', () => {
  it('make one line of what is given, and cut it to a number of characters', () => {
    expect(cell('a\n  b\tc', 20)).toBe('a b c');
    expect(cell('abcdefgh', 5)).toBe('abcd…');
    expect(cell('abcde', 5)).toBe('abcde');
    expect(cell(null, 5)).toBe('');
  });

  it('cellEnd keeps the end and cuts the start, with the ellipsis in front', () => {
    expect(cellEnd('abcdefgh', 5)).toBe('…efgh');
    expect(cellEnd('abcde', 5)).toBe('abcde');
    expect(cellEnd(' a \n b ', 5)).toBe('a b');
    expect(cellEnd(undefined, 5)).toBe('');
  });

  it('cellEnd never cuts through a character as a reader sees it', () => {
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
    expect(cellEnd(`abc${family}`, 2)).toBe(`…${family}`);
    expect(cellEnd('abce\u0301', 3)).toBe('…ce\u0301'); // the e and its accent stay together
  });
});

describe('the start of a day in the portal time zone', () => {
  const at = (date: string) => new Date(portalMidnight(date)).toISOString();

  it('is an hour before midnight UTC in winter and two hours before in summer', () => {
    expect(at('2026-12-01')).toBe('2026-11-30T23:00:00.000Z');
    expect(at('2026-07-01')).toBe('2026-06-30T22:00:00.000Z');
  });

  it('follows the clocks on the days they change: midnight is before the change', () => {
    expect(at('2026-03-29')).toBe('2026-03-28T23:00:00.000Z');
    expect(at('2026-03-30')).toBe('2026-03-29T22:00:00.000Z');
    expect(at('2026-10-25')).toBe('2026-10-24T22:00:00.000Z');
    expect(at('2026-10-26')).toBe('2026-10-25T23:00:00.000Z');
  });

  it('is the moment that day() reads back as that day, and the one before as the day before', () => {
    for (const date of [
      '2026-01-01',
      '2026-03-29',
      '2026-03-30',
      '2026-07-15',
      '2026-10-25',
      '2026-10-26',
      '2026-12-31',
    ]) {
      const start = portalMidnight(date);
      expect(day(new Date(start).toISOString()), date).toBe(date);
      expect(day(new Date(start - 1000).toISOString()), date).not.toBe(date);
    }
  });

  it('does not break for very old years: where the formatter cannot be read it is UTC midnight', () => {
    expect(at('0001-01-01')).toBe('0001-01-01T00:00:00.000Z');
    expect(at('0999-06-01')).toBe('0999-06-01T00:00:00.000Z');
    expect(Number.isFinite(portalMidnight('1000-01-01'))).toBe(true); // the moment before it is in the year 999
    expect(Number.isFinite(portalMidnight('1001-01-01'))).toBe(true);
    expect(Number.isFinite(portalMidnight('1900-01-01'))).toBe(true);
    expect(at('9999-12-31')).toBe('9999-12-30T23:00:00.000Z');
  });
});

describe('dates in a runtime without time zone data', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('falls back to the UTC cut, and sorts by it', async () => {
    vi.resetModules();
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function () {
      throw new RangeError('Invalid time zone specified: Europe/Berlin');
    } as never);
    const fresh = await import('../src/output.js');
    expect(fresh.day('2026-11-29T23:00:00Z')).toBe('2026-11-29');
    expect(fresh.dateTime('2026-07-01T16:30:00Z')).toBe('2026-07-01 16:30');
    expect(fresh.dateTime('2026-07-01T16:30:00+02:00')).toBe('2026-07-01 14:30');
    // what is written stays as written
    expect(fresh.dateTime('2026-11-30T18:00:00')).toBe('2026-11-30 18:00');
    expect(['2026-12-16T00:30:00', '2026-12-15T23:45:00Z'].sort(fresh.newestFirst)).toEqual([
      '2026-12-16T00:30:00',
      '2026-12-15T23:45:00Z',
    ]);
  });

  it('takes UTC midnight for the start of a day', async () => {
    vi.resetModules();
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function () {
      throw new RangeError('Invalid time zone specified: Europe/Berlin');
    } as never);
    const fresh = await import('../src/output.js');
    expect(new Date(fresh.portalMidnight('2026-12-01')).toISOString()).toBe(
      '2026-12-01T00:00:00.000Z',
    );
    expect(new Date(fresh.portalMidnight('2026-07-01')).toISOString()).toBe(
      '2026-07-01T00:00:00.000Z',
    );
  });

  it('takes UTC midnight when the formatter answers with something that is not a date', async () => {
    vi.resetModules();
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function () {
      return {
        formatToParts: () =>
          Object.entries({
            year: '99999',
            month: '01',
            day: '01',
            hour: '00',
            minute: '00',
            second: '00',
          }).map(([type, value]) => ({ type, value })),
      };
    } as never);
    const fresh = await import('../src/output.js');
    expect(new Date(fresh.portalMidnight('2026-12-01')).toISOString()).toBe(
      '2026-12-01T00:00:00.000Z',
    );
  });

  it('does not break when Intl is missing altogether', async () => {
    vi.resetModules();
    vi.stubGlobal('Intl', undefined);
    const fresh = await import('../src/output.js');
    expect(fresh.dateTime('2026-07-01T16:30:00Z')).toBe('2026-07-01 16:30');
    expect(new Date(fresh.portalMidnight('2026-12-01')).toISOString()).toBe(
      '2026-12-01T00:00:00.000Z',
    );
    vi.unstubAllGlobals();
  });
});
