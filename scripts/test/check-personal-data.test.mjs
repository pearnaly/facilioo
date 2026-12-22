import { describe, expect, it } from 'vitest';
import {
  checkPatterns,
  findPersonalData,
  findUnreadable,
  parsePatterns,
} from '../check-personal-data.mjs';

describe('parsePatterns', () => {
  it('skips blank lines and comments', () => {
    expect(parsePatterns('# c\n\nFoo Bar\n  baz  \n')).toEqual(['Foo Bar', 'baz']);
  });
});

describe('checkPatterns', () => {
  it('accepts ordinary patterns', () => {
    expect(checkPatterns(['Foo Bar', 'baz'])).toBeNull();
  });

  it('refuses an empty list', () => {
    expect(checkPatterns([])).toMatch(/no patterns/);
  });

  it('refuses NUL and replacement characters', () => {
    expect(checkPatterns(['M\0u'])).toMatch(/UTF-8/);
    expect(checkPatterns(['ok', 'Mu\uFFFDster'])).toMatch(/UTF-8/);
  });

  it('refuses a pattern that is empty once accents are folded', () => {
    expect(checkPatterns(['\u0301'])).toMatch(/nothing left/);
  });

  it('refuses a pattern made only of accent marks and whitespace', () => {
    expect(checkPatterns(['\u0301 \u0301'])).toMatch(/nothing left/);
    expect(checkPatterns(['ok', '\u0301\t\u0308 \u0301'])).toMatch(/nothing left/);
  });
});

describe('findPersonalData', () => {
  const patterns = ['Muster', 'secret@', '12345'];

  it('matches whole words case-insensitively and reports file and line', () => {
    const hits = findPersonalData(
      [{ path: 'a.md', content: 'line one\nby herr MUSTER\n' }],
      patterns,
    );
    expect(hits).toEqual(['a.md:2']);
  });

  it('does not match inside a longer word', () => {
    expect(findPersonalData([{ path: 'b.ts', content: 'const pmuster = 1;' }], patterns)).toEqual(
      [],
    );
    expect(findPersonalData([{ path: 'c.ts', content: 'id 9123456' }], patterns)).toEqual([]);
  });

  it('matches a pattern that ends in punctuation', () => {
    expect(
      findPersonalData([{ path: 'd.ts', content: 'mail secret@example.com' }], patterns),
    ).toEqual(['d.ts:1']);
  });

  it('matches the file path too', () => {
    expect(findPersonalData([{ path: 'docs/Muster.md', content: 'x' }], patterns)).toEqual([
      'docs/Muster.md',
    ]);
  });

  it('folds accents in both directions', () => {
    const at = (content, pattern) => findPersonalData([{ path: 'f.txt', content }], [pattern]);
    expect(at('Helene', 'Hélène')).toEqual(['f.txt:1']);
    expect(at('Hélène', 'Helene')).toEqual(['f.txt:1']);
    expect(at('HÉLÈNE', 'hélène')).toEqual(['f.txt:1']);
    expect(at('Zoe-Marie', 'Zoé-Marie')).toEqual(['f.txt:1']);
  });

  it('treats composed and decomposed umlauts alike', () => {
    const composed = 'M\u00fcller';
    const decomposed = 'Mu\u0308ller';
    const at = (content, pattern) => findPersonalData([{ path: 'f.txt', content }], [pattern]);
    expect(at(decomposed, composed)).toEqual(['f.txt:1']);
    expect(at(composed, decomposed)).toEqual(['f.txt:1']);
    expect(at('Muller', composed)).toEqual(['f.txt:1']);
  });

  it('keeps whole-word boundaries after folding accents', () => {
    expect(findPersonalData([{ path: 'f.txt', content: 'Helenextra' }], ['Hélène'])).toEqual([]);
    expect(findPersonalData([{ path: 'f.txt', content: 'xHélène' }], ['Helene'])).toEqual([]);
  });

  it('matches a run of whitespace in a pattern against any whitespace run', () => {
    const at = (content) => findPersonalData([{ path: 'f.txt', content }], ['Foo Bar']);
    expect(at('foo   bar')).toEqual(['f.txt:1']);
    expect(at('Foo\tBar')).toEqual(['f.txt:1']);
    expect(at('Foo\u00a0Bar')).toEqual(['f.txt:1']);
    expect(at('FooBar')).toEqual([]);
    expect(at('Foo\nBar')).toEqual([]); // matching is per line
  });

  it('keeps line numbers correct when lines contain accents and CRLF', () => {
    const content = 'erste\r\nzweite Zeile mit Hélène\r\ndritte\r\nHelene again\r\n';
    expect(findPersonalData([{ path: 'g.txt', content }], ['Helene'])).toEqual([
      'g.txt:2',
      'g.txt:4',
    ]);
  });

  it('does not search the content of a binary file', () => {
    expect(findPersonalData([{ path: 'h.bin', content: 'Muster\0' }], patterns)).toEqual([]);
  });
});

describe('findUnreadable', () => {
  it('names binary files and files that could not be read', () => {
    expect(
      findUnreadable([
        { path: 'ok.txt', content: 'text' },
        { path: 'a.bin', content: 'x\0y' },
        { path: 'b.txt', content: null },
      ]),
    ).toEqual(['a.bin: binary file, cannot be checked', 'b.txt: cannot be read from the index']);
  });
});
