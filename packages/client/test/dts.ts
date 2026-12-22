import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/** The declaration files the client's build would write, in memory, by path relative to `src` (`index.d.ts`, `writes/plan.d.ts`, …). */
export interface Declarations {
  files: Map<string, string>;
  /** Every export of `src/index.ts`, as the type checker sees it. */
  exportNames: string[];
}

let cached: Declarations | undefined;

/**
 * Emits the declarations of `packages/client/src` with the package's own tsconfig (so `stripInternal` applies), into
 * memory. Slow (a whole program), so it is done once per test file.
 */
export function emitDeclarations(): Declarations {
  if (cached) return cached;
  const configPath = fileURLToPath(new URL('../tsconfig.json', import.meta.url));
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(configPath));
  const srcRoot = resolve(dirname(configPath), 'src').replaceAll('\\', '/');
  const outRoot = resolve(dirname(configPath), 'virtual-out').replaceAll('\\', '/');
  const program = ts.createProgram({
    rootNames: parsed.fileNames,
    options: {
      ...parsed.options,
      noEmit: false,
      emitDeclarationOnly: true,
      declaration: true,
      declarationMap: false,
      sourceMap: false,
      composite: false,
      incremental: false,
      tsBuildInfoFile: undefined,
      outDir: outRoot,
    },
  });
  const files = new Map<string, string>();
  const emitted = program.emit(
    undefined,
    (fileName, text) => {
      const name = fileName.replaceAll('\\', '/');
      if (name.endsWith('.d.ts')) files.set(name.slice(outRoot.length + 1), text);
    },
    undefined,
    true,
  );
  if (emitted.emitSkipped) throw new Error('the declarations could not be emitted');

  const checker = program.getTypeChecker();
  const index = program.getSourceFile(`${srcRoot}/index.ts`);
  const module = index && checker.getSymbolAtLocation(index);
  if (!module) throw new Error('src/index.ts has no exports');
  const exportNames = checker.getExportsOfModule(module).map((symbol) => symbol.name);
  cached = { files, exportNames };
  return cached;
}

/** What a declaration file refers to: a file of the package (`relative`) or another package. */
interface Reference {
  name: string;
  relative: boolean;
}

/**
 * The references in a declaration file: `from 'x'`, `import 'x'` and `import('x')` types, and the directives
 * `/// <reference types="x" />` (a package, like an import) and `/// <reference path="./x.d.ts" />` (a file).
 */
function references(text: string): Reference[] {
  const found: Reference[] = [];
  for (const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)(['"])([^'"]+)\1/g)) {
    found.push({ name: m[2]!, relative: m[2]!.startsWith('.') });
  }
  for (const m of text.matchAll(/\/\/\/\s*<reference\s+(types|path)\s*=\s*(['"])([^'"]+)\2/g)) {
    found.push({ name: m[3]!, relative: m[1] === 'path' });
  }
  return found;
}

/**
 * Follows the imports and reference directives of one declaration file through the others. `files` are the
 * declaration files that are reached (relative to `src`); `packages` are the other modules they import or
 * reference, which is what a consumer's compiler has to load.
 */
export function reachable(
  declarations: Declarations,
  entry = 'index.d.ts',
): { files: string[]; packages: string[] } {
  const seen = new Set<string>();
  const packages = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = declarations.files.get(file);
    if (text === undefined) throw new Error(`no declarations for ${file}`);
    for (const { name, relative } of references(text)) {
      if (!relative) {
        packages.add(name);
        continue;
      }
      const target = resolve('/', dirname(file), name)
        .replaceAll('\\', '/')
        .replace(/^[A-Za-z]:/, '')
        .slice(1);
      queue.push(target.replace(/\.js$/, '.d.ts'));
    }
  }
  return { files: [...seen].sort(), packages: [...packages].sort() };
}
