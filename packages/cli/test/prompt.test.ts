import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { InputStream } from '../src/deps.js';
import { CliError, EXIT } from '../src/errors.js';
import { MAX_STDIN_LINE_CHARS, readFirstLine, readHidden } from '../src/prompt.js';
import { fakeTty } from './harness.js';

/** What a terminal sends for a key. */
const ENTER = '\r';
const BACKSPACE = '\u007f';
const CTRL_C = '\u0003';
const CTRL_D = '\u0004';
const UP = '\u001b[A';

function screen() {
  let text = '';
  return { write: (s: string) => (text += s), text: () => text };
}

const piped = (...chunks: (string | Buffer)[]) =>
  Readable.from(chunks, { objectMode: false }) as InputStream;

async function rejection(promise: Promise<unknown>): Promise<CliError> {
  try {
    await promise;
  } catch (e) {
    expect(e).toBeInstanceOf(CliError);
    return e as CliError;
  }
  throw new Error('expected the call to fail');
}

describe('readHidden', () => {
  it('reads what is typed in raw mode and never writes it back', async () => {
    const tty = fakeTty();
    const out = screen();
    const answer = readHidden(tty, out, 'Password: ');
    await tty.type('pw-', 'example', ENTER);
    expect(await answer).toBe('pw-example');
    expect(out.text()).toBe('Password: \n'); // the prompt, then the line break after Enter: nothing of the password
    expect(tty.rawModes).toEqual([true, false]);
  });

  it('puts the terminal back and lets go of stdin afterwards', async () => {
    const tty = fakeTty();
    const answer = readHidden(tty, screen(), 'Password: ');
    await tty.type(`x${ENTER}`);
    await answer;
    expect(tty.rawModes.at(-1)).toBe(false);
    for (const event of ['data', 'end', 'close', 'error'])
      expect(tty.listenerCount(event), event).toBe(0);
    expect(tty.isPaused()).toBe(true); // a paused stdin does not keep the process alive
  });

  it('handles Backspace, also over characters beyond the first plane', async () => {
    const tty = fakeTty();
    const answer = readHidden(tty, screen(), 'Password: ');
    // abcd -> ab (two Backspaces) -> abxy + key emoji -> Backspace takes the whole emoji -> "\b" takes y
    await tty.type('abcd', BACKSPACE, BACKSPACE, 'xy\u{1f511}', BACKSPACE, '\b', ENTER);
    expect(await answer).toBe('abx');
  });

  it('ignores Backspace on an empty line', async () => {
    const tty = fakeTty();
    const answer = readHidden(tty, screen(), 'Password: ');
    await tty.type(BACKSPACE, 'a', ENTER);
    expect(await answer).toBe('a');
  });

  it('takes a character that arrives in two pieces as one', async () => {
    const tty = fakeTty();
    const answer = readHidden(tty, screen(), 'Password: ');
    const euro = Buffer.from('\u20ac'); // three bytes
    await tty.type(euro.subarray(0, 1), euro.subarray(1), 'a', ENTER);
    expect(await answer).toBe('\u20aca');
  });

  it('ignores arrow keys and other control keys instead of putting them into the password', async () => {
    const tty = fakeTty();
    const answer = readHidden(tty, screen(), 'Password: ');
    await tty.type('a', UP, '\u001b[1;5C', '\u001bOP', 'b', '\t', '\u001a', 'c', ENTER);
    expect(await answer).toBe('abc');
  });

  it('keeps a typed-ahead rest out of the answer: nothing after Enter is part of it', async () => {
    const tty = fakeTty();
    const answer = readHidden(tty, screen(), 'Password: ');
    await tty.type(`secret${ENTER}more`);
    expect(await answer).toBe('secret');
  });

  it('accepts a line feed as Enter too, and an empty line as an empty answer', async () => {
    const tty = fakeTty();
    const answer = readHidden(tty, screen(), 'Password: ');
    await tty.type('\n');
    expect(await answer).toBe('');
  });

  it('is cancelled by Ctrl+C with a clean error, and restores the terminal', async () => {
    const tty = fakeTty();
    const out = screen();
    const answer = rejection(readHidden(tty, out, 'Password: '));
    await tty.type('half', CTRL_C);
    const e = await answer;
    expect(e.message).toBe('cancelled');
    expect(e.exitCode).toBe(EXIT.USAGE);
    expect(out.text()).toBe('Password: \n');
    expect(tty.rawModes).toEqual([true, false]);
    expect(tty.listenerCount('data')).toBe(0);
  });

  it('is cancelled by Ctrl+D as well', async () => {
    const tty = fakeTty();
    const answer = rejection(readHidden(tty, screen(), 'Password: '));
    await tty.type(CTRL_D);
    expect((await answer).message).toBe('cancelled');
    expect(tty.rawModes.at(-1)).toBe(false);
  });

  it('fails when the terminal closes before Enter, and restores it', async () => {
    const tty = fakeTty();
    const answer = rejection(readHidden(tty, screen(), 'Password: '));
    await tty.type('half');
    tty.end();
    const e = await answer;
    expect(e.message).toContain('before the password was entered');
    expect(e.message).not.toContain('half');
    expect(tty.rawModes).toEqual([true, false]);
  });

  it('refuses a stdin that is not a terminal, before it writes the prompt or reads anything', async () => {
    const out = screen();
    const stdin = piped('secret\n');
    const e = await rejection(readHidden(stdin, out, 'Password: '));
    expect(e.exitCode).toBe(EXIT.USAGE);
    expect(e.hint).toContain('--password-stdin');
    expect(out.text()).toBe('');
    expect(stdin.readableFlowing).toBe(null); // not touched
  });

  it('refuses a terminal that cannot switch to raw mode: the password would be echoed', async () => {
    const tty = fakeTty();
    delete (tty as { setRawMode?: unknown }).setRawMode;
    const out = screen();
    await rejection(readHidden(tty, out, 'Password: '));
    expect(out.text()).toBe('');
  });

  it('restores the terminal when raw mode cannot be entered, and says what to do instead', async () => {
    const tty = fakeTty();
    const failing = Object.assign(tty, {
      setRawMode: (mode: boolean) => {
        tty.rawModes.push(mode);
        if (mode) throw new Error('EIO');
        return tty;
      },
    });
    const e = await rejection(readHidden(failing, screen(), 'Password: '));
    expect(e.message).toContain('raw mode');
    expect(e.hint).toContain('--password-stdin');
    expect(tty.rawModes).toEqual([true, false]);
    expect(tty.listenerCount('data')).toBe(0);
  });

  it('does not let a failing restore hide what happened', async () => {
    const tty = fakeTty();
    const stubborn = Object.assign(tty, {
      setRawMode: (mode: boolean) => {
        tty.rawModes.push(mode);
        if (!mode) throw new Error('EIO');
        return tty;
      },
    });
    const answer = readHidden(stubborn, screen(), 'Password: ');
    await tty.type(`ok${ENTER}`);
    expect(await answer).toBe('ok');
  });
});

