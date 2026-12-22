// Runs updateSpec against temp directories with a fake fetch. Never touches the network or the real spec/.
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findProse, pruneSpec } from '../prune-spec.mjs';
import { takeAttempts } from './no-network-preload.mjs';
import {
  COMMAND_RETRY_DELAYS_MS,
  readPin,
  reportFailure,
  restoreAdvice,
  UpdateError,
  updateSpec,
  updateSpecAsCommand,
} from '../update-spec.mjs';

// The real fs, except for two things.
// - A test can make a write or a removal of one exact path fail: it sets faults.writeFileSync or
//   faults.rmSync to a function that gets the path and throws (see failFs). updateSpec puts a replaced
//   file back with these two calls, and the real fs cannot be made to fail transiently on every platform.
// - The real write and the real removal wait out a host's lock (see host.settle), after the fault hook, so
//   that a planned fault reaches updateSpec as it is and an unplanned one never does.
const { faults, host } = vi.hoisted(() => ({
  faults: { writeFileSync: undefined, rmSync: undefined },
  host: {
    // On Windows a virus scanner, the indexer or OneDrive has a file open for a moment now and then, and
    // the real fs fails with EPERM, EBUSY or EACCES. updateSpec retries that, and the tests count its
    // attempts and its pauses exactly (see packages/cli/test/atomic.test.ts, settledRename). So the real
    // call that a test hands to updateSpec waits and tries again here, unseen by the code under test.
    // Beware: a test that relies on a real, lasting EPERM, EBUSY or EACCES from writeFileSync or rmSync would
    // wait about 2.5 s per call here on Windows (times the attempts of the script) and could time out. Such
    // a test must inject the failure through failFs instead.
    settle(op) {
      for (const ms of [10, 20, 40, 80, 160, 320, 640, 1280]) {
        try {
          return op();
        } catch (err) {
          if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(err?.code)) {
            throw err;
          }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
        }
      }
      return op();
    },
  },
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    writeFileSync: (path, ...rest) => {
      faults.writeFileSync?.(path);
      return host.settle(() => actual.writeFileSync(path, ...rest));
    },
    rmSync: (path, ...rest) => {
      faults.rmSync?.(path);
      return host.settle(() => actual.rmSync(path, ...rest));
    },
  };
});

const ENDPOINTS = ['# test endpoints', 'GET /api/a', 'POST /api/a', ''].join('\n');
const ZERO_SHA = '0'.repeat(64);
const README = `# spec\n\n- Downloaded: 2026-01-01\n- SHA-256: \`${ZERO_SHA}\` (of the document)\n- more text\n`;
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
// What the README says after update-spec wrote this document on this day.
const pinnedReadme = (document, today) =>
  README.replace('2026-01-01', today).replace(ZERO_SHA, sha256(document));
const documentText = (spec) => JSON.stringify(spec, null, 2) + '\n';
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });

const SPEC = {
  openapi: '3.0.1',
  info: { title: 't', version: 'v2.0' },
  paths: {
    '/api/a': {
      get: { responses: { 200: { content: { 'application/json': { schema: ref('A') } } } } },
      post: { responses: {} },
    },
    '/api/other': { get: { responses: {} } },
  },
  components: { schemas: { A: { type: 'object' }, Unused: { type: 'object' } } },
};

