import { describe, expect, it } from 'vitest';
import { kv, table, toJson } from '../src/output.js';
import { safeWritable, terminalSafe } from '../src/safe-output.js';

/** The rule, written out independently of the implementation's regular expression. */
function isDangerous(unit: number): boolean {
  return (
    (unit <= 0x1f && unit !== 0x0a && unit !== 0x09) || // C0 controls, except LF and TAB (a lone CR is among them)
    (unit >= 0x7f && unit <= 0x9f) || // DEL and the C1 controls
    unit === 0x061c || // Arabic letter mark
    unit === 0x200e ||
    unit === 0x200f ||
    (unit >= 0x202a && unit <= 0x202e) ||
    (unit >= 0x2066 && unit <= 0x2069)
  );
}

const hex = (unit: number) => `\\u${unit.toString(16).padStart(4, '0')}`;

describe('terminalSafe', () => {
  it('escapes ESC, so an OSC title, hyperlink or clipboard sequence is shown and does nothing', () => {
    expect(terminalSafe('\u001b]0;pwned\u0007')).toBe('\\u001b]0;pwned\\u0007');
    expect(terminalSafe('\u001b]8;;https://evil.example\u0007click\u001b]8;;\u0007')).toBe(
      '\\u001b]8;;https://evil.example\\u0007click\\u001b]8;;\\u0007',
    );
    expect(terminalSafe('\u001b]52;c;aGVsbG8=\u0007')).toBe('\\u001b]52;c;aGVsbG8=\\u0007');
    expect(terminalSafe('\u001b[2J\u001b[H')).toBe('\\u001b[2J\\u001b[H');
    expect(terminalSafe('\u009b2J')).toBe('\\u009b2J');
  });

  it('writes lowercase hex of four digits', () => {
    expect(terminalSafe('\u0000')).toBe('\\u0000');
    expect(terminalSafe('\u001b')).toBe('\\u001b');
    expect(terminalSafe('\u009f')).toBe('\\u009f');
    expect(terminalSafe('\u202e')).toBe('\\u202e');
    expect(terminalSafe('\u061c')).toBe('\\u061c');
  });

  it('turns CRLF into LF and escapes a lone CR, so a line cannot be overwritten', () => {
    expect(terminalSafe('a\r\nb')).toBe('a\nb');
    expect(terminalSafe('\r\n\r\n')).toBe('\n\n');
    expect(terminalSafe('fake line\rreal line')).toBe('fake line\\u000dreal line');
    expect(terminalSafe('a\r\r\nb')).toBe('a\\u000d\nb');
    expect(terminalSafe('a\r')).toBe('a\\u000d');
  });

  it('keeps TAB and LF', () => {
    expect(terminalSafe('a\tb\nc\n')).toBe('a\tb\nc\n');
  });

  it('leaves emoji, ZWJ sequences, umlauts, soft hyphens and other text alone', () => {
    const text =
      'Straße Müller-Lüdenscheidt 👨‍👩‍👧‍👦 🏠 über\u00adall \u200b \u2028 \ufeff 東京 “quoted” – €5';
    expect(terminalSafe(text)).toBe(text);
    expect(terminalSafe('')).toBe('');
  });

  it('treats exactly the listed characters as dangerous, at every boundary', () => {
    for (let unit = 0; unit <= 0xffff; unit += 1) {
      if (unit >= 0xd800 && unit <= 0xdfff) continue; // surrogates are not characters of their own
      const input = String.fromCharCode(unit);
      // A lone CR is in the dangerous set; the CRLF pair is tested above.
      const expected = isDangerous(unit) ? hex(unit) : input;
      if (terminalSafe(input) !== expected) {
        throw new Error(
          `U+${unit.toString(16).padStart(4, '0')}: got ${JSON.stringify(terminalSafe(input))}`,
        );
      }
    }
  });

  it('leaves no dangerous character behind, and is idempotent', () => {
    const everything = Array.from({ length: 0x10000 }, (_, i) => String.fromCharCode(i)).join('');
    const once = terminalSafe(everything);
    for (let i = 0; i < once.length; i += 1) {
      const unit = once.charCodeAt(i);
      if (unit !== 0x0a && unit !== 0x09 && isDangerous(unit))
        throw new Error(`U+${unit.toString(16)} at ${i}`);
    }
    expect(terminalSafe(once)).toBe(once);
  });

  it('escapes what comes out of a table cell and a key-value block', () => {
    const cells = table(
      [{ title: 'Roof\u001b]0;pwned\u0007' }],
      [{ header: 'TITLE', value: (r) => r.title }],
    );
    expect(terminalSafe(cells)).toBe('TITLE\nRoof\\u001b]0;pwned\\u0007\n');
    expect(
      terminalSafe(
        kv([
          ['subject', 'a\u001b[31mred\u001b[0m'],
          ['name', 'x'],
        ]),
      ),
    ).toBe('subject  a\\u001b[31mred\\u001b[0m\nname     x\n');
  });

  it('keeps --json output valid: it parses back to the original string', () => {
    const original = {
      title: 'a\u009bb\u202ec\u007fd\u001be\u0000f\u2066g\u200fh',
      list: ['\u0085', '\u061c', 'plain', '\u202a\u202b\u202c\u202d\u2067\u2068\u2069\u200e'],
      'k\u009by': 1,
    };
    const raw = toJson(original);
    const safe = terminalSafe(raw);
    // Nothing a terminal would act on is left, and nothing is lost.
    for (const ch of safe) if (ch !== '\n') expect(isDangerous(ch.charCodeAt(0))).toBe(false);
    expect(JSON.parse(safe)).toEqual(original);
    expect(safe).toContain('\\u009b');
    expect(safe).toContain('\\u202e');
    expect(safe).toContain('\\u007f');
  });

  it('does not touch text that merely looks like an escape', () => {
    const original = { note: 'the literal text \\u001b and a backslash \\' };
    expect(JSON.parse(terminalSafe(toJson(original)))).toEqual(original);
  });
});

describe('safeWritable', () => {
  it('passes every write through terminalSafe and returns what the sink returns', () => {
    const seen: string[] = [];
    const sink = {
      write: (chunk: string) => {
        seen.push(chunk);
        return 'sink-result';
      },
    };
    const safe = safeWritable(sink);
    expect(safe.write('a\u001bb\r\n')).toBe('sink-result');
    expect(seen).toEqual(['a\\u001bb\n']);
  });

  it('passes a write callback on to the sink', () => {
    const calls: unknown[][] = [];
    const safe = safeWritable({ write: (...args: unknown[]) => void calls.push(args) });
    const done = () => {};
    safe.write('a\u001b', done);
    expect(calls).toEqual([['a\\u001b', done]]);
  });

  it('is a new object and leaves the sink as it was', () => {
    const sink = { write: () => true };
    const safe = safeWritable(sink);
    expect(safe).not.toBe(sink);
    expect(Object.keys(safe)).toEqual(['write']);
  });
});
