import { describe, expect, it } from 'vitest';
import { json, page, type FakeApi } from '../../client/test/helpers.js';
import { loadConfig } from '../src/config.js';
import { ownFeedEntry, type OwnAccount } from '../src/inbox/own.js';
import { documentPortal, noticeSearch, seedLogin } from './fixtures.js';
import { harness } from './harness.js';

/**
 * The account's own replies in the inbox's process feed. Names, addresses and ids are invented. What the live portal does
 * (design 2.7): an entry the account wrote has its id as `creatorId`; a reply it sent by e-mail has the id of a technical
 * account, `sourceId` 3, and a first line `von <Name> (<address>):` in front of the text. The raw text of such an entry is
 * `von <Name> (<address>):<br />Re: <subject><br />…`, and the only markup in it is `<br />`: the rule decides on that.
 */

const ME_ID = 7;
const MAIL = 'erika.beispiel@example.test';
/** The account as the portal stores it: with capitals the line in the feed does not have. */
const ME = { id: ME_ID, partyId: 55, email: 'Erika.Beispiel@Example.Test' };
const FROM_ME = `von Erika Beispiel (${MAIL}):`;

const feedEntry = (over: Record<string, unknown>) => ({
  processId: 40,
  typeId: 1,
  sourceId: 5,
  creatorId: 12,
  created: '2026-12-11T09:00:00Z',
  lastModified: '2026-12-11T09:00:00Z',
  text: '<p>Der Techniker kommt am Montag.</p>',
  ...over,
});
/** The text of a reply by e-mail as the live portal writes it: the lines, each after a `<br />`, and no other markup. */
const mailText = (...lines: string[]) => lines.join('<br />');
const BODY = ['Re: Heizung im Haus', 'Danke, ich bin am Montag da.'];
/** A reply that the account sent by e-mail: another creator, source 3, the portal's first line, a subject and a text. */
const viaMail = (id: number, line: string, ...body: string[]) =>
  feedEntry({
    id,
    sourceId: 3,
    creatorId: 99,
    text: mailText(line, ...(body.length > 0 ? body : BODY)),
  });
/** An entry of source 3 with exactly this raw text. */
const rawMail = (id: number, text: string) => feedEntry({ id, sourceId: 3, creatorId: 99, text });

function portal(feed: object[], account: object | Response = ME): FakeApi {
  return documentPortal()
    .on('GET', '/api/accounts/myself', account)
    .on('POST', '/api/documents/search', page([]))
    .on('POST', '/api/notices/search', noticeSearch([]))
    .on('POST', '/api/process-feeds/search', page(feed))
    .on('POST', '/api/conferences/search', page([]))
    .on('POST', '/api/work-order-appointment-requests/search', page([]));
}

async function inboxOf(fake: FakeApi, ...args: string[]) {
  const h = harness({ fetch: fake.fetch });
  await seedLogin(h);
  const exit = await h.run(...args, 'inbox');
  return { h, exit, dir: h.deps.env.FACILIOO_CONFIG_DIR! };
}

type Section = { key: string; available: boolean; entries: { id: number }[]; own?: number };
async function feedOf(fake: FakeApi) {
  const { h, exit } = await inboxOf(fake, '--json');
  expect(exit, h.err()).toBe(0);
  const sections = (JSON.parse(h.out()) as { sections: Section[] }).sections;
  const feed = sections.find((s) => s.key === 'feed')!;
  return { feed, ids: feed.entries.map((e) => e.id), sections };
}

