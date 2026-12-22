import { describe, expect, it } from 'vitest';
import {
  nameKey,
  safeFileName,
  sanitizeSegment,
  SAFE_EXTENSIONS,
  strictFileName,
} from '../src/fs-names.js';

describe('sanitizeSegment: names are NFC', () => {
  it('composes a letter that was typed as a base letter and an accent, so one name is one name', () => {
    expect(sanitizeSegment('Cafe\u0301')).toBe('Caf\u00e9');
    expect(sanitizeSegment('A\u0308rger.pdf')).toBe('\u00c4rger.pdf');
    expect(sanitizeSegment('Caf\u00e9')).toBe('Caf\u00e9'); // already composed
    expect(sanitizeSegment('Wirtschaftspla\u0308ne')).toBe('Wirtschaftspl\u00e4ne');
  });

  it('counts and cuts the composed form: the limits are those of the name that is written', () => {
    const decomposed = 'a\u0308'.repeat(130); // 260 code points and 390 bytes; 130 and 260 composed
    const out = sanitizeSegment(`${decomposed}.pdf`);
    expect(out).toBe(`${'\u00e4'.repeat(98)}.pdf`); // the byte limit of 200 binds: 98 two-byte letters and ".pdf"
  });
});

describe('sanitizeSegment: no rule about extensions (it makes folder names too)', () => {
  it('leaves a name alone whatever it ends in: a folder called Protokolle 2026.12 stays what it is', () => {
    for (const name of [
      'Protokolle 2026.12',
      'x.hta',
      'x.url',
      'x.theme',
      'desktop.ini',
      'DESKTOP.INI',
      'x.settingcontent-ms',
      'Plan v2.1',
      'Dr. Müller',
    ]) {
      expect(sanitizeSegment(name), name).toBe(name);
    }
  });
});

