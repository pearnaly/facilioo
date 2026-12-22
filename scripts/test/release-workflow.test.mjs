// The release workflow is what holds the npm publishing rights (an OIDC token, no secret). These tests pin the
// shape that keeps that right away from everything that only tests the code: the tests run in a job that cannot
// ask for the token, and the job that can runs no install scripts of dependencies.
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';

const FILE = new URL('../../.github/workflows/release.yml', import.meta.url);
const workflow = yaml.load(readFileSync(FILE, 'utf8'));
const { test, stage } = workflow.jobs;

const runs = (job) => job.steps.filter((step) => step.run !== undefined).map((step) => step.run);
const names = (job) => job.steps.map((step) => step.name ?? step.run ?? step.uses);
const indexOfRun = (job, pattern) => job.steps.findIndex((step) => pattern.test(step.run ?? ''));

describe('release workflow: two jobs', () => {
  it('has a test job and a stage job, and nothing else', () => {
    expect(Object.keys(workflow.jobs)).toEqual(['test', 'stage']);
  });

  it('stage waits for test', () => {
    expect(stage.needs).toBe('test');
  });

  it('only stage can get the OIDC token: the workflow and the test job do not ask for it', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(test.permissions ?? workflow.permissions).not.toHaveProperty('id-token');
    expect(stage.permissions).toEqual({ 'id-token': 'write', contents: 'read' });
  });

  it('runs on a GitHub-hosted runner, as trusted publishing needs', () => {
    expect(stage['runs-on']).toBe('ubuntu-latest');
    expect(test['runs-on']).toBe('ubuntu-latest');
  });

  it('keeps the file name that the trusted publisher on npm names', () => {
    expect(FILE.pathname.endsWith('/.github/workflows/release.yml')).toBe(true);
  });
});

describe('release workflow: the test job', () => {
  it('requires a v* tag on main, and checks the tag against both packages', () => {
    const all = runs(test).join('\n');
    expect(all).toContain('git merge-base --is-ancestor "$GITHUB_SHA" origin/main');
    expect(all).toContain('node scripts/check-release.mjs "$TAG"');
    const checkout = test.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkout.with['fetch-depth']).toBe(0);
  });

  it('checks the tag before the long steps, and runs install, test, lint and build', () => {
    const at = (pattern) => indexOfRun(test, pattern);
    expect(at(/check-release\.mjs/)).toBeGreaterThan(-1);
    expect(at(/check-release\.mjs/)).toBeLessThan(at(/^npm ci$/));
    expect(at(/^npm ci$/)).toBeLessThan(at(/^npm test$/));
    expect(at(/^npm test$/)).toBeLessThan(at(/^npm run lint$/));
    expect(at(/^npm run lint$/)).toBeLessThan(at(/^npm run build$/));
  });

  it('stages nothing', () => {
    expect(runs(test).join('\n')).not.toMatch(/stage publish|npm publish|NODE_AUTH_TOKEN/);
  });
});

describe('release workflow: the stage job', () => {
  it('installs without running the scripts of any dependency', () => {
    const installs = runs(stage)
      .flatMap((run) => run.split('\n'))
      .filter((line) => /npm (ci|install|i)\b/.test(line));
    // The one install that is not of the repository's dependencies is npm itself, at the pinned version: it runs no
    // scripts either, so that no install in this job, the one with the id-token, runs code of a package.
    const ofDependencies = installs.filter((line) => !/--global/.test(line));
    expect(ofDependencies).toEqual(['npm ci --ignore-scripts']);
    expect(installs).toHaveLength(2);
    for (const line of installs) expect(line, line).toContain('--ignore-scripts');
  });

  it('builds explicitly, after the install and before anything is staged', () => {
    const at = (pattern) => indexOfRun(stage, pattern);
    expect(at(/^npm ci --ignore-scripts$/)).toBeGreaterThan(-1);
    expect(at(/^npm ci --ignore-scripts$/)).toBeLessThan(at(/^npm run build$/));
    expect(at(/^npm run build$/)).toBeLessThan(at(/stage publish/));
  });

  it('stages the client first, then the CLI, each from its own folder', () => {
    const publishes = stage.steps.filter((step) => /npm stage publish/.test(step.run ?? ''));
    expect(publishes.map((step) => [step['working-directory'], step.run])).toEqual([
      ['packages/client', 'npm stage publish'],
      ['packages/cli', 'npm stage publish'],
    ]);
  });

  it('does not run the tests, the linter or the tag check again: that is the job of test', () => {
    expect(runs(stage).join('\n')).not.toMatch(/npm test|npm run lint|check-release/);
  });

  it('has no token or secret', () => {
    const text = readFileSync(FILE, 'utf8');
    expect(text).not.toMatch(/secrets\./);
    expect(text).not.toMatch(/NODE_AUTH_TOKEN\s*:/);
    expect(JSON.stringify(stage)).not.toMatch(/NPM_TOKEN/);
  });

  it('installs the pinned npm that staged publishing needs, and does not cache anything', () => {
    expect(workflow.env.NPM_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    const setup = stage.steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
    expect(setup.with['package-manager-cache']).toBe(false);
    expect(setup.with['registry-url']).toBe('https://registry.npmjs.org');
    expect(runs(stage).join('\n')).toContain(
      'npm install --global --ignore-scripts "npm@${NPM_VERSION}"',
    );
  });
});

describe('release workflow: every step', () => {
  const all = [...test.steps, ...stage.steps];

  it('uses actions pinned to a commit', () => {
    const used = all.filter((step) => step.uses).map((step) => step.uses);
    expect(used.length).toBeGreaterThan(0);
    for (const use of used) expect(use).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  });

  it('checks out without leaving the token in the repository', () => {
    const checkouts = all.filter((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkouts).toHaveLength(2);
    for (const checkout of checkouts) expect(checkout.with['persist-credentials']).toBe(false);
  });

  it('names its steps', () => {
    expect(names(test)).toHaveLength(test.steps.length);
    expect(names(stage)).toHaveLength(stage.steps.length);
  });
});
