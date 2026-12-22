import { describe, expect, it } from 'vitest';
import { FaciliooError, isFaciliooError } from '../src/errors.js';
import * as publicApi from '../src/index.js';
import { invalid } from '../src/validate.js';
import { summaryText } from '../src/writes/plan.js';

describe('summaryText', () => {
  it.each([
    ['a line feed', 'Heizung\nNote: finished', 'Heizung Note: finished'],
    ['a carriage return and line feed', 'Heizung\r\nNote', 'Heizung Note'],
    ['a lone carriage return', 'a\rb', 'a b'],
    ['a tab', 'a\tb', 'a b'],
    ['a vertical tab and a form feed', 'a\u000b\u000cb', 'a b'],
    ['a next-line character', 'a\u0085b', 'a b'],
    ['the Unicode line and paragraph separators', 'a\u2028b\u2029c', 'a b c'],
    ['a NUL and a DEL', 'a\u0000b\u007fc', 'a b c'],
    ['a run of them', 'a\n\r\n\t\nb', 'a b'],
  ])('turns %s into one space', (_label, text, expected) => {
    expect(summaryText(text)).toBe(expected);
  });

  it.each([
    ['a left-to-right mark', 'a\u200Eb'],
    ['a right-to-left mark', 'a\u200Fb'],
    ['an embedding, override and pop', 'a\u202Ab\u202Bc\u202Cd\u202De\u202Ef'],
    ['an isolate and its pop', 'a\u2066b\u2067c\u2068d\u2069e'],
  ])('turns %s into a space', (_label, text) => {
    expect(summaryText(text)).toBe(
      text.replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, ' ').trim(),
    );
    expect(summaryText(text)).not.toMatch(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/);
  });

  it('cannot let a right-to-left override reverse what follows it', () => {
    expect(summaryText('Rechnung\u202Egpj.exe')).toBe('Rechnung gpj.exe');
    expect(summaryText('\u202Eevil')).toBe('evil');
  });

  it('keeps the other format characters: a soft hyphen, joiners and variation selectors', () => {
    expect(summaryText('Hei\u00ADzung')).toBe('Hei\u00ADzung');
    expect(summaryText('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}')).toBe(
      '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}',
    ); // family emoji, ZWJ sequence
    expect(summaryText('\u2764\uFE0F')).toBe('\u2764\uFE0F'); // heart with variation selector
    expect(summaryText('\u0645\u0631\u062D\u0628\u0627 \u05E9\u05DC\u05D5\u05DD')).toBe(
      '\u0645\u0631\u062D\u0628\u0627 \u05E9\u05DC\u05D5\u05DD',
    ); // Arabic and Hebrew letters
  });

  it('trims the ends, also when they were control characters', () => {
    expect(summaryText('  \n Heizung \r\n')).toBe('Heizung');
  });

  it('keeps ordinary text, including accents, quotes and spaces inside', () => {
    expect(summaryText('Straße "Süd" – Nr. 5')).toBe('Straße "Süd" – Nr. 5');
  });

  it.each([null, undefined, '', '   ', '\n\r\t'])(
    'gives the fallback for %j, an empty string by default',
    (text) => {
      expect(summaryText(text)).toBe('');
      expect(summaryText(text, 'resolution 61')).toBe('resolution 61');
    },
  );
});

describe('invalid', () => {
  it('is the INVALID_INPUT error', () => {
    const e = invalid('text is empty');
    expect(e).toBeInstanceOf(FaciliooError);
    expect(isFaciliooError(e, 'INVALID_INPUT')).toBe(true);
    expect(e.message).toBe('text is empty');
  });

  it('is internal: not part of the package exports', () => {
    expect(Object.keys(publicApi)).not.toContain('invalid');
    expect(Object.keys(publicApi)).not.toContain('summaryText');
  });
});