const dirs = [];
afterEach(() => {
  faults.writeFileSync = undefined;
  faults.rmSync = undefined;
  // A file that a scanner holds for a moment must not fail a test that passed.
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// A temp "spec/" directory with endpoints.txt and README.md, plus any extra files.
function makeSpecDir(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'facilioo-update-spec-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'endpoints.txt'), ENDPOINTS);
  writeFileSync(join(dir, 'README.md'), README);
  for (const [name, content] of Object.entries(extra)) writeFileSync(join(dir, name), content);
  return dir;
}

const snapshot = (dir) =>
  Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((name) => [name, readFileSync(join(dir, name), 'utf8')]),
  );
const respond =
  (body, status = 200) =>
  async () =>
    new Response(body, { status });
const respondJson = (value, status = 200) => respond(JSON.stringify(value), status);

async function failure(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('expected updateSpec to fail');
}

describe('updateSpec: failures write nothing', () => {
  const OLD = { 'swagger.v2.json': '{"old":"spec"}\n', 'pruned.json': '{"old":"pruned"}\n' };

  async function expectUntouched(dir, fetchImpl, exitCode, message) {
    const before = snapshot(dir);
    const err = await failure(updateSpec({ specDir: dir, fetchImpl, today: '2030-05-05' }));
    expect(err).toBeInstanceOf(UpdateError);
    expect(err.exitCode).toBe(exitCode);
    expect(err.message).toMatch(message);
    expect(err.message).not.toContain('\n');
    expect(snapshot(dir)).toEqual(before);
  }

  it('on HTTP 503', async () => {
    await expectUntouched(
      makeSpecDir(OLD),
      respond('Service Unavailable', 503),
      2,
      /download failed: HTTP 503/,
    );
  });

  it('on an HTML body', async () => {
    const html = '<!DOCTYPE html><html><body>Maintenance</body></html>';
    await expectUntouched(makeSpecDir(OLD), respond(html), 2, /not valid JSON/);
  });

  it.each([
    ['an object that is not a spec', { hello: 'world' }],
    ['null', null],
    ['an array', []],
    ['a spec without paths', { openapi: '3.0.1' }],
    ['a spec without a version string', { openapi: 3, paths: {} }],
  ])('on valid JSON that is %s', async (_name, value) => {
    await expectUntouched(makeSpecDir(OLD), respondJson(value), 2, /not an OpenAPI spec/);
  });

  it('when the new spec has dropped an endpoint from endpoints.txt', async () => {
    const dropped = structuredClone(SPEC);
    delete dropped.paths['/api/a'].post;
    await expectUntouched(
      makeSpecDir(OLD),
      respondJson(dropped),
      3,
      /new spec no longer satisfies endpoints\.txt: endpoint not in spec: POST \/api\/a/,
    );
  });

  it('when the new spec uses a reference the pruning cannot follow', async () => {
    const odd = structuredClone(SPEC);
    odd.paths['/api/a'].get.parameters = [{ $ref: '#/components/parameters/Foo' }];
    await expectUntouched(
      makeSpecDir(OLD),
      respondJson(odd),
      3,
      /no longer satisfies endpoints\.txt: unsupported \$ref/,
    );
  });

  it('on a network error', async () => {
    const fetchImpl = async () => {
      throw new TypeError('fetch failed', {
        cause: new Error('getaddrinfo ENOTFOUND api.example.invalid'),
      });
    };
    await expectUntouched(makeSpecDir(OLD), fetchImpl, 2, /download failed: .*ENOTFOUND/);
  });

  it('when the connection drops while the body is read', async () => {
    const fetchImpl = async () => {
      const body = new ReadableStream({
        pull() {
          throw new TypeError('terminated');
        },
      });
      return new Response(body, { status: 200 });
    };
    await expectUntouched(makeSpecDir(OLD), fetchImpl, 2, /download failed: terminated/);
  });

  it('when the README no longer has a download date line', async () => {
    const dir = makeSpecDir(OLD);
    writeFileSync(join(dir, 'README.md'), `# spec\n\nno date here\n- SHA-256: \`${ZERO_SHA}\`\n`);
    const before = snapshot(dir);
    const err = await failure(
      updateSpec({ specDir: dir, fetchImpl: respondJson(SPEC), today: '2030-05-05' }),
    );
    expect(err).toBeInstanceOf(UpdateError);
    expect(err.exitCode).toBe(4);
    expect(err.message).toMatch(/README\.md has no "Downloaded: YYYY-MM-DD" line/);
    expect(snapshot(dir)).toEqual(before);
  });

  it('when the README no longer has a SHA-256 line', async () => {
    const dir = makeSpecDir(OLD);
    writeFileSync(join(dir, 'README.md'), '# spec\n\n- Downloaded: 2026-01-01\n');
    const before = snapshot(dir);
    const err = await failure(
      updateSpec({ specDir: dir, fetchImpl: respondJson(SPEC), today: '2030-05-05' }),
    );
    expect(err).toBeInstanceOf(UpdateError);
    expect(err.exitCode).toBe(4);
    expect(err.message).toMatch(/README\.md has no "SHA-256: `<64 hex digits>`" line/);
    expect(err.message).not.toContain('\n');
    expect(snapshot(dir)).toEqual(before);
  });

  it('when there is no README', async () => {
    const dir = makeSpecDir(OLD);
    rmSync(join(dir, 'README.md'));
    const before = snapshot(dir);
    const err = await failure(
      updateSpec({ specDir: dir, fetchImpl: respondJson(SPEC), today: '2030-05-05' }),
    );
    expect(err).toBeInstanceOf(UpdateError);
    expect(err.exitCode).toBe(4);
    expect(err.message).toMatch(/README\.md could not be read/);
    expect(snapshot(dir)).toEqual(before);
  });
});

describe('updateSpec: download', () => {
  it('asks for the spec URL with a timeout signal', async () => {
    const dir = makeSpecDir();
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, signal: init?.signal });
      return new Response(JSON.stringify(SPEC));
    };
    await updateSpec({ specDir: dir, fetchImpl, today: '2030-05-05' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.facilioo.de/swagger/v2.0/swagger.json');
    expect(calls[0].signal).toBeInstanceOf(AbortSignal);
  });

  it('gives up after the timeout and reports it in one line', async () => {
    const dir = makeSpecDir();
    const hangs = (_url, init) =>
      new Promise((_resolve, reject) =>
        init.signal.addEventListener('abort', () => reject(init.signal.reason)),
      );
    const err = await failure(
      updateSpec({ specDir: dir, fetchImpl: hangs, timeoutMs: 20, today: '2030-05-05' }),
    );
    expect(err).toBeInstanceOf(UpdateError);
    expect(err.exitCode).toBe(2);
    expect(err.message).toMatch(/^download failed: /);
    expect(err.message).not.toContain('\n');
    expect(Object.keys(snapshot(dir))).toEqual(['README.md', 'endpoints.txt']);
  });
});

// The upstream document generates its example values from the current date and time ("now minus N days"), so
// two downloads on different days differ in example dates and times alone. These documents do the same:
// examples in a used endpoint, in a used schema and in an unused endpoint, and a time in a description that is
// not an example. None of it reaches pruned.json: the pruning leaves the prose out.
function specAt({ day = '2026-12-20', time = '14:25:49', patch } = {}) {
  const spec = structuredClone(SPEC);
  const stamp = `${day}T${time}Z`;
  const json = spec.paths['/api/a'].get.responses[200].content['application/json'];
  json.example = { created: stamp, text: `Checked on 10/31/2026 ${time}` };
  json.examples = { sample: { value: { created: stamp } } };
  spec.components.schemas.A = {
    type: 'object',
    properties: {
      created: {
        type: 'string',
        format: 'date-time',
        example: stamp,
        description: 'Valid from 09:00:00',
      },
    },
  };
  spec.paths['/api/other'].get.parameters = [
    { name: 'since', in: 'query', example: stamp, schema: { type: 'string' } },
  ];
  patch?.(spec);
  return spec;
}

const NEXT_DAY = { day: '2026-12-21', time: '09:01:02' };
const mtimes = (dir) =>
  Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((name) => [name, statSync(join(dir, name)).mtimeMs]),
  );

// Puts every file's modification time far in the past, so that any rewrite shows up as a new time.
function ageFiles(dir) {
  const past = new Date('2020-01-01T00:00:00Z');
  for (const name of readdirSync(dir)) utimesSync(join(dir, name), past, past);
}

const firstRun = (dir, spec = specAt()) =>
  updateSpec({ specDir: dir, fetchImpl: respondJson(spec), today: '2030-05-05' });
const secondRun = (dir, spec) =>
  updateSpec({ specDir: dir, fetchImpl: respondJson(spec), today: '2031-06-06' });
const prunedText = (spec) => JSON.stringify(pruneSpec(spec, ENDPOINTS.split('\n')), null, 2) + '\n';