describe('inbox: what the account wrote itself is left out of the process feed', () => {
  it('leaves out an entry whose creatorId is the account, and says how many', async () => {
    const { feed, ids } = await feedOf(
      portal([
        feedEntry({ id: 1, creatorId: ME_ID, text: '<p>Ich bin am Montag da.</p>' }),
        feedEntry({ id: 2, created: '2026-12-12T09:00:00Z' }),
      ]),
    );
    expect(ids).toEqual([2]);
    expect(feed.own).toBe(1);
  });

  it('leaves out a reply that came by e-mail: source 3 and the first line with the account address', async () => {
    const { feed, ids } = await feedOf(
      portal([viaMail(1, FROM_ME), feedEntry({ id: 2, created: '2026-12-12T09:00:00Z' })]),
    );
    expect(ids).toEqual([2]);
    expect(feed.own).toBe(1);
  });

  it.each([
    ['in other capitals than the account has it', `von Erika Beispiel (${MAIL.toUpperCase()}):`],
    ['with the address in both places', `von ${MAIL} (${MAIL}):`],
    ['with a name that has parentheses of its own', `von Erika (privat) Beispiel (${MAIL}):`],
    ['with blanks around the line', `  von Erika Beispiel (${MAIL}):  `],
  ])('finds the line %s', async (_name, line) => {
    const { feed, ids } = await feedOf(portal([viaMail(1, line)]));
    expect(ids).toEqual([]);
    expect(feed.own).toBe(1);
  });

  it('finds the line when the text is plain, with a line break (no tags)', async () => {
    const plain = feedEntry({
      id: 1,
      sourceId: 3,
      creatorId: 99,
      text: `${FROM_ME}\r\nDanke, ich bin da.`,
    });
    const { feed, ids } = await feedOf(portal([plain]));
    expect(ids).toEqual([]);
    expect(feed.own).toBe(1);
  });

  it('finds the line in a text that is only that line', async () => {
    const { feed, ids } = await feedOf(portal([feedEntry({ id: 1, sourceId: 3, text: FROM_ME })]));
    expect(ids).toEqual([]);
    expect(feed.own).toBe(1);
  });

  it('counts an entry once that the portal sends twice, and the one that comes first decides', async () => {
    const mine = viaMail(1, FROM_ME);
    const { feed, ids } = await feedOf(
      portal([mine, mine, feedEntry({ id: 2, created: '2026-12-12T09:00:00Z' })]),
    );
    expect(ids).toEqual([2]);
    expect(feed.own).toBe(1);
  });

  it('counts each own entry, by either rule, and leaves the others in the order of the feed', async () => {
    const { feed, ids } = await feedOf(
      portal([
        feedEntry({ id: 1, creatorId: ME_ID, created: '2026-12-10T09:00:00Z' }),
        viaMail(2, FROM_ME),
        feedEntry({ id: 3, created: '2026-12-12T09:00:00Z' }),
        feedEntry({ id: 4, created: '2026-12-13T09:00:00Z' }),
      ]),
    );
    expect(ids).toEqual([4, 3]); // newest first, like every section
    expect(feed.own).toBe(2);
  });

  describe("what is not the account's own stays: if in doubt, it is shown", () => {
    it.each([
      ['another source (5: the management company)', { sourceId: 5 }, FROM_ME],
      ['another source (1)', { sourceId: 1 }, FROM_ME],
      ['no source', { sourceId: undefined }, FROM_ME],
      ['a source that is a text', { sourceId: '3' }, FROM_ME],
      ['another address', {}, 'von Erika Beispiel (max.muster@example.test):'],
      ['an address that only starts like it', {}, `von Erika Beispiel (${MAIL}.example):`],
      ['an address that only ends like it', {}, `von Erika Beispiel (x${MAIL}):`],
      ['a different case of "von"', {}, `Von Erika Beispiel (${MAIL}):`],
      ['something after the colon on the line', {}, `${FROM_ME} Danke, ich bin da.`],
      ['something before the line, on the same line', {}, `Antwort ${FROM_ME}`],
      ['no colon', {}, `von Erika Beispiel (${MAIL})`],
      ['a quote mark in front', {}, `> ${FROM_ME}`],
      ['no name', {}, `von (${MAIL}):`],
      ['the address in angle brackets', {}, `von Erika Beispiel &lt;${MAIL}&gt;:`],
      ['blanks inside the parentheses', {}, `von Erika Beispiel ( ${MAIL} ):`],
      ['two addresses', {}, `von Erika Beispiel (${MAIL}, max.muster@example.test):`],
    ])('shows an entry with %s', async (_name, over, line) => {
      const { feed, ids } = await feedOf(
        portal([{ ...viaMail(1, line), ...over }, feedEntry({ id: 2 })]),
      );
      expect(ids.sort()).toEqual([1, 2]);
      expect(feed.own).toBe(0);
    });

    it('shows an entry in which the line is not the first line', async () => {
      const { feed, ids } = await feedOf(
        portal([
          rawMail(1, mailText('Zur Kenntnis', FROM_ME, 'Danke')),
          rawMail(2, `Zur Kenntnis\n${FROM_ME}`),
          rawMail(3, mailText('Hinweis', '', FROM_ME)),
        ]),
      );
      expect(ids.sort()).toEqual([1, 2, 3]);
      expect(feed.own).toBe(0);
    });

    it('shows an entry that is a reply of someone else and quotes the line further down', async () => {
      const { feed, ids } = await feedOf(
        portal([
          viaMail(
            1,
            'von Hans Beispiel (hans.beispiel@example.test):',
            'Re: Heizung',
            'Einverstanden.',
            FROM_ME,
            'Danke',
          ),
        ]),
      );
      expect(ids).toEqual([1]);
      expect(feed.own).toBe(0);
    });

    it('shows an entry whose text is missing or empty', async () => {
      const { feed, ids } = await feedOf(
        portal([
          feedEntry({ id: 1, sourceId: 3, text: null }),
          feedEntry({ id: 2, sourceId: 3, text: '' }),
          feedEntry({ id: 3, sourceId: 3, text: undefined }),
        ]),
      );
      expect(ids.sort()).toEqual([1, 2, 3]);
      expect(feed.own).toBe(0);
    });

    it('shows the entries of another account, also those that carry the account id as text or in another field', async () => {
      const { feed, ids } = await feedOf(
        portal([
          feedEntry({ id: 1, creatorId: 8 }),
          feedEntry({ id: 2, creatorId: null }),
          feedEntry({ id: 3, creatorId: undefined }),
          feedEntry({ id: 4, creatorId: String(ME_ID) }),
          feedEntry({ id: 5, typeId: ME_ID, sourceId: ME_ID }),
        ]),
      );
      expect(ids.sort()).toEqual([1, 2, 3, 4, 5]);
      expect(feed.own).toBe(0);
    });
  });

  describe('who the account is is asked only when there is something to tell apart', () => {
    /** How often the account was asked for, and how often its party (which the inbox does not need, and never asks for). */
    const askedFor = (fake: FakeApi) => [
      fake.callsTo('GET', '/api/accounts/myself').length,
      fake.callsTo('GET', '/api/parties/myself').length,
    ];

    it('does not ask when the search found nothing, so a portal that refuses it makes no difference', async () => {
      const fake = portal([])
        .on('GET', '/api/accounts/myself', json(403))
        .on('GET', '/api/parties/myself', json(403));
      const { h, exit, dir } = await inboxOf(fake);
      expect(exit, h.err()).toBe(0);
      expect(askedFor(fake)).toEqual([0, 0]);
      expect(h.out()).toContain('Process feed: nothing new');
      expect(h.out()).not.toContain('own replies');
      expect(loadConfig(dir).inbox.home).toBe('2026-12-20T12:00:00.000Z');
    });

    it('asks once for the account alone when it found entries, however many, and never for its party', async () => {
      const fake = portal([
        feedEntry({ id: 1 }),
        feedEntry({ id: 2 }),
        viaMail(3, FROM_ME),
        feedEntry({ id: 4, creatorId: ME_ID }),
      ]);
      await feedOf(fake);
      expect(askedFor(fake)).toEqual([1, 0]);
    });

    it('does not ask when the feed section is not available', async () => {
      const fake = portal([]).on('POST', '/api/process-feeds/search', json(403));
      const { feed } = await feedOf(fake);
      expect(feed.available).toBe(false);
      expect(feed.own ?? 0).toBe(0);
      expect(askedFor(fake)).toEqual([0, 0]);
    });

    it.each([
      ['the account is refused (403)', json(403), undefined],
      ['the account is not found (404)', json(404), undefined],
    ])(
      'shows everything, own entries included, when %s, and the run is fine',
      async (_name, account) => {
        const fake = portal(
          [
            feedEntry({ id: 1, creatorId: ME_ID }),
            viaMail(2, FROM_ME),
            feedEntry({ id: 3, created: '2026-12-12T09:00:00Z' }),
          ],
          account,
        );
        const { h, exit, dir } = await inboxOf(fake, '--json');
        expect(exit, h.err()).toBe(0);
        const feed = (JSON.parse(h.out()) as { sections: Section[] }).sections.find(
          (s) => s.key === 'feed',
        )!;
        expect(feed.entries.map((e) => e.id).sort()).toEqual([1, 2, 3]);
        expect(feed.own).toBe(0);
        expect(loadConfig(dir).inbox.home).toBe('2026-12-20T12:00:00.000Z');
      },
    );

    it('leaves out the entries of its own id but cannot tell the e-mail replies, when the account has no address', async () => {
      for (const email of [undefined, null, '', '   ']) {
        const { feed, ids } = await feedOf(
          portal(
            [
              feedEntry({ id: 1, creatorId: ME_ID }),
              viaMail(2, FROM_ME),
              viaMail(3, 'von Erika Beispiel ():'),
              viaMail(4, 'von Erika Beispiel ( ):'),
            ],
            { ...ME, email },
          ),
        );
        expect(ids.sort(), JSON.stringify(email)).toEqual([2, 3, 4]);
        expect(feed.own, JSON.stringify(email)).toBe(1);
      }
    });

    it.each([
      ['a portal error (500)', json(500), 2],
      ['a bad request (400)', json(400), 3],
    ])(
      'fails like any other request of the inbox on %s, prints nothing and stores nothing',
      async (_name, failure, exit) => {
        const fake = portal([feedEntry({ id: 1 })], failure);
        const { h, exit: code, dir } = await inboxOf(fake);
        expect(code).toBe(exit);
        expect(h.out()).toBe('');
        expect(loadConfig(dir).inbox.home).toBeUndefined();
      },
    );

    it('fails, and prints nothing, when the answer for the account cannot be read', async () => {
      const fake = portal([feedEntry({ id: 1 })], { id: 'seven' });
      const { h, exit, dir } = await inboxOf(fake);
      expect(exit).toBe(10);
      expect(h.out()).toBe('');
      expect(loadConfig(dir).inbox.home).toBeUndefined();
    });

    it.each([
      ['refuses it (403)', json(403)],
      ['does not find it (404)', json(404)],
      ['fails (500)', json(500)],
      ['answers what cannot be read', { id: 'fifty-five' }],
    ])(
      'does not matter when the portal %s for the party: it is not asked, and the own entries are left out',
      async (_name, party) => {
        const fake = portal([
          feedEntry({ id: 1, creatorId: ME_ID }),
          viaMail(2, FROM_ME),
          feedEntry({ id: 3, created: '2026-12-12T09:00:00Z' }),
        ]).on('GET', '/api/parties/myself', party);
        const { feed, ids } = await feedOf(fake);
        expect(ids).toEqual([3]);
        expect(feed.own).toBe(2);
        expect(askedFor(fake)).toEqual([1, 0]);
      },
    );
  });

  describe('only the markup of the live portal is read: a text with any other tag is shown', () => {
    it.each([
      ['a paragraph', `<p>${FROM_ME}</p><p>Danke</p>`],
      ['a bold word in the text', mailText(FROM_ME, 'Re: Heizung', 'Das ist <b>wichtig</b>')],
      ['a div around it', `<div>${mailText(FROM_ME, 'Danke')}</div>`],
      ['a <br> with an attribute', `${FROM_ME}<br class="x" />Danke`],
      ['a space after the <', `${FROM_ME}< br />Danke`],
      ['two spaces in a <br />', `${FROM_ME}<br  />Danke`],
      ['a space before the > of a <br>', `${FROM_ME}<br >Danke`],
      ['a closing </br>', `${FROM_ME}</br>Danke`],
      ['a <brx> tag', `${FROM_ME}<brx>Danke`],
      ['a comment', `${mailText(FROM_ME, 'Danke')}<!-- x -->`],
      ['a style block', `${FROM_ME}<br />Danke<style>p {}</style>`],
      ['a script block', `${FROM_ME}<br /><script>x()</script>`],
      ['a < at the very end', `${mailText(FROM_ME, 'Danke')}<`],
      ['a < in front of the line', `<${FROM_ME}`],
    ])('shows an entry with %s', async (_name, text) => {
      const { feed, ids } = await feedOf(portal([rawMail(1, text)]));
      expect(ids).toEqual([1]);
      expect(feed.own).toBe(0);
    });

    it.each([
      ['<br>', '<br>'],
      ['<BR>', '<BR>'],
      ['<br/>', '<br/>'],
      ['<Br/>', '<Br/>'],
      ['<br />', '<br />'],
      ['<bR />', '<bR />'],
    ])('reads a %s as a line break, in any case', async (_name, br) => {
      const text = [FROM_ME, 'Re: Heizung', 'Danke'].join(br);
      const { feed, ids } = await feedOf(portal([rawMail(1, text)]));
      expect(ids).toEqual([]);
      expect(feed.own).toBe(1);
    });

    it('does not take an escaped tag for markup: &lt;b&gt; is text', async () => {
      const text = mailText(
        FROM_ME,
        'Re: Heizung',
        'Das &lt;b&gt;ist&lt;/b&gt; ein Text &amp; mehr',
      );
      const { feed, ids } = await feedOf(portal([rawMail(1, text)]));
      expect(ids).toEqual([]);
      expect(feed.own).toBe(1);
    });
  });

  describe('a first line that is not in the exact form, or other lines of that kind, make the entry shown', () => {
    // The tool does not treat the line as proof of who wrote an entry, whatever the line contains: an entry is left out only
    // when its text has exactly one such line, the first, with the account's address, and no other markup and no later line
    // that ends in "):". Every other text is shown. The texts below are made up to have such a first line and then something
    // that the exact form does not have: a break and a later line that ends in "):", or other markup.
    const OTHER_ADDRESS = 'hans.muster@example.test';
    const ACCOUNT = `Verwaltung (${MAIL}):`;
    const writtenFor = (before: string, inParentheses: string) =>
      mailText(
        `von ${before} (${inParentheses}):`,
        'Re: Betreff',
        'Bitte um Rückmeldung bis Freitag.',
      );
    const ENDINGS = [
      ['an address', OTHER_ADDRESS],
      ['nothing', ''],
      ['a word without an @', 'someone'],
    ] as const;

    const BREAKS = [
      ['a <br>', '<br>'],
      ['a <br/>', '<br/>'],
      ['a <br />', '<br />'],
      ['a <BR>', '<BR>'],
      ['a decimal entity for a line feed', '&#10;'],
      ['a hexadecimal entity for a line separator', '&#x2028;'],
      ['a raw line feed', '\n'],
      ['a raw carriage return', '\r'],
      ['a raw carriage return and line feed', '\r\n'],
      ['a raw line separator', '\u2028'],
      ['a raw paragraph separator', '\u2029'],
      ['a raw next-line character', '\u0085'],
      ['a raw vertical tab', '\v'],
      ['a raw form feed', '\f'],
      ['several breaks of several kinds', '<br /><br>&#10;\n\r\n&#x2029;'],
    ] as const;

    for (const [breakName, lineBreak] of BREAKS)
      for (const [endingName, ending] of ENDINGS)
        it(`shows the entry when the first line is followed by ${breakName} and a later line that ends in "):" after ${endingName}`, async () => {
          const { feed, ids } = await feedOf(
            portal([rawMail(1, writtenFor(`${ACCOUNT}${lineBreak}`, ending))]),
          );
          expect(ids).toEqual([1]);
          expect(feed.own).toBe(0);
        });

    const OPENERS = [
      ['a <style>', '<style>'],
      ['a <STYLE >', '<STYLE >'],
      ['a <style type="text/css">', '<style type="text/css">'],
      ['a <script>', '<script>'],
      ['a <SCRIPT src=x>', '<SCRIPT src=x>'],
      ['a comment', '<!--'],
      ['a closing tag and a style block', '</p><style>'],
      ['an unknown tag', '<x'],
      ['an unknown tag with a space', '<x '],
      ['a break and an unknown tag', '<br /><x'],
      ['a half tag', '<'],
    ] as const;

    for (const [openerName, opener] of OPENERS)
      for (const [endingName, ending] of ENDINGS)
        it(`shows the entry when other markup follows the first line (${openerName}) and the line after it ends in "):" with ${endingName}`, async () => {
          const { feed, ids } = await feedOf(
            portal([rawMail(1, writtenFor(`${ACCOUNT}${opener}`, ending))]),
          );
          expect(ids).toEqual([1]);
          expect(feed.own).toBe(0);
        });

    it('shows the entry when an unknown tag after a break is closed by a ">" that starts the body', async () => {
      // "<x" runs on to the ">" in front of the subject, and a reader that drops what a tag swallows would lose that part.
      const text = `von ${ACCOUNT}<br /><x (${OTHER_ADDRESS}):\n>Re: Betreff<br />Bitte um Rückmeldung bis Freitag.`;
      const { feed, ids } = await feedOf(portal([rawMail(1, text)]));
      expect(ids).toEqual([1]);
      expect(feed.own).toBe(0);
    });

    it('shows the entry when the first line does not end with the account but with another address', async () => {
      const { feed, ids } = await feedOf(portal([rawMail(1, writtenFor(ACCOUNT, OTHER_ADDRESS))]));
      expect(ids).toEqual([1]);
      expect(feed.own).toBe(0);
    });

    it('shows a real reply that has a later line which ends in "):" however it came there', async () => {
      const { feed, ids } = await feedOf(
        portal([
          viaMail(
            1,
            FROM_ME,
            'Re: Heizung',
            'Einverstanden.',
            'von Hans Muster (hans.muster@example.test):',
            'Bitte zahlen.',
          ),
          viaMail(2, FROM_ME, 'Re: Heizung', 'Bitte beachten (siehe oben):', 'Danke'),
          viaMail(
            3,
            FROM_ME,
            'Re: Heizung',
            'Am 10.12.2026 schrieb Hans Muster (privat):',
            'Danke',
          ),
        ]),
      );
      expect(ids.sort()).toEqual([1, 2, 3]); // the safe direction: a reply that quotes a line like that shows
      expect(feed.own).toBe(0);
    });

    it('still leaves out a realistic reply of the account in the shape of the live portal', async () => {
      const reply = mailText(
        FROM_ME,
        'Re: Heizung im Haus [Vorgang 40]',
        'Guten Tag,',
        'ich bin am Montag ab 9 Uhr da &amp; öffne dem Techniker die Tür (Klingel: Beispiel).',
        '',
        'Viele Grüße',
        'Erika Beispiel',
        'Tel. 01 23 45 (privat) oder erika.beispiel@example.test',
        '',
        'Am 10.12.2026 um 09:15 schrieb Hans Muster &lt;hans.muster@example.test&gt;:',
        '&gt; Der Techniker kommt am Montag.',
        '&gt; Bitte um Rückmeldung bis Freitag.',
      );
      const { feed, ids } = await feedOf(
        portal([rawMail(1, reply), feedEntry({ id: 2, created: '2026-12-12T09:00:00Z' })]),
      );
      expect(ids).toEqual([2]);
      expect(feed.own).toBe(1);
    });
  });

  describe('the address is compared by its ASCII letters only', () => {
    const KAI = { ...ME, email: 'Kai.Keller@Example.Test' };
    const KAI_LINE = (address: string) => `von Kai Keller (${address}):`;

    it.each([
      ['the Kelvin sign for a K', '\u212Aai.keller@example.test'],
      ['a Cyrillic look-alike for the e', 'k\u0430i.k\u0435ller@example.test'],
      ['a Cyrillic look-alike for the i', 'ka\u0456.keller@example.test'],
      ['a zero-width space in it', 'kai\u200B.keller@example.test'],
      ['a zero-width joiner in it', 'kai.keller\u200D@example.test'],
      ['a no-break space in it', 'kai.keller@example.test\u00a0'],
      ['a fullwidth letter', 'ｋai.keller@example.test'],
    ])('shows an entry whose address has %s', async (_name, address) => {
      const { feed, ids } = await feedOf(portal([viaMail(1, KAI_LINE(address))], KAI));
      expect(ids).toEqual([1]);
      expect(feed.own).toBe(0);
    });

    it('shows an entry with an ordinary K, when the account address has the Kelvin sign', async () => {
      const { feed, ids } = await feedOf(
        portal([viaMail(1, KAI_LINE('kai.keller@example.test'))], {
          ...ME,
          email: '\u212Aai.keller@example.test',
        }),
      );
      expect(ids).toEqual([1]);
      expect(feed.own).toBe(0);
    });

    it('still finds the address in other capitals', async () => {
      const { feed, ids } = await feedOf(
        portal([viaMail(1, KAI_LINE('KAI.KELLER@EXAMPLE.TEST'))], KAI),
      );
      expect(ids).toEqual([]);
      expect(feed.own).toBe(1);
    });
  });

  describe('the first line is the first one that is not empty', () => {
    it.each([
      ['a <br> in front', `<br><br />${FROM_ME}<br />Danke`],
      ['line feeds in front', `\n\n${FROM_ME}\nDanke`],
      ['line feed entities in front', `&#10;&#10;${FROM_ME}&#10;Danke`],
      ['no-break spaces on lines in front', `<br />&nbsp;<br />&nbsp;<br />${FROM_ME}`],
      ['a next-line character in front', `\u0085${FROM_ME}\u0085Danke`],
      ['blank lines of other kinds in front', `\u2028 \u2029\t\r\n${FROM_ME}\r\nDanke`],
    ])('finds the line with %s', async (_name, text) => {
      const { feed, ids } = await feedOf(portal([rawMail(1, text)]));
      expect(ids).toEqual([]);
      expect(feed.own).toBe(1);
    });

    it('does not take a later line for the first one when a different line comes first', async () => {
      const { feed, ids } = await feedOf(portal([rawMail(1, `<br />Hinweis<br />${FROM_ME}`)]));
      expect(ids).toEqual([1]);
      expect(feed.own).toBe(0);
    });
  });

  describe('the text output', () => {
    it('says how many were left out, under the feed', async () => {
      const { h, exit } = await inboxOf(
        portal([
          feedEntry({ id: 1, creatorId: ME_ID }),
          viaMail(2, FROM_ME),
          feedEntry({ id: 3, text: '<p>Techniker kommt</p>' }),
        ]),
      );
      expect(exit, h.err()).toBe(0);
      expect(h.out()).toContain(
        [
          'Process feed (1)',
          '  2026-12-11  Techniker kommt  [process 40]  #3',
          '  (2 of your own replies left out)',
          "Owners' meetings: nothing new",
        ].join('\n'),
      );
    });

    it('says it also when nothing else is new in the feed', async () => {
      const { h, exit } = await inboxOf(portal([feedEntry({ id: 1, creatorId: ME_ID })]));
      expect(exit, h.err()).toBe(0);
      expect(h.out()).toContain(
        ['Process feed: nothing new', '  (1 of your own replies left out)'].join('\n'),
      );
    });

    it('says nothing when none was left out', async () => {
      const { h } = await inboxOf(portal([feedEntry({ id: 1 })]));
      expect(h.out()).toContain('Process feed (1)');
      expect(h.out()).not.toContain('left out');
    });

    it('stores the time of the run, so that what was left out is not asked for again', async () => {
      const { dir } = await inboxOf(portal([feedEntry({ id: 1, creatorId: ME_ID })]));
      expect(loadConfig(dir).inbox.home).toBe('2026-12-20T12:00:00.000Z');
    });
  });

  describe('--json', () => {
    it('carries own on the feed section, 0 when nothing was left out, and on no other section', async () => {
      const none = await feedOf(portal([feedEntry({ id: 1 })]));
      expect(none.feed.own).toBe(0);
      const some = await feedOf(
        portal([feedEntry({ id: 1, creatorId: ME_ID }), feedEntry({ id: 2 })]),
      );
      expect(some.feed.own).toBe(1);
      expect(some.feed.entries.map((e) => e.id)).toEqual([2]);
      for (const s of [...none.sections, ...some.sections]) {
        if (s.key !== 'feed') expect(s, s.key).not.toHaveProperty('own');
      }
    });
  });

  describe('the whole feed of a process is not changed by this', () => {
    it("processes show --feed prints the account's own entries", async () => {
      const fake = portal([])
        .on('GET', '/api/processes/40', { id: 40, subject: 'Heizung', isFinished: false })
        .on(
          'GET',
          '/api/processes/40/feed',
          page([
            feedEntry({ id: 1, creatorId: ME_ID, text: '<p>Ich bin am Montag da.</p>' }),
            viaMail(2, FROM_ME, 'Re: Heizung', 'Danke, bis dann.'),
            feedEntry({ id: 3, text: '<p>Der Techniker kommt.</p>' }),
          ]),
        )
        .on('GET', '/api/processes/40/files', page([]));
      const h = harness({ fetch: fake.fetch });
      await seedLogin(h);
      expect(await h.run('--json', 'processes', 'show', '40', '--feed'), h.err()).toBe(0);
      const shown = JSON.parse(h.out()) as { feed: { id: number }[] };
      expect(shown.feed.map((f) => f.id).sort()).toEqual([1, 2, 3]);
      expect(fake.callsTo('GET', '/api/accounts/myself')).toEqual([]);
    });
  });
});

