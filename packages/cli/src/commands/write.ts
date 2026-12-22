import { isFaciliooError, type VoteChoice } from '@pearnaly/facilioo';
import { type Command, Option } from 'commander';
import type { CliDeps } from '../deps.js';
import { CliError, EXIT } from '../errors.js';
import { readFileInputs, textArg } from '../files.js';
import { requireVisible } from '../hidden-text.js';
import { attachPath, freeText, once } from '../option-values.js';
import { runWrite } from '../render-writes.js';
import { commandContext, parseId } from '../session.js';
import { group } from './groups.js';

const onceId = (name: string) => once(name, parseId);

const DRY_RUN_HELP = 'show what would be sent, and send nothing';

const VOTE_CHOICES = ['yes', 'no', 'abstain'] as const;
type VoteWord = (typeof VOTE_CHOICES)[number];

/** `--choice`: one of yes, no, abstain, given once. Commander lists the choices in --help. */
function choiceOption(): Option {
  const option = new Option('--choice <choice>', 'your vote').choices(VOTE_CHOICES);
  const checked = option.parseArg!;
  return option.argParser(once<VoteWord>('--choice', (v) => checked(v, '') as VoteWord));
}

/** What the vote says when more than one open voting session takes it (client: chooseSession). */
const AMBIGUOUS_SESSION = /open voting sessions that take/;

interface NewInquiryOptions {
  property: number;
  unit?: number;
  subject: string;
  text: string;
  category?: number;
  attach: string[];
  dryRun?: boolean;
}

interface ReplyOptions {
  text: string;
  attach: string[];
  dryRun?: boolean;
}

interface AttendOptions {
  online?: boolean;
  onsite?: boolean;
  represented?: boolean;
  none?: boolean;
  dryRun?: boolean;
}

interface VoteOptions {
  resolution: number;
  choice?: VoteWord;
  option?: number;
  session?: number;
  dryRun?: boolean;
}

/**
 * Every command here sends its write at once, without a question, and exits with the result (runWrite). With `--dry-run`
 * it prepares the write, which only reads, prints what it would send and sends nothing. The MCP server is the one that
 * makes two steps of it (preview, then confirm_write); this is the command line. The warnings of a plan (a finished process,
 * a vote that may not count) are said on stderr before the send, by runWrite.
 */