describe('updateSpec: success', () => {
  it('writes the document, the pruned spec and the README pin, and nothing else', async () => {
    const dir = makeSpecDir();
    const spec = specAt();
    const result = await updateSpec({
      specDir: dir,
      fetchImpl: respondJson(spec),
      today: '2030-05-05',
    });

    expect(result).toMatchObject({
      changed: true,
      documentWritten: true,
      prunedChanged: true,
      paths: 1,
      schemas: 1,
    });
    expect(result.written).toEqual(['swagger.v2.json', 'pruned.json', 'README.md']);
    const files = snapshot(dir);
    expect(Object.keys(files)).toEqual([
      'README.md',
      'endpoints.txt',
      'pruned.json',
      'swagger.v2.json',
    ]);
    expect(files['swagger.v2.json']).toBe(documentText(spec));
    expect(files['pruned.json']).toBe(prunedText(spec));
    expect(files['README.md']).toBe(pinnedReadme(documentText(spec), '2030-05-05'));
    expect(files['endpoints.txt']).toBe(ENDPOINTS);
  });

  it('leaves the prose of the document out of pruned.json', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const files = snapshot(dir);
    expect(findProse(JSON.parse(files['swagger.v2.json'])).length).toBeGreaterThan(0);
    expect(findProse(JSON.parse(files['pruned.json']))).toEqual([]);
    expect(files['pruned.json']).not.toContain('Valid from');
    expect(files['pruned.json']).not.toContain('2026-12-20T14:25:49Z');
  });

  it('reports no change on an identical second run, and leaves every file alone', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    ageFiles(dir);
    const before = snapshot(dir);
    const timesBefore = mtimes(dir);

    const result = await updateSpec({
      specDir: dir,
      fetchImpl: respondJson(specAt()),
      today: '2031-06-06',
    });

    expect(result).toMatchObject({
      changed: false,
      documentWritten: false,
      prunedChanged: false,
      written: [],
    });
    expect(snapshot(dir)).toEqual(before);
    expect(mtimes(dir)).toEqual(timesBefore);
    expect(before['README.md']).toContain('Downloaded: 2030-05-05');
  });

  it('does not take new example dates and times for a change, and touches nothing', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    ageFiles(dir);
    const before = snapshot(dir);
    const timesBefore = mtimes(dir);

    const result = await secondRun(dir, specAt(NEXT_DAY));

    expect(result).toMatchObject({ changed: false, documentWritten: false, written: [] });
    expect(snapshot(dir)).toEqual(before);
    expect(mtimes(dir)).toEqual(timesBefore);
    // The document on disk is still the one that was pinned, with its own example values.
    expect(before['swagger.v2.json']).toContain('2026-12-20T14:25:49Z');
    expect(before['swagger.v2.json']).not.toContain('2026-12-21');
  });

  it.each([
    [
      'the prose of a used endpoint',
      (spec) => {
        spec.components.schemas.A.properties.created.description = 'When it was made';
        spec.paths['/api/a'].post.summary = 'changed upstream';
      },
    ],
    [
      'an unused endpoint',
      (spec) => {
        spec.paths['/api/other'].get.summary = 'changed upstream';
        spec.paths['/api/other'].get.responses = { 200: { description: 'new' } };
      },
    ],
  ])('does not count a change of %s as a change', async (_name, patch) => {
    const dir = makeSpecDir();
    await firstRun(dir);
    ageFiles(dir);
    const before = snapshot(dir);

    const result = await secondRun(dir, specAt({ ...NEXT_DAY, patch }));

    expect(result).toMatchObject({ changed: false, prunedChanged: false, written: [] });
    expect(snapshot(dir)).toEqual(before);
  });

  it.each([
    [
      'the type of a property',
      (spec) => (spec.components.schemas.A.properties.created.type = 'integer'),
    ],
    ['a new property', (spec) => (spec.components.schemas.A.properties.extra = { type: 'string' })],
    ['a new enum value', (spec) => (spec.components.schemas.A.properties.kind = { enum: [1, 2] })],
  ])('writes all three files when %s of a used endpoint changed', async (_name, patch) => {
    const dir = makeSpecDir();
    await firstRun(dir);

    const next = specAt({ ...NEXT_DAY, patch });
    const result = await secondRun(dir, next);

    expect(result).toMatchObject({ changed: true, documentWritten: true, prunedChanged: true });
    expect(result.written).toEqual(['swagger.v2.json', 'pruned.json', 'README.md']);
    const files = snapshot(dir);
    expect(files['swagger.v2.json']).toBe(documentText(next));
    expect(files['swagger.v2.json']).toContain('2026-12-21T09:01:02Z');
    expect(files['pruned.json']).toBe(prunedText(next));
    expect(files['README.md']).toBe(pinnedReadme(documentText(next), '2031-06-06'));
  });

  it('compares a property that is literally named example', async () => {
    const withExampleProperty = (type, exampleOfIt) => (spec) => {
      spec.components.schemas.A.properties.example = { type, example: exampleOfIt };
    };
    const dir = makeSpecDir();
    await firstRun(dir, specAt({ patch: withExampleProperty('string', 'x') }));
    ageFiles(dir);
    const before = snapshot(dir);

    // A new example value for that property is noise ...
    const same = await secondRun(
      dir,
      specAt({ ...NEXT_DAY, patch: withExampleProperty('string', 'y') }),
    );
    expect(same.changed).toBe(false);
    expect(snapshot(dir)).toEqual(before);

    // ... but its type is part of the schema.
    const next = specAt({ ...NEXT_DAY, patch: withExampleProperty('integer', 7) });
    const changed = await secondRun(dir, next);
    expect(changed).toMatchObject({ changed: true, documentWritten: true, prunedChanged: true });
    expect(readFileSync(join(dir, 'swagger.v2.json'), 'utf8')).toBe(documentText(next));
  });

  it('does not see a CRLF checkout of the same content as a change', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    for (const name of ['swagger.v2.json', 'pruned.json']) {
      const file = join(dir, name);
      writeFileSync(file, readFileSync(file, 'utf8').replace(/\n/g, '\r\n'));
    }
    const result = await secondRun(dir, specAt());
    expect(result.changed).toBe(false);
  });
});

