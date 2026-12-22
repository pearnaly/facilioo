import { execFile } from 'node:child_process';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { isRedirectFailure } from '../src/http.js';

const run = promisify(execFile);

/**
 * What the client relies on, checked against the real `fetch` of the Node that runs the tests and a real server on this
 * machine. The tests of the client use a fake fetch, which acts on a redirect the way these results say the real one
 * does; this is the check that the fake is not making it up. The real fetch lives in a child process: the tests'
 * own process has the tripwire in its place, and the child is started without it (it talks to 127.0.0.1 only).
 */
const CHILD = `
const [base] = process.argv.slice(1);
const out = {};
for (const redirect of ['error', 'follow']) {
  try {
    const res = await fetch(base + '/moved', { method: 'POST', body: 'secret-body', redirect });
    out[redirect] = { status: res.status };
  } catch (e) {
    out[redirect] = { name: e?.name, message: e?.message, causeMessage: e?.cause?.message };
  }
}
console.log(JSON.stringify(out));
`;

async function bodyOf(req: IncomingMessage): Promise<string> {
  let text = '';
  for await (const chunk of req) text += String(chunk);
  return text;
}

describe("Node's real fetch, against a server on this machine that answers a POST with a 307", () => {
  it('fails a redirect in the mode error with the error the client recognises, and follows it, body included, otherwise', async () => {
    const reached: { method?: string; body: string }[] = [];
    const server = createServer((req, res) => {
      void bodyOf(req).then((body) => {
        if (req.url === '/moved') {
          res.writeHead(307, { location: '/target' }).end();
        } else {
          reached.push({ ...(req.method !== undefined && { method: req.method }), body });
          res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const { stdout } = await run(process.execPath, ['--input-type=module', '-e', CHILD, base], {
        env: { ...process.env, NODE_OPTIONS: '' },
      });
      const result = JSON.parse(stdout) as Record<'error' | 'follow', Record<string, unknown>>;

      // The control: followed, the POST arrives a second time at the target with its body. This is what must not happen.
      expect(result.follow).toEqual({ status: 200 });
      expect(reached).toEqual([{ method: 'POST', body: 'secret-body' }]);

      // The mode error: no answer, and a failure of the shape isRedirectFailure() looks for.
      const failed = result.error;
      expect(failed).toMatchObject({
        name: 'TypeError',
        causeMessage: expect.stringMatching(/unexpected redirect/i),
      });
      expect(
        isRedirectFailure(
          new TypeError(String(failed.message), { cause: new Error(String(failed.causeMessage)) }),
        ),
      ).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