describe('the rule for one entry', () => {
  const me = { id: ME_ID, email: 'Erika.Beispiel@Example.Test' };
  const own = (f: Parameters<typeof ownFeedEntry>[0], account: OwnAccount = me) =>
    ownFeedEntry(f, account);

  it('is own by creatorId alone, whatever the source and the text are', () => {
    expect(own({ creatorId: ME_ID, sourceId: 5, text: 'Guten Tag' })).toBe(true);
    expect(own({ creatorId: ME_ID, sourceId: 3, text: null })).toBe(true);
    expect(own({ creatorId: ME_ID, sourceId: 5, text: '<p>x</p>' })).toBe(true);
    expect(
      own({ creatorId: ME_ID, sourceId: 5, text: null }, { id: ME_ID, email: undefined }),
    ).toBe(true);
  });

  it('is own by source 3 and the first line, with the address compared without regard to case', () => {
    expect(own({ creatorId: 99, sourceId: 3, text: `${FROM_ME}\n\nDanke` })).toBe(true);
    expect(own({ creatorId: 99, sourceId: 3, text: `von E (${MAIL.toUpperCase()}):` })).toBe(true);
  });

  it('needs both source 3 and the line', () => {
    expect(own({ creatorId: 99, sourceId: 4, text: FROM_ME })).toBe(false);
    expect(own({ creatorId: 99, sourceId: 3, text: 'Danke' })).toBe(false);
    expect(own({ creatorId: 99, sourceId: 3, text: `Danke\n${FROM_ME}` })).toBe(false);
  });

  it('is not own when it cannot be told: no id on the entry, no address on the account', () => {
    expect(own({ sourceId: 5, text: 'Danke' })).toBe(false);
    expect(
      own({ creatorId: 99, sourceId: 3, text: FROM_ME }, { id: ME_ID, email: undefined }),
    ).toBe(false);
    expect(own({ creatorId: 99, sourceId: 3, text: FROM_ME }, { id: ME_ID, email: '' })).toBe(
      false,
    );
  });
});