// spec/swagger.v2.json is facilioo's own document. It is not in the repository (git-ignored), and the pin in
// spec/README.md says which document the committed pruned.json was made from: its SHA-256 and download date.
describe('updateSpec: the local document and its pin', () => {
  // A checkout of the repository: pruned.json and the README pin are there, the document is not.
  async function freshClone() {
    const dir = makeSpecDir();
    await firstRun(dir);
    ageFiles(dir);
    rmSync(join(dir, 'swagger.v2.json'));
    return dir;
  }

  it('is downloaded when it is missing, although pruned.json is up to date, and the pin follows', async () => {
    const dir = await freshClone();
    const prunedBefore = readFileSync(join(dir, 'pruned.json'), 'utf8');
    const prunedTime = statSync(join(dir, 'pruned.json')).mtimeMs;
    const next = specAt(NEXT_DAY);

    const result = await secondRun(dir, next);

    expect(result).toMatchObject({
      changed: true,
      documentWritten: true,
      prunedChanged: false,
      written: ['swagger.v2.json', 'README.md'],
    });
    const files = snapshot(dir);
    expect(files['swagger.v2.json']).toBe(documentText(next));
    expect(files['README.md']).toBe(pinnedReadme(documentText(next), '2031-06-06'));
    expect(files['pruned.json']).toBe(prunedBefore);
    expect(statSync(join(dir, 'pruned.json')).mtimeMs).toBe(prunedTime);
  });

  it('is replaced when it is not the pinned document, and not when it is', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    ageFiles(dir);
    const timesBefore = mtimes(dir);

    // The pinned one: nothing to do.
    expect((await secondRun(dir, specAt(NEXT_DAY))).changed).toBe(false);
    expect(mtimes(dir)).toEqual(timesBefore);

    // Another one (a hand-made download, an older copy): the download replaces it, and the pin follows.
    writeFileSync(join(dir, 'swagger.v2.json'), documentText(specAt(NEXT_DAY)));
    const next = specAt({ day: '2027-01-02', time: '03:04:05' });
    const result = await secondRun(dir, next);
    expect(result).toMatchObject({
      changed: true,
      documentWritten: true,
      prunedChanged: false,
      written: ['swagger.v2.json', 'README.md'],
    });
    expect(readFileSync(join(dir, 'swagger.v2.json'), 'utf8')).toBe(documentText(next));
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe(
      pinnedReadme(documentText(next), '2031-06-06'),
    );
  });

  it('is the pinned one when only its line ends differ', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const file = join(dir, 'swagger.v2.json');
    writeFileSync(file, readFileSync(file, 'utf8').replace(/\n/g, '\r\n'));
    ageFiles(dir);
    const timesBefore = mtimes(dir);
    expect((await secondRun(dir, specAt())).changed).toBe(false);
    expect(mtimes(dir)).toEqual(timesBefore);
  });

  it('writes only the README when the document on disk is what the download gives, but not what the README pins', async () => {
    const dir = makeSpecDir();
    const spec = specAt();
    await firstRun(dir, spec);
    writeFileSync(join(dir, 'README.md'), README); // a pin of some other document
    ageFiles(dir);

    const result = await secondRun(dir, spec);

    expect(result).toMatchObject({ documentWritten: true, prunedChanged: false });
    expect(result.written).toEqual(['README.md']);
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe(
      pinnedReadme(documentText(spec), '2031-06-06'),
    );
  });

  it('is written first and removed again when a later write fails, if it did not exist before', async () => {
    const dir = await freshClone();
    const before = snapshot(dir);

    const err = await failure(
      updateSpec({
        specDir: dir,
        fetchImpl: respondJson(specAt(NEXT_DAY)),
        today: '2031-06-06',
        rename: flakyRename({ 'README.md': always('EPERM') }),
        platform: 'linux',
      }),
    );

    expect(err.exitCode).toBe(5);
    expect(err.message).toContain('could not replace README.md');
    expect(snapshot(dir)).toEqual(before);
    expect(listTemps(dir)).toEqual([]);
  });

  it('stops with exit 4 before writing anything when the README cannot say which document is pinned', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    writeFileSync(join(dir, 'README.md'), '# spec\n\n- Downloaded: 2030-05-05\n');
    const before = snapshot(dir);

    // Even with nothing new to write: the pin cannot be checked.
    const err = await failure(secondRun(dir, specAt()));
    expect(err.exitCode).toBe(4);
    expect(snapshot(dir)).toEqual(before);
  });
});

describe('readPin', () => {
  const sha = 'a'.repeat(64);

  it('reads the date and the SHA-256 of the pinned document', () => {
    expect(
      readPin(`- Downloaded: 2026-12-20
- SHA-256: \`${sha}\` (of the file)
`),
    ).toEqual({
      date: '2026-12-20',
      sha256: sha,
    });
  });

  it('answers null for what the README does not have', () => {
    expect(readPin('# spec\n')).toEqual({ date: null, sha256: null });
    expect(readPin(`SHA-256: \`${sha.slice(1)}\``).sha256).toBeNull();
    expect(readPin(`SHA-256: \`${sha.toUpperCase()}\``).sha256).toBeNull();
  });
});

// The three files an update replaces, in the order it replaces them.
const NAMES = ['swagger.v2.json', 'pruned.json', 'README.md'];
const changedUsedEndpoint = (spec) =>
  (spec.components.schemas.A.properties.created.type = 'integer');
const listTemps = (dir) => readdirSync(dir).filter((name) => name.endsWith('.tmp'));

// Failure plans: a function from the attempt number (0 for the first) to the error code of that
// attempt, or nothing for an attempt that goes through.
const first =
  (...codes) =>
  (attempt) =>
    codes[attempt];
const always = (code) => () => code;

const simulated = (code, what) =>
  Object.assign(new Error(`${code}: simulated failure, ${what}`), { code });

// The real rename. A host's lock is waited out here, unseen by the code under test, so that only the
// plan's failures reach it and its attempts and pauses stay exact.
const realRename = (from, to) => host.settle(() => renameSync(from, to));

// A rename that follows a plan per target file name, e.g. { 'pruned.json': always('EPERM') }, and
// otherwise really renames (realRename). rename.attempts counts the calls per target file name.
// onFirstFailure runs once, just before the first simulated failure is thrown.
function flakyRename(plan, onFirstFailure) {
  const attempts = {};
  let failed = false;
  const rename = (from, to) => {
    const name = basename(to);
    const attempt = attempts[name] ?? 0;
    attempts[name] = attempt + 1;
    const code = plan[name]?.(attempt);
    if (code) {
      if (!failed) {
        failed = true;
        onFirstFailure?.();
      }
      throw simulated(code, `rename '${from}' -> '${to}'`);
    }
    realRename(from, to);
  };
  rename.attempts = attempts;
  return rename;
}

