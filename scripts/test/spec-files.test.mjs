// The committed files under spec/ and what is generated from them. None of this needs facilioo's own document:
// it is not in the repository (git-ignored, see spec/README.md), so the one test that compares pruned.json with
// it runs only where the document has been downloaded (`npm run spec:update`).
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import openapiTS, { astToString, COMMENT_HEADER } from 'openapi-typescript';
import { describe, expect, it } from 'vitest';
import { checkSpecFiles, readSpecFiles } from '../check-spec-prose.mjs';
import { findProse, pruneSpec } from '../prune-spec.mjs';
import { readPin, sha256Of } from '../update-spec.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const specUrl = (name) => new URL(`../../spec/${name}`, import.meta.url);
// As the scripts do: a CRLF checkout of the same content is the same file.
const read = (url) => readFileSync(url, 'utf8').replace(/\r\n/g, '\n');

const pruned = JSON.parse(read(specUrl('pruned.json')));
const endpoints = read(specUrl('endpoints.txt')).split('\n');

describe('committed spec files: no prose of facilioo', () => {
  it('no tracked spec/*.json carries prose, and facilioo’s document is not tracked', () => {
    expect(checkSpecFiles(readSpecFiles(root))).toEqual([]);
  });

  it('pruned.json has no description, summary, title, example, link, tag or extension key', () => {
    expect(findProse(pruned)).toEqual([]);
    expect(Object.keys(pruned.info)).toEqual(['version']);
  });

  it('the generated types carry no text of the document either', () => {
    const generated = read(
      new URL('../../packages/client/src/generated/schema.ts', import.meta.url),
    );
    // What openapi-typescript derives from the shape: formats, enums, defaults and deprecations. A description,
    // an example or a summary would come as one of the other tags, or as a plain line of text.
    const comments = [
      ...generated.slice(COMMENT_HEADER.length).matchAll(/\/\*\*([\s\S]*?)\*\//g),
    ].map((m) => m[1]);
    const text = comments.flatMap((comment) =>
      comment
        .split('\n')
        .map((line) => line.replace(/^\s*\*?\s*/, '').trim())
        .filter(Boolean),
    );
    const allowed = /^(Format: [\w-]+|@enum \{\w+\}|@default [^\n]*|@deprecated)$/;
    expect(text.filter((line) => !allowed.test(line))).toEqual([]);
  });
});

describe('committed spec files: they belong together', () => {
  it('pruned.json has exactly the operations of endpoints.txt', () => {
    const wanted = endpoints
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
      .map((line) => {
        const [method = '', path = ''] = line.split(/\s+/);
        return `${method.toUpperCase()} ${path}`;
      })
      .sort();
    const have = Object.entries(pruned.paths)
      .flatMap(([path, item]) =>
        Object.keys(item)
          .filter((key) => key !== 'parameters')
          .map((method) => `${method.toUpperCase()} ${path}`),
      )
      .sort();
    expect(have).toEqual(wanted);
  });

  it('every schema that pruned.json keeps is reached from an operation, and every reference resolves', () => {
    const referenced = new Set();
    const visit = (node) => {
      if (Array.isArray(node)) node.forEach(visit);
      else if (node && typeof node === 'object') {
        for (const [key, value] of Object.entries(node)) {
          if (key === '$ref' && typeof value === 'string') referenced.add(value.split('/').pop());
          else visit(value);
        }
      }
    };
    visit(pruned.paths);
    const queue = [...referenced];
    while (queue.length > 0) {
      const name = queue.pop();
      expect(pruned.components.schemas, `schema ${name}`).toHaveProperty(name);
      const before = new Set(referenced);
      visit(pruned.components.schemas[name]);
      for (const other of referenced) if (!before.has(other)) queue.push(other);
    }
    expect([...referenced].sort()).toEqual(Object.keys(pruned.components.schemas).sort());
  });

  it('schema.ts is exactly what openapi-typescript makes of pruned.json', async () => {
    const ast = await openapiTS(specUrl('pruned.json'), {
      defaultNonNullable: false,
      silent: true,
    });
    const generated = COMMENT_HEADER + astToString(ast);
    expect(
      generated === read(new URL('../../packages/client/src/generated/schema.ts', import.meta.url)),
    ).toBe(true);
  });
});

describe('the pinned document', () => {
  const documentUrl = specUrl('swagger.v2.json');
  const pin = readPin(read(specUrl('README.md')));

  it('is pinned in spec/README.md by its download date and SHA-256', () => {
    expect(pin.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(pin.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  if (!existsSync(documentUrl)) {
    // A fresh clone has no document: it is not in the repository. Everything above still runs.
    it.skip('SKIPPED (spec/swagger.v2.json is not on this machine; it is git-ignored, `npm run spec:update` downloads it): it is the pinned document, and pruned.json is exactly what pruning it gives', () => {});
    return;
  }

  it('on this machine is the document that spec/README.md pins', () => {
    const sha = sha256Of(read(documentUrl));
    expect(
      sha,
      'spec/swagger.v2.json is not the pinned document (its SHA-256 differs from spec/README.md). ' +
        'Run `npm run spec:update` to take the current download as the pinned document, or delete the file to skip this check.',
    ).toBe(pin.sha256);
  });

  it('pruned.json is exactly what pruneSpec makes of it and endpoints.txt', () => {
    const made = pruneSpec(JSON.parse(read(documentUrl)), endpoints);
    expect(made).toEqual(pruned);
    // Byte for byte as well, so that the file is what spec:prune writes.
    expect(JSON.stringify(made, null, 2) + '\n' === read(specUrl('pruned.json'))).toBe(true);
  });
});
