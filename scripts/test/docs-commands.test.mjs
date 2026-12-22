// Every `npm run <script>` that the documentation tells a reader to type must be a script of the root package.json
// (it is where these commands are run), so that a renamed script cannot leave a dead command in the docs.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');
const scripts = Object.keys(JSON.parse(read('package.json')).scripts);

const DOCS = [
  'README.md',
  'CONTRIBUTING.md',
  'RELEASING.md',
  'SECURITY.md',
  'spec/README.md',
  'docs/design.md',
  'packages/client/README.md',
  'packages/cli/README.md',
];

/** The script names after `npm run` in a text, with the arguments of `npm run` ignored. */
export function npmRunNames(text) {
  return [...text.matchAll(/npm run ([A-Za-z0-9:_-]+)/g)].map((m) => m[1]);
}

describe('npm run commands in the documentation', () => {
  it('finds names in a text', () => {
    expect(npmRunNames('Run `npm run spec:types` or npm run lint -- --fix, not npm test.')).toEqual(
      ['spec:types', 'lint'],
    );
  });

  it.each(DOCS)('%s names only scripts that exist', (doc) => {
    for (const name of npmRunNames(read(doc)))
      expect(scripts, `${doc}: npm run ${name}`).toContain(name);
  });

  it('is not vacuous: the contributing guide names some', () => {
    expect(npmRunNames(read('CONTRIBUTING.md')).length).toBeGreaterThan(4);
  });
});