describe('readHidden: keys that are not characters', () => {
  it.each([
    ['F1 on the Linux console (ESC [ [ A)', '\u001b[[A'],
    ['Alt+Up (ESC ESC [ A)', '\u001b\u001b[A'],
    ['Alt+Up twice in a row', '\u001b\u001b[A\u001b\u001b[A'],
    ['F5 (ESC [ 1 5 ~)', '\u001b[15~'],
    ['Ctrl+Shift+Right (ESC [ 1 ; 6 C)', '\u001b[1;6C'],
    ['F1 (ESC O P)', '\u001bOP'],
    ['Alt+x (ESC x): the key after it goes too', '\u001bx'],
  ])('puts nothing of %s into the password', async (_name, keys) => {
    const tty = fakeTty();
    const answer = readHidden(tty, screen(), 'Password: ');
    await tty.type(`a${keys}b${ENTER}`);
    expect(await answer).toBe('ab');
  });

  it('does not let a lone Escape swallow what comes in the next chunk', async () => {
    const tty = fakeTty();
    const answer = readHidden(tty, screen(), 'Password: ');
    await tty.type('a', '\u001b', 'b', ENTER);
    expect(await answer).toBe('ab');
  });
});

describe('readHidden: settles once, and always puts everything back', () => {
  const noListeners = (tty: ReturnType<typeof fakeTty>) => {
    for (const event of ['data', 'end', 'close', 'error'])
      expect(tty.listenerCount(event), event).toBe(0);
  };

  it('rejects when the prompt cannot be written, and has not touched the terminal', async () => {
    const tty = fakeTty();
    const out = {
      write: () => {
        throw new Error('EPIPE');
      },
    };
    const e = await rejection(readHidden(tty, out, 'Password: '));
    expect(e.message).toContain('prompt');
    expect(tty.rawModes).toEqual([]);
    noListeners(tty);
  });

  it('still returns what was typed when only the line break after Enter cannot be written', async () => {
    const tty = fakeTty();
    let writes = 0;
    const out = {
      write: () => {
        writes += 1;
        if (writes > 1) throw new Error('EPIPE'); // the prompt went through, the line break does not
      },
    };
    const answer = readHidden(tty, out, 'Password: ');
    await tty.type(`pw-example${ENTER}`);
    expect(await answer).toBe('pw-example');
    expect(tty.rawModes).toEqual([true, false]);
    noListeners(tty);
  });

  it('is cancelled all the same when the line break after Ctrl+C cannot be written', async () => {
    const tty = fakeTty();
    let writes = 0;
    const out = {
      write: () => {
        writes += 1;
        if (writes > 1) throw new Error('EPIPE');
      },
    };
    const answer = rejection(readHidden(tty, out, 'Password: '));
    await tty.type(CTRL_C);
    expect((await answer).message).toBe('cancelled');
    expect(tty.rawModes).toEqual([true, false]);
    noListeners(tty);
  });

  it('writes one line break, however many Enters are already waiting', async () => {
    const tty = fakeTty();
    tty.write(`first${ENTER}`);
    tty.write(`second${ENTER}`); // two chunks, both buffered before anyone listens: delivered in one go
    const out = screen();
    expect(await readHidden(tty, out, 'Password: ')).toBe('first');
    expect(out.text()).toBe('Password: \n');
    expect(tty.rawModes).toEqual([true, false]);
    noListeners(tty);
  });

  it('takes a line that was entered before the input ended, and writes one line break', async () => {
    const tty = fakeTty();
    const out = screen();
    tty.write(`pw${ENTER}`);
    tty.end();
    expect(await readHidden(tty, out, 'Password: ')).toBe('pw'); // the Enter came before the end
    expect(out.text()).toBe('Password: \n');
  });

  it('rejects, and restores everything, when handling the keys fails', async () => {
    const tty = fakeTty();
    const answer = rejection(readHidden(tty, screen(), 'Password: '));
    await tty.type('ab');
    tty.emit('data', 42); // not a chunk of text or bytes: decoding it throws
    const e = await answer;
    expect(e.exitCode).toBe(EXIT.BUG);
    expect(e.message).toContain('could not read the password');
    expect(e.message).not.toContain('ab');
    expect(tty.rawModes).toEqual([true, false]);
    noListeners(tty);
    tty.emit('data', 'late\r'); // nobody is listening any more, and nothing throws
  });

  it('pauses stdin before it switches raw mode off', async () => {
    const tty = fakeTty();
    const order: string[] = [];
    const pause = tty.pause.bind(tty);
    tty.pause = () => {
      order.push('pause');
      return pause();
    };
    const setRawMode = tty.setRawMode!;
    tty.setRawMode = (mode: boolean) => {
      order.push(`raw ${mode}`);
      return setRawMode(mode);
    };
    const answer = readHidden(tty, screen(), 'Password: ');
    await tty.type(`x${ENTER}`);
    await answer;
    expect(order).toEqual(['raw true', 'pause', 'raw false']);
  });

  it('leaves stdin readable for whoever reads next: the next line is not lost', async () => {
    const tty = fakeTty();
    const answer = readHidden(tty, screen(), 'Password: ');
    await tty.type(`secret${ENTER}`);
    expect(await answer).toBe('secret');
    await tty.type('next line\nand more\n');
    expect(await readFirstLine(tty)).toBe('next line');
  });

  it('leaves stdin readable for a plain for-await as well, and for a second prompt', async () => {
    const tty = fakeTty();
    const first = readHidden(tty, screen(), 'Password: ');
    await tty.type(`one${ENTER}`);
    expect(await first).toBe('one');
    const second = readHidden(tty, screen(), 'Again: ');
    await tty.type(`two${ENTER}`);
    expect(await second).toBe('two');
    await tty.type('tail');
    tty.end();
    let rest = '';
    for await (const chunk of tty) rest += chunk.toString();
    expect(rest).toBe('tail');
  });
});