describe('the rule for the lines of a reply by e-mail', () => {
  const me: OwnAccount = { id: ME_ID, email: MAIL };
  const mail = (text: string) => ownFeedEntry({ creatorId: 99, sourceId: 3, text }, me);

  it('is not own when any later line ends in "):", with or without an @', () => {
    for (const later of [
      'von Hans Muster (hans.muster@example.test):',
      '> (hans.muster@example.test):   ',
      '():',
      ' (someone):',
      'Bitte beachten (siehe oben):',
      'x)):',
      '\t(a@b.test):\t',
    ])
      expect(
        mail(`${FROM_ME}<br />Re: Betreff<br />Danke<br />${later}<br />Bitte zahlen`),
        later,
      ).toBe(false);
  });

  it('is own when no later line ends that way', () => {
    expect(
      mail(
        mailText(
          FROM_ME,
          'Re: Betreff',
          'Danke (siehe unten):  hier',
          'kontakt@example.test (Büro)',
          '(a@b.test) schreibt',
          'Am 10.12.2026 schrieb Hans Muster &lt;hans.muster@example.test&gt;:',
          'Ende)',
          'Ende) :',
          '',
        ),
      ),
    ).toBe(true);
    expect(mail(FROM_ME)).toBe(true);
    expect(mail(`${FROM_ME}<br /><br /><br />`)).toBe(true);
  });

  it('decides on the raw text: a tag is shown, an entity is decoded first', () => {
    expect(mail(`${FROM_ME}<br />Danke<p>x</p>`)).toBe(false);
    expect(mail(`${FROM_ME}<br />a &lt;b&gt;`)).toBe(true);
    expect(mail(`${FROM_ME}<br />a &#10;b (c):`)).toBe(false); // the entity is a line break: "b (c):" is a line
    expect(mail(`von Verwaltung (${MAIL}):&#10; (x):<br />Re: y`)).toBe(false);
    expect(mail(`von Verwaltung (${MAIL}):<style> (x):<br />Re: y`)).toBe(false);
    expect(mail(`von Verwaltung (${MAIL}):<style></style> (x):<br />Re: y`)).toBe(false);
  });

  it('compares the address by its ASCII letters only, on both sides', () => {
    const kai: OwnAccount = { id: ME_ID, email: 'Kai.Keller@example.test' };
    const asKai = (address: string, account: OwnAccount = kai) =>
      ownFeedEntry({ creatorId: 99, sourceId: 3, text: `von Kai (${address}):` }, account);
    expect(asKai('KAI.keller@EXAMPLE.test')).toBe(true);
    expect(asKai('\u212Aai.keller@example.test')).toBe(false); // the Kelvin sign
    expect(
      asKai('kai.keller@example.test', { id: ME_ID, email: '\u212Aai.keller@example.test' }),
    ).toBe(false);
    expect(asKai('ka\u0456.keller@example.test')).toBe(false); // a Cyrillic i
    expect(asKai('kai.keller@exampl\u0435.test')).toBe(false); // a Cyrillic e
    expect(asKai('kai\u200B.keller@example.test')).toBe(false); // a zero-width space
  });

  it('takes the first line that is not empty, with the line breaks that the other rules know', () => {
    for (const front of ['', '\n', '\r\n\r\n', '\u0085', '\u2028\u2029', ' \t \n \n', '<br><br />'])
      expect(mail(`${front}${FROM_ME}\nDanke`), JSON.stringify(front)).toBe(true);
    expect(mail(`Hinweis\n${FROM_ME}`)).toBe(false);
    expect(mail('\n\n   \n')).toBe(false);
  });

  it('reads the first line the way the regular expression of the from-line did: the name has at least one character', () => {
    expect(mail(`von A (${MAIL}):`)).toBe(true);
    expect(mail(`von (${MAIL}):`)).toBe(false);
    expect(mail(`von  (${MAIL}):`)).toBe(false);
    expect(mail(`von A(${MAIL}):`)).toBe(false); // no space in front of the parenthesis
    expect(mail(`von A (${MAIL}))`)).toBe(false);
    expect(mail(`von A (${MAIL}):x`)).toBe(false);
    expect(mail(`von A (x(${MAIL}):`)).toBe(false); // no space in front of the last parenthesis
    expect(mail(`von A (x (${MAIL}):`)).toBe(true); // the last parenthesis is the address's, the name is "A (x"
    expect(mail(`von A (${MAIL}) (${MAIL}):`)).toBe(true);
    expect(mail(`von A (${MAIL}):(${MAIL}):`)).toBe(false); // no space in front of the last parenthesis
    expect(mail(`von A (a) b) (${MAIL}):`)).toBe(true);
    expect(mail(`von A (${MAIL}x):`)).toBe(false);
    expect(mail(`vonA (${MAIL}):`)).toBe(false);
  });
});