// The nth of the three renames fails on every attempt, so that no retry can get past it.
const failingRename = (n, onFail, code = 'EPERM') =>
  flakyRename({ [NAMES[n - 1]]: always(code) }, onFail);

// Makes the real write ('writeFileSync') or removal ('rmSync') of exactly this path follow a plan
// (see first and always). Returns a counter: seen.attempts is the number of calls for that path.
// Several paths can be planned for one operation.
function failFs(op, path, plan) {
  const seen = { attempts: 0 };
  const before = faults[op];
  faults[op] = (target) => {
    before?.(target);
    if (target !== path) return;
    const code = plan(seen.attempts);
    seen.attempts += 1;
    if (code) throw simulated(code, `${op} ${target}`);
  };
  return seen;
}

// A sleep that does not wait: it records the pauses it was asked for.
function recorder() {
  const sleeps = [];
  return {
    sleeps,
    sleep: (ms) => {
      sleeps.push(ms);
    },
  };
}

// Runs the update that changes a used endpoint, so that all three files are replaced. As on Windows,
// without a real wait, unless an option says otherwise.
const run = (dir, rename, options = {}) =>
  updateSpec({
    specDir: dir,
    fetchImpl: respondJson(specAt({ ...NEXT_DAY, patch: changedUsedEndpoint })),
    today: '2031-06-06',
    rename,
    platform: 'win32',
    sleep: () => {},
    ...options,
  });

describe('updateSpec: a failing write', () => {
  // A failure that lasts, on Windows (where it is retried first) and elsewhere (where it is not).
  it.each([1, 2, 3].flatMap((n) => ['win32', 'linux'].map((platform) => [n, platform])))(
    'restores the old files when rename number %i fails (on %s)',
    async (n, platform) => {
      const dir = makeSpecDir();
      await firstRun(dir);
      const before = snapshot(dir);

      const err = await failure(run(dir, failingRename(n), { platform }));

      expect(err).toBeInstanceOf(UpdateError);
      expect(err.exitCode).toBe(5);
      expect(err.message).toContain(NAMES[n - 1]);
      expect(err.message).not.toContain('\n');
      expect(err.message).not.toContain('could not restore');
      expect(snapshot(dir)).toEqual(before);
      expect(listTemps(dir)).toEqual([]);
    },
  );

  it('removes a file that did not exist before when a later rename fails', async () => {
    const dir = makeSpecDir();
    const before = snapshot(dir);

    const err = await failure(
      updateSpec({
        specDir: dir,
        fetchImpl: respondJson(specAt()),
        today: '2030-05-05',
        rename: failingRename(2),
        platform: 'win32',
        sleep: () => {},
      }),
    );

    expect(err.exitCode).toBe(5);
    expect(snapshot(dir)).toEqual(before);
    expect(listTemps(dir)).toEqual([]);
  });

  it('names the files it could not restore, and says how to get each one back', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    // While the second rename fails, the first file is made impossible to write back.
    const sabotage = () => {
      rmSync(join(dir, 'swagger.v2.json'));
      mkdirSync(join(dir, 'swagger.v2.json'));
    };

    const err = await failure(run(dir, failingRename(2, sabotage)));

    expect(err.exitCode).toBe(5);
    expect(err.message).toContain('pruned.json');
    expect(err.message).toMatch(/could not restore: swagger\.v2\.json/);
    // The document is not in git: downloading it again is what brings it back.
    expect(err.message).toContain('run: npm run spec:update (swagger.v2.json is not in git)');
    expect(err.message).not.toContain('git checkout');
    expect(err.message).not.toContain('\n');
    expect(listTemps(dir)).toEqual([]);
  });

  it('changes nothing when a temp file cannot be written', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const before = snapshot(dir);
    // A directory where the temp file of pruned.json belongs: the write fails after swagger.v2.json's temp file.
    mkdirSync(join(dir, `pruned.json.${process.pid}.tmp`));

    const err = await failure(run(dir));

    expect(err).toBeInstanceOf(UpdateError);
    expect(err.exitCode).toBe(5);
    expect(err.message).toContain('pruned.json');
    // The temp file already written for swagger.v2.json is gone; only the obstacle is left.
    expect(listTemps(dir)).toEqual([`pruned.json.${process.pid}.tmp`]);
    rmSync(join(dir, `pruned.json.${process.pid}.tmp`), { recursive: true });
    expect(snapshot(dir)).toEqual(before);
  });
});