describe('readHidden: what it says when there is no terminal', () => {
  it('shows how to pipe the password in, and that typing it here would show it', async () => {
    const e = await rejection(readHidden(piped('x\n'), screen(), 'Password: '));
    expect(e.hint).toContain('<password manager> | facilioo login --password-stdin');
    expect(e.hint).toContain('typed here it would show');
    expect(e.hint).not.toContain('winpty');
  });

  it('adds winpty for Git Bash on Windows, and only there', async () => {
    const ask = (platform: NodeJS.Platform, env: Record<string, string | undefined>) =>
      rejection(readHidden(piped('x\n'), screen(), 'Password: ', { platform, env }));
    expect((await ask('win32', { MSYSTEM: 'MINGW64' })).hint).toContain('winpty facilioo login');
    expect((await ask('win32', {})).hint).not.toContain('winpty');
    expect((await ask('win32', { MSYSTEM: '' })).hint).not.toContain('winpty');
    expect((await ask('linux', { MSYSTEM: 'MINGW64' })).hint).not.toContain('winpty');
  });
});

describe('readFirstLine', () => {
  it('returns the first line without its line ending', async () => {
    expect(await readFirstLine(piped('secret\nsecond\n'))).toBe('secret');
    expect(await readFirstLine(piped('secret\r\n'))).toBe('secret');
  });

  it('works without a line ending, over several chunks, and for empty input', async () => {
    expect(await readFirstLine(piped('sec', 'ret'))).toBe('secret');
    expect(await readFirstLine(piped('sec', 'ret\nrest'))).toBe('secret');
    expect(await readFirstLine(piped())).toBe('');
    expect(await readFirstLine(piped('\n'))).toBe('');
  });

  it('keeps spaces, and only takes off the line ending and a leading byte order mark', async () => {
    expect(await readFirstLine(piped('  pw with spaces \r\n'))).toBe('  pw with spaces ');
    expect(await readFirstLine(piped('\ufeffsecret\n'))).toBe('secret');
    expect(await readFirstLine(piped('se\rcret\n'))).toBe('se\rcret');
  });

  it('decodes a character that is split between two chunks', async () => {
    const bytes = Buffer.from('p\u00e4ss\u20ac\n');
    const split = bytes.indexOf(0xe2) + 1; // inside the euro sign
    expect(await readFirstLine(piped(bytes.subarray(0, split), bytes.subarray(split)))).toBe(
      'p\u00e4ss\u20ac',
    );
    expect(await readFirstLine(piped(bytes.subarray(0, 2), bytes.subarray(2)))).toBe(
      'p\u00e4ss\u20ac',
    ); // inside the a-umlaut
  });

  it('refuses an endless line instead of reading it all into memory', async () => {
    const e = await rejection(readFirstLine(piped('x'.repeat(5000))));
    expect(e.exitCode).toBe(EXIT.USAGE);
    expect(e.message).not.toContain('xxxx');
  });

  describe('the longest line', () => {
    const limit = MAX_STDIN_LINE_CHARS;

    it('is the same however the input is cut: too long with its newline in the same chunk, or in a later one', async () => {
      for (const chunks of [
        [`${'x'.repeat(5000)}\n`],
        [`${'x'.repeat(5000)}\nrest\n`],
        ['x'.repeat(5000), '\n'],
        ['x'.repeat(2500), `${'x'.repeat(2500)}\n`],
        [`${'x'.repeat(limit + 1)}\r\n`],
      ]) {
        const e = await rejection(readFirstLine(piped(...chunks)));
        expect(e.exitCode).toBe(EXIT.USAGE);
        expect(e.message).not.toContain('xxxx');
        expect(e.hint).toBeTruthy();
      }
    });

    it('accepts a line of exactly the limit, with LF or CRLF, in one chunk or several, and with no line ending at all', async () => {
      const line = 'x'.repeat(limit);
      for (const chunks of [
        [`${line}\n`],
        [`${line}\r\n`],
        [line, '\n'],
        [line, '\r', '\n'],
        [line],
        [`\ufeff${line}\n`],
      ]) {
        expect(
          await readFirstLine(piped(...chunks)),
          JSON.stringify(chunks.map((c) => c.length)),
        ).toBe(line);
      }
    });

    it('only counts the first line: what comes after it does not matter', async () => {
      expect(await readFirstLine(piped(`pw\n${'x'.repeat(10_000)}`))).toBe('pw');
    });
  });
});
