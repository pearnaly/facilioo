import { readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as lib from '../src/index.js';
import { emitDeclarations, reachable, type Declarations } from './dts.js';

const SRC = fileURLToPath(new URL('../src', import.meta.url));
/** Emitting the declarations compiles the whole package once. */
const SLOW = 120_000;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? sourceFiles(p) : p.endsWith('.ts') ? [p] : [];
  });
}

describe('public API', () => {
  // Exact: a name that is not listed, such as an internal helper, is not exported.
  it('exports the client, errors, token store and helpers', () => {
    expect(Object.keys(lib).sort()).toEqual(
      [
        'API_VERSION',
        'DEFAULT_BASE_URL',
        'DEFAULT_MAX_DOWNLOAD_BYTES',
        'FaciliooClient',
        'FaciliooError',
        'MemoryTokenStore',
        'PAGE_SIZE',
        'describePlan',
        'guessContentType',
        'isFaciliooError',
        'listAll',
        'paginate',
      ].sort(),
    );
  });

  it(
    'pins every other export as a type in public-types.test.ts',
    () => {
      const typeNames = emitDeclarations()
        .exportNames.filter((name) => !Object.keys(lib).includes(name))
        .sort();
      const pinned = readFileSync(new URL('./public-types.test.ts', import.meta.url), 'utf8');
      const listed = [...new Set([...pinned.matchAll(/\bPub\.(\w+)/g)].map((m) => m[1]!))].sort();
      expect(listed).toEqual(typeNames);
    },
    SLOW,
  );
});

describe('declarations a consumer compiles', () => {
  it('follows imports, reference types and reference paths, to the files and packages they name', () => {
    const files = new Map([
      [
        'index.d.ts',
        [
          '/// <reference types="node" />',
          '/// <reference path="./extra.d.ts" />',
          "export { a } from './a.js';",
        ].join('\n'),
      ],
      ['extra.d.ts', "import type { z } from 'zod';"],
      ['a.d.ts', 'export declare const a: import("openapi-fetch").Client<object>;'],
    ]);
    const declarations: Declarations = { files, exportNames: [] };
    expect(reachable(declarations)).toEqual({
      files: ['a.d.ts', 'extra.d.ts', 'index.d.ts'],
      packages: ['node', 'openapi-fetch', 'zod'],
    });
  });

  it(
    'do not reach zod, and need no package but openapi-fetch',
    () => {
      const { files, packages } = reachable(emitDeclarations());
      expect(files).toContain('paging.d.ts');
      // Packages reached by an import or by a reference directive: a types package would be one too.
      expect(packages).not.toContain('zod');
      expect(packages).toEqual(['openapi-fetch']);
    },
    SLOW,
  );

  it(
    'leave out what is internal',
    () => {
      const { files } = emitDeclarations();
      const auth = files.get('auth.d.ts')!;
      for (const internal of ['accessToken', 'attach', 'recover'])
        expect(auth).not.toContain(`${internal}(`);
      expect(files.get('client.d.ts')).not.toMatch(/\bctx\b/);
    },
    SLOW,
  );

  it(
    'carry no wording that only fits one caller',
    () => {
      const mentions = [...emitDeclarations().files]
        .filter(([, text]) => /\bMCP\b/.test(text))
        .map(([name]) => name);
      expect(mentions).toEqual([]);
    },
    SLOW,
  );

  it(
    'show AttendanceChoice as the names, not as a reference into another file',
    () => {
      const attendance = emitDeclarations().files.get('writes/attendance.d.ts')!;
      expect(attendance).toContain("'online' | 'onsite' | 'represented' | 'none'");
      expect(attendance).not.toContain('typeof ATTENDANCE');
      expect(attendance).not.toContain('lookups');
    },
    SLOW,
  );
});

/** Every module name a source file imports: `from 'x'`, `import 'x'`, `import('x')` and `require('x')`. */
function importedModules(source: string): string[] {
  const found = source.matchAll(
    /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"`])([^'"`]+)\1/g,
  );
  return [...found].map((m) => m[2]!);
}

/** True when the source has a `/// <reference types="…" />` (which would pull in Node's or another package's types). */
function referencesTypes(source: string): boolean {
  return /<reference\s+types\s*=/.test(source);
}

const NODE_ONLY = new Set(builtinModules);
const isNodeBuiltin = (name: string) => name.startsWith('node:') || NODE_ONLY.has(name);

describe('browser safety', () => {
  it('recognises every way of importing a Node built-in', () => {
    const source = [
      "import { a } from 'node:fs';",
      "import 'node:path';",
      "const c = await import('crypto');",
      "const f = require('fs/promises');",
      'const g = await import(`node:os`);',
      'import { h } from `node:url`;',
      "import { z } from 'zod';",
      "import { x } from './errors.js';",
    ].join('\n');
    expect(importedModules(source).filter(isNodeBuiltin)).toEqual([
      'node:fs',
      'node:path',
      'crypto',
      'fs/promises',
      'node:os',
      'node:url',
    ]);
  });

  it('recognises a reference to type packages, and not another kind of reference', () => {
    expect(referencesTypes('/// <reference types="node" />')).toBe(true);
    expect(referencesTypes('///<reference  types = "vite/client"/>')).toBe(true);
    expect(referencesTypes('/// <reference lib="dom" />')).toBe(false);
    expect(referencesTypes("import type { x } from './types.js';")).toBe(false);
  });

  it('finds the source files it is meant to check', () => {
    const files = sourceFiles(SRC).map((f) => f.replace(SRC, '').replaceAll('\\', '/'));
    expect(files).toEqual(
      expect.arrayContaining([
        '/client.ts',
        '/http.ts',
        '/resources/documents.ts',
        '/writes/files.ts',
      ]),
    );
  });

  it('never imports Node built-ins', () => {
    const offenders = sourceFiles(SRC).filter((f) =>
      importedModules(readFileSync(f, 'utf8')).some(isNodeBuiltin),
    );
    expect(offenders).toEqual([]);
  });

  it('never refers to type packages with a reference directive', () => {
    const offenders = sourceFiles(SRC).filter((f) => referencesTypes(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