// The rule is the CLI's (packages/cli/src/atomic.ts): on Windows only, a rename that fails with EPERM,
// EBUSY or EACCES is retried after each of 10, 20, 40, 80 and 160 ms, and the last error is thrown.
// Every test passes the platform and a recording sleep, so none of them depends on the host or on time.
describe('updateSpec: a transient failure of a rename', () => {
  const win32 = { platform: 'win32' };
  const attemptsFailing = (rename) => rename.attempts['pruned.json'];

  it('is retried on Windows, after each delay in order, and the update completes', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const next = specAt({ ...NEXT_DAY, patch: changedUsedEndpoint });
    const { sleeps, sleep } = recorder();
    const rename = flakyRename({
      'swagger.v2.json': first('EPERM', 'EBUSY', 'EACCES'),
      'README.md': first('EBUSY'),
    });

    const result = await run(dir, rename, { ...win32, sleep });

    expect(result).toMatchObject({ changed: true, documentWritten: true, prunedChanged: true });
    expect(result.written).toEqual(NAMES);
    const files = snapshot(dir);
    expect(files['swagger.v2.json']).toBe(JSON.stringify(next, null, 2) + '\n');
    expect(files['pruned.json']).toBe(prunedText(next));
    expect(files['README.md']).toContain('Downloaded: 2031-06-06');
    expect(listTemps(dir)).toEqual([]);
    expect(rename.attempts).toEqual({ 'swagger.v2.json': 4, 'pruned.json': 1, 'README.md': 2 });
    // Each rename starts over with the first delay.
    expect(sleeps).toEqual([10, 20, 40, 10]);
  });

  it('gives up after the last delay: the old files are back and the error is the same as ever', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const before = snapshot(dir);
    const { sleeps, sleep } = recorder();
    const rename = flakyRename({ 'pruned.json': always('EPERM') });

    const err = await failure(run(dir, rename, { ...win32, sleep }));

    expect(err).toBeInstanceOf(UpdateError);
    expect(err.exitCode).toBe(5);
    expect(err.message).toMatch(
      /^could not replace pruned\.json \(EPERM: simulated failure, rename '.*pruned\.json\.\d+\.tmp' -> '.*pruned\.json'\); the old files are in place, nothing was changed$/,
    );
    // The first attempt and one more after each of the five delays.
    expect(attemptsFailing(rename)).toBe(6);
    expect(sleeps).toEqual([10, 20, 40, 80, 160]);
    expect(rename.attempts['swagger.v2.json']).toBe(1);
    expect(rename.attempts['README.md']).toBeUndefined();
    expect(snapshot(dir)).toEqual(before);
    expect(listTemps(dir)).toEqual([]);
  });

  it('throws the error of the last attempt, after 1 + delays attempts of a list that is given', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const before = snapshot(dir);
    const { sleeps, sleep } = recorder();
    const rename = flakyRename({
      'pruned.json': first('EPERM', 'EBUSY', 'EACCES', 'EPERM', 'EPERM'),
    });

    const err = await failure(run(dir, rename, { ...win32, sleep, retryDelaysMs: [5, 6] }));

    expect(err.exitCode).toBe(5);
    expect(err.message).toContain('EACCES: simulated failure');
    expect(err.message).not.toMatch(/EPERM|EBUSY/);
    expect(attemptsFailing(rename)).toBe(3);
    expect(sleeps).toEqual([5, 6]);
    expect(snapshot(dir)).toEqual(before);
  });

  it('is not retried with an empty list of delays', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const { sleeps, sleep } = recorder();
    const rename = flakyRename({ 'pruned.json': always('EBUSY') });

    const err = await failure(run(dir, rename, { ...win32, sleep, retryDelaysMs: [] }));

    expect(err.exitCode).toBe(5);
    expect(attemptsFailing(rename)).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it.each([null, undefined])('uses the default delays when retryDelaysMs is %s', async (none) => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const { sleeps, sleep } = recorder();
    const rename = flakyRename({ 'pruned.json': always('EBUSY') });

    const err = await failure(run(dir, rename, { ...win32, sleep, retryDelaysMs: none }));

    expect(err.exitCode).toBe(5);
    expect(attemptsFailing(rename)).toBe(6);
    expect(sleeps).toEqual([10, 20, 40, 80, 160]);
  });

  it('waits longer when it runs as the command: the schedule of the CLI documents', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const { sleeps, sleep } = recorder();
    const rename = flakyRename({ 'pruned.json': always('EBUSY') });

    // updateSpecAsCommand is what the command line calls, with the same options as updateSpec.
    const err = await failure(
      updateSpecAsCommand({
        specDir: dir,
        fetchImpl: respondJson(specAt({ ...NEXT_DAY, patch: changedUsedEndpoint })),
        today: '2031-06-06',
        rename,
        ...win32,
        sleep,
      }),
    );

    expect(err.exitCode).toBe(5);
    expect(COMMAND_RETRY_DELAYS_MS).toEqual([100, 200, 400, 800, 1600, 2000]);
    expect(attemptsFailing(rename)).toBe(7);
    expect(sleeps).toEqual([100, 200, 400, 800, 1600, 2000]);
  });

  it("lets a caller's schedule win over the command's", async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const { sleeps, sleep } = recorder();
    const rename = flakyRename({ 'pruned.json': always('EBUSY') });
    const fetchImpl = respondJson(specAt({ ...NEXT_DAY, patch: changedUsedEndpoint }));
    const options = { specDir: dir, fetchImpl, today: '2031-06-06', rename, ...win32, sleep };

    await failure(updateSpecAsCommand({ ...options, retryDelaysMs: [5] }));

    expect(sleeps).toEqual([5]);
  });

  it('waits 0 ms for a delay that is not a finite number of at least 0', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const { sleeps, sleep } = recorder();
    const rename = flakyRename({ 'pruned.json': always('EBUSY') });

    await failure(
      run(dir, rename, { ...win32, sleep, retryDelaysMs: [Number.NaN, -1, 7, Infinity] }),
    );

    expect(attemptsFailing(rename)).toBe(5);
    expect(sleeps).toEqual([0, 0, 7, 0]);
  });

  it.each([
    ['linux', 'EPERM'],
    ['linux', 'EBUSY'],
    ['linux', 'EACCES'],
    ['darwin', 'EPERM'],
  ])('is not retried on %s (%s)', async (platform, code) => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const before = snapshot(dir);
    const { sleeps, sleep } = recorder();
    const rename = flakyRename({ 'swagger.v2.json': first(code) });

    const err = await failure(run(dir, rename, { platform, sleep }));

    expect(err.exitCode).toBe(5);
    expect(err.message).toContain(`${code}: simulated failure`);
    expect(rename.attempts).toEqual({ 'swagger.v2.json': 1 });
    expect(sleeps).toEqual([]);
    expect(snapshot(dir)).toEqual(before);
  });

  it.each(['ENOENT', 'EXDEV'])('is not retried on Windows when the code is %s', async (code) => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const before = snapshot(dir);
    const { sleeps, sleep } = recorder();
    const rename = flakyRename({ 'swagger.v2.json': first(code) });

    const err = await failure(run(dir, rename, { ...win32, sleep }));

    expect(err.exitCode).toBe(5);
    expect(err.message).toContain(`${code}: simulated failure`);
    expect(rename.attempts).toEqual({ 'swagger.v2.json': 1 });
    expect(sleeps).toEqual([]);
    expect(snapshot(dir)).toEqual(before);
  });

  it('stops retrying as soon as the code is not a transient one', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const { sleeps, sleep } = recorder();
    const rename = flakyRename({ 'pruned.json': first('EPERM', 'ENOENT', 'EPERM') });

    const err = await failure(run(dir, rename, { ...win32, sleep }));

    expect(err.message).toContain('ENOENT: simulated failure');
    expect(attemptsFailing(rename)).toBe(2);
    expect(sleeps).toEqual([10]);
  });

  it('follows the host platform when none is given', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const { sleeps, sleep } = recorder();
    const rename = flakyRename({ 'swagger.v2.json': first('EPERM') });

    const outcome = await run(dir, rename, { platform: undefined, sleep }).then(
      () => 'completed',
      (err) => err.exitCode,
    );

    // Only on a Windows host is the failure transient.
    expect(outcome).toBe(process.platform === 'win32' ? 'completed' : 5);
    expect(sleeps).toEqual(process.platform === 'win32' ? [10] : []);
  });

  it('really waits when no sleep is given', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const rename = flakyRename({ 'swagger.v2.json': first('EPERM', 'EBUSY') });

    // Not asserted: how long it took. This runs the synchronous sleep that is the default.
    const result = await run(dir, rename, { ...win32, sleep: undefined, retryDelaysMs: [1, 1] });

    expect(result.written).toEqual(NAMES);
    expect(rename.attempts['swagger.v2.json']).toBe(3);
  });
});