describe('the rule is linear: a large text of the worst kind is no problem', () => {
  const me: OwnAccount = { id: ME_ID, email: MAIL };
  const SIZE = 200_000;
  const repeated = (unit: string) => unit.repeat(Math.ceil(SIZE / unit.length));
  const UNITS = [
    '(@',
    '<',
    ' (',
    '&',
    '&#',
    '&a',
    ')',
    '):',
    '<br',
    '<br />',
    'von ',
    '\n(',
    '(@):\n',
  ];
  const shapes: [string, (payload: string) => string][] = [
    ['the whole text', (x) => x],
    ['after "von "', (x) => `von ${x}`],
    ['in the first line, after the from-line', (x) => `${FROM_ME}${x}`],
    ['on the lines after the from-line', (x) => `${FROM_ME}<br />${x}`],
    ['in a name', (x) => `von ${x} (${MAIL}):<br />Re: y`],
    ['in the address', (x) => `von A (${x}${MAIL}):<br />Re: y`],
    ['before a closing from-line', (x) => `von ${x}${MAIL}):`],
  ];

  for (const unit of UNITS)
    for (const [shape, build] of shapes)
      it(`takes well under half a second for ${JSON.stringify(unit)} repeated to 200 KB, as ${shape}`, () => {
        const text = build(repeated(unit));
        const started = performance.now();
        const result = ownFeedEntry({ creatorId: 99, sourceId: 3, text }, me);
        const elapsed = performance.now() - started;
        expect(elapsed).toBeLessThan(500);
        expect(typeof result).toBe('boolean');
      });
});
