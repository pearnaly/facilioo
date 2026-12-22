import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { configPath, loadConfig } from '../src/config.js';
import { configDir } from '../src/paths.js';
import { seedLogin } from './fixtures.js';
import { harness, type Harness } from './harness.js';
import { CONTENT, syncPortal } from './sync-helpers.js';

vi.setConfig({ testTimeout: 20_000 });

/**
 * The harness pins `deps.platform` to 'win32' on every host. On a Windows host that is the host's own flavour of paths, on
 * Linux and macOS it is not, and the CLI must not care: a path of the file system is made absolute, joined and followed the
 * way the HOST does it. `deps.platform` only says which conventions apply (where the config lives, which hints to give, whether
 * names differ by case).
 *
 * These tests run the CLI in the flavour that is NOT the host's (CI on Linux pins win32; here on a Windows host that is
 * 'linux'), so the same mix-up shows on either kind of machine.
 */
const OTHER: NodeJS.Platform = process.platform === 'win32' ? 'linux' : 'win32';

/** A harness whose `deps.platform` is the other flavour, logged in to `fake`, with the config where that platform keeps it. */
async function otherFlavour(fake = syncPortal()): Promise<Harness> {
  const h = harness({ fetch: fake.fetch });
  if (OTHER === 'linux') {
    // A Windows path in FACILIOO_CONFIG_DIR is no absolute path for 'linux': seed where the linux convention looks, then let it look.
    h.deps.env.FACILIOO_CONFIG_DIR = configDir({}, OTHER, h.dir);
    await seedLogin(h);
    delete h.deps.env.FACILIOO_CONFIG_DIR;
    delete h.deps.env.FACILIOO_CACHE_DIR;
  } else {
    await seedLogin(h);
  }
  h.deps.platform = OTHER;
  return h;
}

const configOf = (h: Harness) =>
  loadConfig(
    h.deps.env.FACILIOO_CONFIG_DIR ?? configDir(h.deps.env, h.deps.platform, h.deps.homedir),
  );

describe('paths of the file system under a platform that is not the host', () => {
  it('stores sync.out and sync.mapping made absolute the way the host does it', async () => {
    const h = await otherFlavour();
    const out = join(h.dir, 'docs', 'sub');
    expect(await h.run('--json', 'config', 'set', 'sync.out', out)).toBe(0);
    expect(JSON.parse(h.out())).toEqual({ key: 'sync.out', value: out });
    expect(await h.run('config', 'set', 'sync.mapping', join('rules', 'map.json'))).toBe(0); // relative: against the working directory
    const config = configOf(h);
    expect(config.sync.out).toBe(out);
    expect(config.sync.mapping).toBe(resolve(h.dir, 'rules', 'map.json'));
    expect(
      existsSync(
        configPath(
          h.deps.env.FACILIOO_CONFIG_DIR ?? configDir(h.deps.env, h.deps.platform, h.deps.homedir),
        ),
      ),
    ).toBe(true);
  });

  it('follows a mapping file that was set with config set, and writes into the root it names', async () => {
    const fake = syncPortal();
    const h = await otherFlavour(fake);
    const root = join(h.dir, 'Verwaltung');
    mkdirSync(root);
    const mappingPath = join(h.dir, 'mapping.json');
    writeFileSync(
      mappingPath,
      JSON.stringify({ properties: { '101': root }, filename: '{date}_{title}{ext}' }),
    );
    expect(await h.run('config', 'set', 'sync.mapping', mappingPath)).toBe(0);
    expect(await h.run('config', 'set', 'sync.out', join(h.dir, 'configured'))).toBe(0);
    expect(await h.run('documents', 'sync')).toBe(0);
    expect(
      readFileSync(join(root, 'Abrechnungen', 'Wirtschaftspläne', '2026-11-30_WP 2027.pdf')),
    ).toEqual(CONTENT[900]);
    expect(existsSync(join(h.dir, 'configured', 'account', 'Abrechnungen'))).toBe(true); // the unmapped documents: the output folder from the config
    expect(existsSync(join(h.dir, 'configured', 'Musterhaus'))).toBe(false);
  });

  it('says what is wrong with a mapping file that is missing, naming the path that was set', async () => {
    const h = await otherFlavour();
    const mappingPath = join(h.dir, 'nowhere.json');
    expect(await h.run('config', 'set', 'sync.mapping', mappingPath)).toBe(0);
    expect(await h.run('documents', 'sync', '--out', join(h.dir, 'out'))).toBe(4);
    expect(h.err()).toContain(`cannot read ${mappingPath}`);
  });
});
