import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkSpecFiles, readSpecFiles } from '../check-spec-prose.mjs';

const clean = JSON.stringify({ openapi: '3.0.1', info: { version: 'v2.0' }, paths: {} });
const prose = JSON.stringify({
  openapi: '3.0.1',
  info: { version: 'v2.0', title: 'An API' },
  paths: { '/api/x': { get: { summary: 's', responses: { 200: { description: 'ok' } } } } },
});

describe('checkSpecFiles', () => {
  it('passes files without prose, and files outside spec/*.json', () => {
    expect(
      checkSpecFiles([
        { path: 'spec/pruned.json', text: clean },
        { path: 'spec/endpoints.txt', text: 'GET /api/x\n' },
        { path: 'spec/README.md', text: 'description: this is a readme\n' },
        { path: 'packages/client/package.json', text: prose },
      ]),
    ).toEqual([]);
  });

  it('reports the prose of a JSON file under spec/, with the first place and the count', () => {
    const problems = checkSpecFiles([{ path: 'spec/pruned.json', text: prose }]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(
      /^spec\/pruned\.json carries prose: 3 keys, the first at \/info\/title/,
    );
  });

  it('looks at every JSON file under spec/, at any depth', () => {
    const problems = checkSpecFiles([
      { path: 'spec/old/other.json', text: prose },
      { path: 'spec/pruned.json', text: clean },
    ]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('spec/old/other.json');
  });

  it('refuses the pinned document of facilioo as a tracked file, whatever is in it', () => {
    const problems = checkSpecFiles([{ path: 'spec/swagger.v2.json', text: clean }]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/spec\/swagger\.v2\.json is tracked/);
    expect(problems[0]).toContain('git rm --cached spec/swagger.v2.json');
  });

  it('reports a file that is not JSON', () => {
    expect(checkSpecFiles([{ path: 'spec/pruned.json', text: '{ nope' }])).toEqual([
      'spec/pruned.json is not valid JSON',
    ]);
  });

  it('does not take a property that is called description for prose', () => {
    const named = JSON.stringify({
      components: {
        schemas: { Doc: { type: 'object', properties: { description: { type: 'string' } } } },
      },
    });
    expect(checkSpecFiles([{ path: 'spec/pruned.json', text: named }])).toEqual([]);
  });
});

describe('readSpecFiles', () => {
  const dirs = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('without git, reads the JSON files of spec/ except the pinned document, which is not tracked anywhere', () => {
    const root = mkdtempSync(join(tmpdir(), 'facilioo-spec-files-'));
    dirs.push(root);
    mkdirSync(join(root, 'spec'));
    writeFileSync(join(root, 'spec', 'pruned.json'), clean);
    writeFileSync(join(root, 'spec', 'swagger.v2.json'), prose);
    writeFileSync(join(root, 'spec', 'README.md'), 'x');
    const files = readSpecFiles(root, { useGit: false });
    expect(files.map((file) => file.path)).toEqual(['spec/pruned.json']);
    expect(files[0]?.text).toBe(clean);
  });

  it('reads what git tracks under spec/ when the folder is a repository', () => {
    // This repository: its pruned.json is tracked, its pinned document is not.
    const files = readSpecFiles(fileURLToPath(new URL('../..', import.meta.url)));
    const paths = files.map((file) => file.path);
    expect(paths).toContain('spec/pruned.json');
    expect(paths).not.toContain('spec/swagger.v2.json');
  });
});
