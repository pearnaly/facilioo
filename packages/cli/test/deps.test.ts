import { describe, expect, it } from 'vitest';
import { defaultDeps, loadKeyring } from '../src/deps.js';
import { CliError, EXIT, formatError } from '../src/errors.js';

describe('loadKeyring', () => {
  it('asks for @napi-rs/keyring and returns its Entry class', () => {
    class Entry {}
    const asked: string[] = [];
    const entry = loadKeyring((id) => {
      asked.push(id);
      return { Entry };
    });
    expect(entry).toBe(Entry);
    expect(asked).toEqual(['@napi-rs/keyring']);
  });

  it('turns a failed load into a bug-class error with a hint, and does not print the cause', () => {
    const cause = new Error(
      "Cannot find module 'C:\\Users\\someone\\x\\keyring.node' token=SECRET123",
    );
    let e: unknown;
    try {
      loadKeyring(() => {
        throw cause;
      });
    } catch (err) {
      e = err;
    }
    expect(e).toBeInstanceOf(CliError);
    const error = e as CliError;
    expect(error.exitCode).toBe(EXIT.BUG);
    expect(error.message).toBe('the OS keychain module (@napi-rs/keyring) could not be loaded');
    expect(error.hint).toBe('reinstall the package (npm install), then try again');
    expect(error.cause).toBe(cause);
    expect(formatError(error)).toBe(`error: ${error.message}\nhint: ${error.hint}\n`);
  });

  it.each([
    ['a module without Entry', {}],
    ['an Entry that is not a class', { Entry: 'nope' }],
    ['no module at all', null],
    ['undefined', undefined],
  ])('refuses %s', (_name, mod) => {
    expect(() => loadKeyring(() => mod)).toThrow(CliError);
    expect(() => loadKeyring(() => mod)).toThrow(/could not be loaded/);
  });
});

describe('defaultDeps', () => {
  it('wires the real process, and loads the keychain only when asked', () => {
    const deps = defaultDeps();
    expect(deps.stdout).toBe(process.stdout);
    expect(deps.stderr).toBe(process.stderr);
    expect(deps.env).toBe(process.env);
    expect(typeof deps.homedir).toBe('string');
    expect(typeof deps.keyring).toBe('function'); // not called: that would load the native module
    expect(deps.now()).toBeInstanceOf(Date);
    expect(deps.cwd()).toBe(process.cwd());
  });
});