export function registerWriteCommands(program: Command, deps: CliDeps): void {
  group(program, 'inquiries', 'inquiries (Anfragen) you sent')
    .command('new')
    .description(
      'open an inquiry with the property management: sends it at once (--dry-run shows the plan and sends nothing)',
    )
    .requiredOption('--property <id>', 'property id', onceId('--property'))
    .option('--unit <id>', 'unit id', onceId('--unit'))
    .requiredOption('--subject <text>', 'subject, at most 255 characters', freeText('--subject'))
    .requiredOption('--text <text>', 'message; - reads it from stdin', freeText('--text'))
    .option(
      '--category <id>',
      'category id (see: facilioo inquiries categories)',
      onceId('--category'),
    )
    .option('--attach <file>', 'attach a file; repeat for more', attachPath, [])
    .option('--dry-run', DRY_RUN_HELP)
    .action(async (o: NewInquiryOptions, cmd: Command) => {
      const { g, client, profile, portal } = commandContext(deps, cmd);
      const subject = requireVisible('subject', o.subject);
      const text = requireVisible('text', await textArg(o.text, deps.stdin));
      const plan = await client.inquiries.prepareCreate({
        propertyId: o.property,
        ...(o.unit !== undefined ? { unitId: o.unit } : {}),
        subject,
        text,
        ...(o.category !== undefined ? { categoryId: o.category } : {}),
        attachments: await readFileInputs(o.attach, deps.cwd(), deps.platform),
      });
      await runWrite(deps, g, client, plan, {
        dryRun: o.dryRun === true,
        target: { profile, portal },
      });
    });

  group(program, 'processes', 'processes (Vorgänge)')
    .command('reply <id>')
    .description(
      'write into the feed of a process: sends it at once (--dry-run shows the plan and sends nothing)',
    )
    .requiredOption('--text <text>', 'message; - reads it from stdin', freeText('--text'))
    .option('--attach <file>', 'attach a file; repeat for more', attachPath, [])
    .option('--dry-run', DRY_RUN_HELP)
    .action(async (idArg: string, o: ReplyOptions, cmd: Command) => {
      const processId = parseId(idArg);
      const { g, client, profile, portal } = commandContext(deps, cmd);
      const text = requireVisible('text', await textArg(o.text, deps.stdin));
      const plan = await client.processes.prepareReply({
        processId,
        text,
        attachments: await readFileInputs(o.attach, deps.cwd(), deps.platform),
      });
      await runWrite(deps, g, client, plan, {
        dryRun: o.dryRun === true,
        target: { profile, portal },
      });
    });

  const conferences = group(program, 'conferences', "owners' meetings (Eigentümerversammlungen)");
  conferences
    .command('attend <id>')
    .description(
      'set how you take part in a meeting: sends it at once (--dry-run shows the plan and sends nothing)',
    )
    .option('--online', 'online')
    .option('--onsite', 'on site')
    .option('--represented', 'represented by someone else')
    .option('--none', 'not taking part')
    .option('--dry-run', DRY_RUN_HELP)
    .action(async (idArg: string, o: AttendOptions, cmd: Command) => {
      const conferenceId = parseId(idArg);
      const chosen = (['online', 'onsite', 'represented', 'none'] as const).filter(
        (k) => o[k] === true,
      );
      if (chosen.length !== 1)
        throw new CliError(
          'choose exactly one of --online, --onsite, --represented, --none',
          EXIT.USAGE,
        );
      const { g, client, profile, portal } = commandContext(deps, cmd);
      const plan = await client.conferences.prepareAttendance({
        conferenceId,
        attendance: chosen[0]!,
      });
      await runWrite(deps, g, client, plan, {
        dryRun: o.dryRun === true,
        target: { profile, portal },
      });
    });
  conferences
    .command('vote <id>')
    .description(
      'vote on a resolution of a meeting: sends the vote at once (--dry-run shows the plan and sends nothing). ' +
        'facilioo says that owners vote on its conference website, so a vote sent through this tool may not count in the meeting',
    )
    .requiredOption('--resolution <id>', 'resolution id', onceId('--resolution'))
    .addOption(choiceOption())
    .option('--option <id>', 'vote for this option of the resolution', onceId('--option'))
    .option(
      '--session <id>',
      'voting session id, needed when more than one is open',
      onceId('--session'),
    )
    .option('--dry-run', DRY_RUN_HELP)
    .action(async (idArg: string, o: VoteOptions, cmd: Command) => {
      const conferenceId = parseId(idArg);
      if ((o.choice !== undefined) === (o.option !== undefined))
        throw new CliError(
          'choose exactly one of --choice yes|no|abstain and --option <id>',
          EXIT.USAGE,
        );
      const choice: VoteChoice =
        o.option !== undefined
          ? { decision: 'option', optionId: o.option }
          : { decision: o.choice! };
      const { g, client, profile, portal } = commandContext(deps, cmd);
      let plan;
      try {
        plan = await client.conferences.prepareVote({
          conferenceId,
          resolutionId: o.resolution,
          choice,
          ...(o.session !== undefined ? { votingSessionId: o.session } : {}),
        });
      } catch (e) {
        // More than one session fits: refused, nothing is sent, and the refusal says which flag chooses.
        if (
          o.session === undefined &&
          isFaciliooError(e, 'INVALID_INPUT') &&
          AMBIGUOUS_SESSION.test(e.message)
        )
          throw new CliError(e.message, EXIT.USAGE, {
            cause: e,
            hint: 'add --session <id> with one of those ids',
          });
        throw e;
      }
      // Without --session the plan took the one session that fits; a later run could meet another one.
      const chosen = o.session === undefined ? plan.payload.body.votingSessionId : undefined;
      await runWrite(deps, g, client, plan, {
        dryRun: o.dryRun === true,
        target: { profile, portal },
        ...(chosen !== undefined
          ? {
              hint: `the plan took voting session ${chosen}; to vote in exactly this session, add --session ${chosen} to the command you send`,
            }
          : {}),
      });
    });
}