describe('safeFileName: a file from the portal never opens by itself', () => {
  it.each(['pdf', 'PDF', 'Docx', 'xlsx', 'jpg', 'mp4', 'zip', 'eml', 'dwg'])(
    'keeps the extension .%s, whatever its case',
    (ext) => {
      expect(safeFileName(`x.${ext}`)).toBe(`x.${ext}`);
    },
  );

  it('keeps x.pdf and X.PDF', () => {
    expect(safeFileName('x.pdf')).toBe('x.pdf');
    expect(safeFileName('X.PDF')).toBe('X.PDF');
  });

  it.each([
    'hta',
    'svg',
    'xlsm',
    'docm',
    'pptm',
    'url',
    'lnk',
    'theme',
    'settingcontent-ms',
    'appref-ms',
    'search-ms',
    'website',
    'library-ms',
    'searchconnector-ms',
    'scf',
    'exe',
    'js',
    'ps1',
    'bat',
    'html',
    'htm',
    'jar',
    'iso',
    'dll',
    'ini',
    'db',
    '12',
  ])(
    'appends an underscore to the extension .%s, whatever its case, so that it is no extension of a program',
    (ext) => {
      expect(safeFileName(`x.${ext}`)).toBe(`x.${ext}_`);
      expect(safeFileName(`x.${ext.toUpperCase()}`)).toBe(`x.${ext.toUpperCase()}_`);
      expect(safeFileName(`2026-01-02 Plan.v2.${ext}`)).toBe(`2026-01-02 Plan.v2.${ext}_`);
    },
  );

  it('appends an underscore to a name that is desktop.ini (Explorer reads it when it shows the folder), in any case, and only to that', () => {
    expect(safeFileName('desktop.ini')).toBe('desktop.ini_');
    expect(safeFileName('DESKTOP.INI')).toBe('DESKTOP.INI_');
    expect(safeFileName('Desktop.Ini')).toBe('Desktop.Ini_');
    expect(safeFileName('  desktop.ini  ')).toBe('desktop.ini_'); // after trimming
    expect(safeFileName('\u00a0desktop.ini\u00a0')).toBe('desktop.ini_');
    expect(safeFileName('desktop.ini.')).toBe('desktop.ini_'); // a trailing dot is not part of a name on Windows
    expect(safeFileName('desktop.ini.pdf')).toBe('desktop.ini.pdf');
    for (const name of ['my desktop.ini.pdf', 'desktop.ini2.pdf', 'xdesktop.ini.zip'])
      expect(safeFileName(name), name).toBe(name);
  });

  it('cannot tell a dot in a title from an extension: a file whose name ends in .12 gets the underscore, a folder of that name does not', () => {
    expect(safeFileName('Protokolle 2026.12')).toBe('Protokolle 2026.12_');
    expect(sanitizeSegment('Protokolle 2026.12')).toBe('Protokolle 2026.12');
  });

  it('leaves a name without an extension alone, and a dot that is no extension (a space follows it)', () => {
    for (const name of [
      'Rechnung',
      'x',
      'Brief an Herrn Dr. Müller',
      '2026-01-02 Protokoll',
      'a. b',
    ])
      expect(safeFileName(name), name).toBe(name);
  });

  it('judges the last extension only: a name that merely contains a program extension is a document', () => {
    expect(safeFileName('x.hta.pdf')).toBe('x.hta.pdf');
    expect(safeFileName('x.pdf.hta')).toBe('x.pdf.hta_');
    expect(safeFileName('x.exe.zip')).toBe('x.exe.zip');
  });

  it('does not double it: a name that already ends in an underscore is not an extension of a program', () => {
    expect(safeFileName(safeFileName('x.hta'))).toBe('x.hta_');
    expect(safeFileName('x.hta_')).toBe('x.hta_');
    expect(safeFileName(safeFileName('desktop.ini'))).toBe('desktop.ini_');
  });

  it('is the segment of sanitizeSegment first: forbidden and invisible characters, reserved names, NFC and the limits', () => {
    expect(safeFileName('a/b:c.pdf')).toBe('a_b_c.pdf');
    expect(safeFileName('CON.pdf')).toBe('_CON.pdf');
    expect(safeFileName('Cafe\u0301.pdf')).toBe('Caf\u00e9.pdf');
    expect(safeFileName('x.h\u200bta')).toBe('x.h_ta_'); // not .hta once the invisible character is replaced, and not a known extension either
    expect(safeFileName('.hta')).toBe('_hta'); // no leading dot survives, so there is no extension to see
    expect(safeFileName('x.pdf  ')).toBe('x.pdf');
  });

  it('makes room for the underscore: the limits of 120 characters and 200 bytes hold with it, and the extension is in front of it', () => {
    for (const ext of ['hta', 'url', 'xlsm', 'svg']) {
      const out = safeFileName(`${'x'.repeat(300)}.${ext}`);
      expect([...out], ext).toHaveLength(120);
      expect(out.endsWith(`.${ext}_`), ext).toBe(true);
    }
    const umlauts = safeFileName(`${'ä'.repeat(200)}.hta`);
    expect(Buffer.byteLength(umlauts)).toBeLessThanOrEqual(200);
    expect(umlauts.endsWith('.hta_')).toBe(true);
    // a name of exactly 200 bytes that needs the underscore is cut by one letter, not made 201 bytes long
    const exact = `${'ä'.repeat(98)}.hta`; // 200 bytes, 102 characters: as it is, it is within the limits
    expect(sanitizeSegment(exact)).toBe(exact);
    const marked = safeFileName(exact);
    expect(Buffer.byteLength(marked)).toBeLessThanOrEqual(200);
    expect(marked).toBe(`${'ä'.repeat(97)}.hta_`);
    // the same at the limit of characters
    expect([...safeFileName(`${'x'.repeat(116)}.hta`)]).toHaveLength(120);
    expect(safeFileName(`${'x'.repeat(115)}.hta`)).toBe(`${'x'.repeat(115)}.hta_`);
  });

  it('keeps the limits with a reserved name too', () => {
    const out = safeFileName(`CON.${'a'.repeat(300)}.hta`);
    expect([...out].length).toBeLessThanOrEqual(120);
    expect(out.startsWith('_CON.')).toBe(true);
    expect(out.endsWith('.hta_')).toBe(true);
  });

  it('honours the limits it is given', () => {
    expect(safeFileName(`${'x'.repeat(30)}.hta`, 10, 10)).toBe(`${'x'.repeat(5)}.hta_`);
    expect(safeFileName('desktop.ini', 11, 11)).toBe('deskto.ini_'); // 11 characters: cut by a letter to make room
  });

  it('has a list of the extensions that it keeps, for the README: lower case, one per entry, and nothing that opens by itself', () => {
    expect([...SAFE_EXTENSIONS]).toEqual(
      'pdf doc docx xls xlsx ppt pptx odt ods odp rtf txt csv xml json md jpg jpeg png gif bmp tif tiff heic heif webp mp4 mov avi mkv mp3 wav m4a ogg zip 7z rar eml msg ics vcf dwg dxf'.split(
        ' ',
      ),
    );
    for (const ext of SAFE_EXTENSIONS) expect(ext).toMatch(/^[a-z0-9]+$/);
    for (const ext of [
      'svg',
      'html',
      'htm',
      'hta',
      'js',
      'exe',
      'docm',
      'xlsm',
      'pptm',
      'url',
      'lnk',
      'theme',
    ])
      expect(SAFE_EXTENSIONS).not.toContain(ext);
  });
});

describe('nameKey', () => {
  it('folds case on Windows and macOS, where names that differ in case only are one name, and not on Linux', () => {
    for (const platform of ['win32', 'darwin'] as const)
      expect(nameKey(platform)('A/B.pdf')).toBe('a/b.pdf');
    expect(nameKey('linux')('A/B.pdf')).toBe('A/B.pdf');
  });

  it('is NFC everywhere', () => {
    for (const platform of ['win32', 'darwin', 'linux'] as const)
      expect(nameKey(platform)('Cafe\u0301')).toBe(nameKey(platform)('Caf\u00e9'));
  });
});

describe('strictFileName: a name that no program looks up by itself either', () => {
  it('puts an underscore at the end of a name without an extension', () => {
    expect(strictFileName('pre-commit')).toBe('pre-commit_');
    expect(strictFileName('config')).toBe('config_');
    expect(strictFileName('Makefile')).toBe('Makefile_');
    expect(strictFileName('.bashrc')).toBe('_bashrc_'); // the leading dot is made an underscore by sanitizeSegment
  });

  it('leaves a name with an extension as safeFileName has it', () => {
    expect(strictFileName('x.pdf')).toBe('x.pdf');
    expect(strictFileName('x.hta')).toBe('x.hta_');
    expect(strictFileName('Protokoll 2026.12.pdf')).toBe('Protokoll 2026.12.pdf');
  });

  it('keeps the limits with the underscore in them', () => {
    const long = strictFileName('a'.repeat(300));
    expect(long).toBe(`${'a'.repeat(119)}_`);
    expect(Buffer.byteLength(strictFileName('ä'.repeat(300)))).toBeLessThanOrEqual(200);
    expect(strictFileName('ä'.repeat(300)).endsWith('_')).toBe(true);
  });
});
