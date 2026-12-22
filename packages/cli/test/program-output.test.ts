import { describe, expect, it } from 'vitest';
import { redactCommanderError } from '../src/program.js';
import { harness } from './harness.js';

describe('redactCommanderError', () => {
  it.each([
    ['--pass=hunter2', '--pass'],
    ['--password-stdin=hunter2', '--password-stdin'],
    ['-phunter2', '-p'],
    ['--Password=hunter2', '--Password'],
    ['--=hunter2', '--'],
    ["--pass=it's=x", '--pass'],
    ['--pass=a\nb', '--pass'],
    ['--pass hunter2', '--pass'],
    ['-p', '-p'],
    ['--hunter', '--hunter'],
  ])("keeps only the name of the option in 'unknown option %j'", (flag, shown) => {
    expect(redactCommanderError(`error: unknown option '${flag}'\n`)).toBe(
      `error: unknown option '${shown}'\n`,
    );
  });

  it('keeps the suggestion that commander adds', () => {
    expect(
      redactCommanderError(
        "error: unknown option '--passwrd=hunter2'\n(Did you mean --password-stdin?)\n",
      ),
    ).toBe("error: unknown option '--passwrd'\n(Did you mean --password-stdin?)\n");
  });

  it('says nothing of the option when the message has a shape that it does not know (fail closed)', () => {
    expect(redactCommanderError("error: unknown option '--pass=hunter2' (and more)\n")).toBe(
      'error: unknown option\n',
    );
    expect(redactCommanderError("error: unknown option '--pass=hunter2'")).toBe(
      'error: unknown option\n',
    );
  });

  it('leaves every other message as it is', () => {
    for (const text of [
      "error: too many arguments for 'login'. Expected 0 arguments but got 1.\n",
      "error: unknown command 'logni'\n(Did you mean login?)\n",
      "error: option '--username <email>' argument missing\n",
      "error: missing required argument 'key'\n",
      'something else\n',
    ]) {
      expect(redactCommanderError(text)).toBe(text);
    }
  });
});

describe('the errors of the command line parser, through the real program', () => {
  it.each([
    ['status', 'hunter2'],
    ['whoami', 'hunter2'],
    ['login', 'hunter2'],
    ['login', '--username', 'owner@example.com', 'hunter2'],
    ['logout', 'hunter2'],
    ['config', 'show', 'hunter2'],
    ['config', 'path', 'hunter2'],
    ['config', 'forget', 'hunter2'],
    ['config', 'set', 'sync.out', 'D:/Docs', 'hunter2'],
  ])('does not quote the extra arguments of %j', async (...args) => {
    const h = harness();
    expect(await h.run(...args)).toBe(4);
    expect(h.err()).toContain('too many arguments');
    expect(h.err()).not.toContain('hunter2');
    expect(h.out()).not.toContain('hunter2');
  });

  it('still shows the name of an option it does not know, and the usage', async () => {
    const h = harness();
    expect(await h.run('login', '--passwrd=hunter2')).toBe(4);
    expect(h.err()).toContain("unknown option '--passwrd'");
    expect(h.err()).toContain('Usage: facilioo login');
    expect(h.err()).not.toContain('hunter2');
  });

  it('still shows an unknown command, with its suggestion', async () => {
    const h = harness();
    expect(await h.run('logni')).toBe(4);
    expect(h.err()).toContain("unknown command 'logni'");
    expect(h.err()).toContain('Did you mean login?');
  });
});