// The restore puts a replaced file back with a write, or removes a file that did not exist before.
// Either can meet the same transient lock as the rename, and a failed restore is the worst outcome.
describe('updateSpec: a transient failure while putting the old files back', () => {
  const win32 = { platform: 'win32', retryDelaysMs: [1, 2] };

  it('is retried: a write that fails twice and then goes through leaves nothing unrestored', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const before = snapshot(dir);
    const seen = failFs('writeFileSync', join(dir, 'swagger.v2.json'), first('EPERM', 'EBUSY'));
    const { sleeps, sleep } = recorder();

    const err = await failure(run(dir, failingRename(2), { ...win32, sleep }));

    expect(err.exitCode).toBe(5);
    expect(err.message).toContain('could not replace pruned.json');
    expect(err.message).not.toContain('could not restore');
    expect(err.message).toMatch(/; the old files are in place, nothing was changed$/);
    expect(seen.attempts).toBe(3);
    // First the rename of pruned.json waits out both delays and gives up, then the restore waits twice.
    expect(sleeps).toEqual([1, 2, 1, 2]);
    expect(snapshot(dir)).toEqual(before);
    expect(listTemps(dir)).toEqual([]);
  });

  it('is retried: a removal that fails once and then goes through', async () => {
    const dir = makeSpecDir(); // no spec files yet, so there is nothing old to write back
    const before = snapshot(dir);
    const seen = failFs('rmSync', join(dir, 'swagger.v2.json'), first('EBUSY'));
    const { sleeps, sleep } = recorder();

    const err = await failure(run(dir, failingRename(2), { ...win32, sleep }));

    expect(err.exitCode).toBe(5);
    expect(err.message).not.toContain('could not restore');
    expect(seen.attempts).toBe(2);
    expect(sleeps).toEqual([1, 2, 1]);
    expect(snapshot(dir)).toEqual(before);
    expect(listTemps(dir)).toEqual([]);
  });

  it('names the file after the last retry of a write that keeps failing', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const seen = failFs('writeFileSync', join(dir, 'swagger.v2.json'), always('EACCES'));
    const { sleeps, sleep } = recorder();

    const err = await failure(run(dir, failingRename(2), { ...win32, sleep }));

    expect(err.exitCode).toBe(5);
    expect(err.message).toMatch(
      /^could not replace pruned\.json \(EPERM: .*\); could not restore: swagger\.v2\.json - run: npm run spec:update \(swagger\.v2\.json is not in git\)$/,
    );
    expect(seen.attempts).toBe(3); // 1 + 2 delays
    expect(sleeps).toEqual([1, 2, 1, 2]);
    expect(listTemps(dir)).toEqual([]);
  });

  it('names the file after the last retry of a removal that keeps failing', async () => {
    const dir = makeSpecDir();
    const seen = failFs('rmSync', join(dir, 'swagger.v2.json'), always('EPERM'));
    const { sleeps, sleep } = recorder();

    const err = await failure(run(dir, failingRename(2), { ...win32, sleep }));

    expect(err.message).toMatch(
      /; could not restore: swagger\.v2\.json - run: npm run spec:update \(swagger\.v2\.json is not in git\)$/,
    );
    expect(seen.attempts).toBe(3);
    expect(sleeps).toEqual([1, 2, 1, 2]);
  });

  it('is not retried on Linux', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const seen = failFs('writeFileSync', join(dir, 'swagger.v2.json'), always('EPERM'));
    const { sleeps, sleep } = recorder();

    const err = await failure(run(dir, failingRename(2), { platform: 'linux', sleep }));

    expect(err.message).toMatch(
      /; could not restore: swagger\.v2\.json - run: npm run spec:update \(swagger\.v2\.json is not in git\)$/,
    );
    expect(seen.attempts).toBe(1);
    expect(sleeps).toEqual([]);
  });
});

describe('updateSpec: more than one file to put back', () => {
  const win32 = { platform: 'win32', retryDelaysMs: [1, 2] };

  it('restores an earlier file once, although its own rename needed retries', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const before = snapshot(dir);
    // Counts the restore writes of swagger.v2.json (the temp file has another name), and fails none.
    const restores = failFs('writeFileSync', join(dir, 'swagger.v2.json'), () => undefined);
    const { sleeps, sleep } = recorder();
    const rename = flakyRename({
      'swagger.v2.json': first('EPERM', 'EBUSY'),
      'pruned.json': always('EPERM'),
    });

    const err = await failure(run(dir, rename, { ...win32, sleep }));

    expect(err.exitCode).toBe(5);
    expect(err.message).toContain('could not replace pruned.json');
    expect(err.message).not.toContain('could not restore');
    expect(rename.attempts).toEqual({ 'swagger.v2.json': 3, 'pruned.json': 3 });
    expect(restores.attempts).toBe(1);
    expect(sleeps).toEqual([1, 2, 1, 2]);
    expect(snapshot(dir)).toEqual(before);
    expect(listTemps(dir)).toEqual([]);
  });

  // The files are put back in the opposite order of their replacement: pruned.json, then swagger.v2.json.
  it.each([
    [
      'swagger.v2.json',
      'pruned.json',
      [1, 2, 1, 1, 2],
      /; could not restore: swagger\.v2\.json - run: npm run spec:update \(swagger\.v2\.json is not in git\)$/,
    ],
    [
      'pruned.json',
      'swagger.v2.json',
      [1, 2, 1, 2, 1],
      /; could not restore: pruned\.json - run: git checkout -- spec\/$/,
    ],
  ])(
    'names only %s when it gives up while %s is put back after a retry',
    async (givesUp, recovers, expectedSleeps, advice) => {
      const dir = makeSpecDir();
      await firstRun(dir);
      const before = snapshot(dir);
      const gaveUp = failFs('writeFileSync', join(dir, givesUp), always('EPERM'));
      const recovered = failFs('writeFileSync', join(dir, recovers), first('EBUSY'));
      const { sleeps, sleep } = recorder();

      const err = await failure(run(dir, failingRename(3), { ...win32, sleep }));

      expect(err.exitCode).toBe(5);
      expect(err.message).toContain('could not replace README.md');
      // pruned.json is in git, swagger.v2.json is not: each is told how to get back.
      expect(err.message).toMatch(advice);
      expect(err.message).toContain(`could not restore: ${givesUp} - run:`);
      expect(gaveUp.attempts).toBe(3); // 1 + 2 delays
      expect(recovered.attempts).toBe(2);
      expect(readFileSync(join(dir, recovers), 'utf8')).toBe(before[recovers]);
      // README.md's rename waits out both delays, then the two restores one after the other.
      expect(sleeps).toEqual(expectedSleeps);
      expect(listTemps(dir)).toEqual([]);
    },
  );
});

