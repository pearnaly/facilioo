import { resolve } from 'node:path';
import type { Command } from 'commander';
import type { CliDeps } from '../deps.js';
import { EXIT, ExitSignal, indented, type FailureCode } from '../errors.js';
import { oneLine } from '../output.js';
import { commandContext, emit } from '../session.js';
import { loadMapping } from '../sync/layout.js';
import { runSync, type SyncAction, type SyncProblem, type SyncReport } from '../sync/run.js';
import { statePath } from '../sync/state.js';
import { group } from './groups.js';

const LABEL: Record<SyncAction, string> = {
  new: 'new',
  collision: 'new (2)',
  present: 'present',
  known: 'known',
};
/** How many leftover files and unlistable folders the text names; all of them are in the JSON. */
const LEFTOVERS_SHOWN = 10;

/** A problem as lines of the text: continuation lines are indented (see `indented`), so text from the portal cannot start a line of its own such as `hint:`. */
function problemLines(label: string, p: SyncProblem): string[] {
  return [`${label} ${indented(p.message)}`, ...(p.hint ? [`  hint: ${indented(p.hint)}`] : [])];
}

export function renderSyncReport(r: SyncReport): string {
  const count = (a: SyncAction) => r.items.filter((i) => i.action === a).length;
  const lines = r.items
    .filter((i) => i.action !== 'known')
    .map((i) => `${LABEL[i.action].padEnd(8)} ${i.path}`);
  if (lines.length > 0) lines.push('');
  lines.push(
    `${r.dryRun ? 'Would write' : 'Wrote'} ${count('new') + count('collision')} file(s)` +
      `${count('collision') ? ` (${count('collision')} under a new name)` : ''}; ` +
      `${count('present')} already present; ${count('known')} synced before.`,
  );
  for (const e of r.errors) {
    // The title is one line inside its quotes; the message and the hint go on over indented lines.
    lines.push(`error: file ${e.fileId} "${oneLine(e.title)}": ${indented(e.message)}`);
    if (e.hint) lines.push(`  hint: ${indented(e.hint)}`);
  }
  // What the run could not do and went on without: a line of its own, after the failures (it is not one).
  for (const w of r.warnings ?? []) lines.push(`warning: ${indented(w)}`);
  if (r.unreadable.length > 0) {
    const n = r.unreadable.length;
    lines.push(
      `${n} folder${n === 1 ? '' : 's'} could not be listed, so a copy in ${n === 1 ? 'it' : 'them'} cannot be recognised as already present:`,
      ...r.unreadable.slice(0, LEFTOVERS_SHOWN).map((p) => `  ${p}`),
    );
    if (n > LEFTOVERS_SHOWN) lines.push(`  … and ${n - LEFTOVERS_SHOWN} more (see --json)`);
  }
  if (r.leftovers.count > 0) {
    lines.push(
      `${r.leftovers.count} leftover temporary file${r.leftovers.count === 1 ? '' : 's'} from an interrupted write ${r.leftovers.count === 1 ? 'was' : 'were'} found and not deleted:`,
      ...r.leftovers.paths.slice(0, LEFTOVERS_SHOWN).map((p) => `  ${p}`),
    );
    if (r.leftovers.count > LEFTOVERS_SHOWN)
      lines.push(`  … and ${r.leftovers.count - LEFTOVERS_SHOWN} more (see --json)`);
  }
  if (r.stopped) lines.push(...problemLines('stopped:', r.stopped));
  if (r.stateError) {
    lines.push(
      ...problemLines('error: the sync state was not saved:', r.stateError),
      '  what this run did is found again by its content the next time',
    );
  }
  if (r.dryRun) lines.push('Dry run: nothing was written.');
  return `${lines.join('\n')}\n`;
}

export function registerSyncCommand(program: Command, deps: CliDeps): void {
  group(program, 'documents', 'documents of your properties and units')
    .command('sync')
    .description('download every document into folders, skipping files that are already there')
    .option('--out <dir>', 'target folder (default: the sync.out setting)')
    .option('--dry-run', 'show what would happen and write nothing')
    .action(async (o: { out?: string; dryRun?: boolean }, cmd: Command) => {
      const { g, dir, cfg, profile, client } = commandContext(deps, cmd);
      const mapping = cfg.sync.mapping
        ? loadMapping(resolve(deps.cwd(), cfg.sync.mapping), deps.platform)
        : undefined;
      const out = o.out ?? cfg.sync.out;
      const report = await runSync(client, {
        ...(out ? { out } : {}),
        ...(mapping ? { mapping } : {}),
        dryRun: o.dryRun === true,
        statePath: statePath(dir, profile),
        profile,
        cwd: deps.cwd(),
        platform: deps.platform,
        ...(deps.markWeb ? { markWeb: deps.markWeb } : {}),
        now: deps.now,
        ...(deps.signals ? { signals: deps.signals } : {}),
        warn: (message) => void deps.stderr.write(`${message}\n`),
      });
      emit(deps, g, report, () => renderSyncReport(report));
      // The first failure's code: what stopped the run, else the state that was not saved, else a document that failed.
      const code: FailureCode | undefined =
        report.stopped?.code ??
        report.stateError?.code ??
        (report.errors.length > 0 ? EXIT.REFUSED : undefined);
      if (code !== undefined) throw new ExitSignal(code);
    });
}