// Removing the temp files is best effort: it is retried like the rest, and it never changes the error.
describe('updateSpec: removing the temp files after a failure', () => {
  const win32 = { platform: 'win32', retryDelaysMs: [1, 2] };
  const tempOf = (dir, name) => join(dir, `${name}.${process.pid}.tmp`);

  it('retries a removal that fails transiently once, and leaves no .tmp', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const seen = failFs('rmSync', tempOf(dir, 'pruned.json'), first('EBUSY'));
    const { sleeps, sleep } = recorder();

    const err = await failure(run(dir, failingRename(2), { ...win32, sleep }));

    expect(err.exitCode).toBe(5);
    expect(err.message).toMatch(/; the old files are in place, nothing was changed$/);
    expect(seen.attempts).toBe(2);
    // The rename of pruned.json waits out both delays and gives up, then its temp file's removal waits once.
    expect(sleeps).toEqual([1, 2, 1]);
    expect(listTemps(dir)).toEqual([]);
  });

  it('retries it after a failed temp write too', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    // A directory where the temp file of pruned.json belongs: its write fails after swagger.v2.json's temp file.
    mkdirSync(tempOf(dir, 'pruned.json'));
    const seen = failFs('rmSync', tempOf(dir, 'swagger.v2.json'), first('EPERM'));
    const { sleeps, sleep } = recorder();

    const err = await failure(run(dir, undefined, { ...win32, sleep }));

    expect(err.exitCode).toBe(5);
    expect(err.message).toMatch(/; nothing was changed$/);
    expect(seen.attempts).toBe(2);
    expect(sleeps).toEqual([1]);
    expect(listTemps(dir)).toEqual([`pruned.json.${process.pid}.tmp`]); // only the obstacle
  });

  it('stays best effort: a removal that keeps failing leaves the file and changes nothing else', async () => {
    const dir = makeSpecDir();
    await firstRun(dir);
    const before = snapshot(dir);
    const seen = failFs('rmSync', tempOf(dir, 'pruned.json'), always('EPERM'));
    const { sleeps, sleep } = recorder();

    const err = await failure(run(dir, failingRename(2), { ...win32, sleep }));

    expect(err.exitCode).toBe(5);
    expect(err.message).toMatch(/; the old files are in place, nothing was changed$/);
    expect(seen.attempts).toBe(3); // 1 + 2 delays
    expect(sleeps).toEqual([1, 2, 1, 2]);
    expect(listTemps(dir)).toEqual([`pruned.json.${process.pid}.tmp`]);
    faults.rmSync = undefined;
    rmSync(tempOf(dir, 'pruned.json'));
    expect(snapshot(dir)).toEqual(before);
  });
});

describe('restoreAdvice', () => {
  it('sends tracked files to git and the document to a new download', () => {
    expect(restoreAdvice(['pruned.json', 'README.md'])).toBe('git checkout -- spec/');
    expect(restoreAdvice(['swagger.v2.json'])).toBe(
      'npm run spec:update (swagger.v2.json is not in git)',
    );
    expect(restoreAdvice(['swagger.v2.json', 'README.md'])).toBe(
      'git checkout -- spec/ and npm run spec:update (swagger.v2.json is not in git)',
    );
  });
});

describe('reportFailure', () => {
  const lines = (err) => {
    const out = [];
    reportFailure(err, (line) => out.push(line));
    return out;
  };

  it.each([2, 3, 4])(
    'says nothing was changed for exit %i, which happens before any write',
    (code) => {
      expect(lines(new UpdateError('some reason', code))).toEqual([
        'spec:update failed: some reason',
        'Nothing in spec/ was changed.',
      ]);
    },
  );

  it('does not say nothing was changed for exit 5, a failed write', () => {
    const message =
      'could not replace pruned.json (EPERM); could not restore: swagger.v2.json - run: npm run spec:update (swagger.v2.json is not in git)';
    expect(lines(new UpdateError(message, 5))).toEqual([`spec:update failed: ${message}`]);
  });
});

describe('updateSpec: offline', () => {
  it('fails without an injected fetch, because the test setup disables the real one', async () => {
    const dir = makeSpecDir();
    const url = 'http://127.0.0.1:9/swagger.json'; // this machine, in case the backstop is ever broken
    const err = await failure(updateSpec({ specDir: dir, url }));
    expect(err).toBeInstanceOf(UpdateError);
    expect(err.exitCode).toBe(2);
    expect(err.message).toMatch(/network disabled in tests/);
    // updateSpec turned the tripwire's error into an ordinary download failure. The attempt is still
    // recorded, and vitest.setup.ts would fail this test for it, had it not been acknowledged here.
    expect(takeAttempts()).toEqual([url]);
  });

  it('reads endpoints.txt before it fetches', async () => {
    const dir = makeSpecDir();
    rmSync(join(dir, 'endpoints.txt'));
    let fetched = 0;
    const fetchImpl = async () => {
      fetched += 1;
      return new Response(JSON.stringify(SPEC));
    };
    const err = await failure(updateSpec({ specDir: dir, fetchImpl }));
    expect(err.message).toMatch(/ENOENT/);
    expect(fetched).toBe(0);
  });
});
