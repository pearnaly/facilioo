# @pearnaly/facilioo-cli

Unofficial command-line client and MCP server for property-management portals that run on [facilioo](https://www.facilioo.de) (`https://api.facilioo.de`). Built on [`@pearnaly/facilioo`](https://github.com/pearnaly/facilioo/tree/main/packages/client). Not affiliated with facilioo GmbH.

Read everything an owner sees, sync documents into folders, see what is new, and make the few writes an owner makes: open an inquiry, reply in a process, set meeting attendance, vote. An AI assistant can do the same through `facilioo mcp`.

**Terms of use and permission.** facilioo has not reviewed or authorised this project. Using this tool with a facilioo account is subject to facilioo's [general terms](https://app.facilioo.de/gbt.html) and to the [Scope of Use](https://developers.facilioo.de/docs/facilioo-api#scope-of-use) of its API.

**The writes have not yet been exercised against a live portal**, neither on a production portal nor on facilioo's staging system. They follow the official API schema and the portal web app's own requests; the vote is the least certain. The write commands send at once, without a question; add `--dry-run` to see the plan and send nothing.

## Install

Not published to npm yet. From a clone:

```sh
git clone https://github.com/pearnaly/facilioo.git
cd facilioo
npm install
npm run build
cd packages/cli && npm link   # puts `facilioo` on the PATH
```

Without the link, run `node packages/cli/dist/index.js` instead of `facilioo`.

The built CLI runs on Node 22.12 or newer. Building it from a clone needs Node 22.18 or newer (the `engines` of the repository's root).

## Log in

```sh
facilioo login --username you@example.com              # asks for the password, without echo
facilioo login --username you@example.com --remember   # also keeps the password, for automatic re-login
echo "$PW" | facilioo login --username you@example.com --password-stdin
facilioo status
```

The session (and, with `--remember`, the password) is kept in the OS keychain (Windows Credential Manager, macOS Keychain, Secret Service on Linux) under the service `facilioo-cli`. The password is never accepted as an argument. When the session cannot be renewed, a remembered password logs in again by itself. If the portal refuses a remembered password, it is deleted at once and not tried again, so that the tool does not keep sending a password that was refused. `facilioo logout` ends the session and keeps a remembered password; `facilioo config forget` deletes the profile with its session and password.

**Second factor.** The login request asks for no second factor: it carries `skipMultiFactorAuthentication: true`, as the login of facilioo's web app does (facilioo's [Authentication](https://developers.facilioo.de/docs/authentication) page describes the field, which the API document marks as deprecated). A portal or an account may still insist on one; facilioo's developer documentation mentions multi-factor authentication. That has never been tried with this tool, and it has no step for it: it cannot ask for, send or complete a code. When the portal does not give tokens, `facilioo login` fails and nothing is stored. A refusal (HTTP 400, 401 or 403) is reported as `login refused: wrong e-mail address or password` (exit code 1), which can be misleading when the cause is a second factor; any other HTTP error fails with that status (exit code 2 for a 5xx answer, 3 otherwise), and a success answer without tokens is reported as an unexpected shape (exit code 10). If you cannot log in with the right password, check whether your account requires a second factor.

Several accounts: `--profile <name>` on any command, or `FACILIOO_PROFILE`. A profile name is 1 to 32 lowercase letters, digits, `_` or `-`, and starts with a letter or digit.

`config.json` holds only non-secrets (profiles with their user name and portal address, the default profile, the sync settings, the inbox's last-seen times). It lives in `%APPDATA%\facilioo\` on Windows, `~/Library/Application Support/facilioo/` on macOS, and `$XDG_CONFIG_HOME/facilioo/` (or `~/.config/facilioo/`) elsewhere. `facilioo config path` prints it. The cache folder (downloads of the MCP server, smoke-check captures) is `%LOCALAPPDATA%\facilioo\`, `~/Library/Caches/facilioo/` or `$XDG_CACHE_HOME/facilioo/` (`~/.cache/facilioo/`). `FACILIOO_CONFIG_DIR` and `FACILIOO_CACHE_DIR` override the folders; both must be absolute paths.

`facilioo config set <key> <value>` changes `default-profile`, `base-url`, `sync.out` and `sync.mapping`.

### Keychain notes

- **Linux:** without a running Secret Service (GNOME Keyring, KWallet), `@napi-rs/keyring` may fall back to the kernel keyring, which does not survive a reboot. Tokens and a remembered password then vanish silently, and you log in again.
- **macOS:** long values are stored as several keychain items, so a different `node` binary may trigger several access prompts.
- If saving renewed tokens to the keychain fails, the current command still works. The next run falls back to the remembered password, or asks you to log in.
- Entries live under the service `facilioo-cli` as `<profile>/tokens` and `<profile>/password`. A value longer than 1000 characters is split over extra entries, whose names end in `__a<n>` or `__b<n>`. To remove them by hand, use `facilioo config forget` (it deletes both, with their extra entries) or the OS keychain tool.

### Environment

| Variable                                    | Effect                                                                                                                                                          |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FACILIOO_PROFILE`                          | the profile to use when `--profile` is not given                                                                                                                |
| `FACILIOO_CONFIG_DIR`, `FACILIOO_CACHE_DIR` | the config and cache folders (absolute paths)                                                                                                                   |
| `FACILIOO_DEBUG=1`                          | for a bug (exit 10), also print its stack; the MCP server logs the original error of a write to stderr. Check the output for personal data before you share it. |

The CLI and the MCP server identify themselves to the portal as facilioo asks integrations to ([Client identification](https://developers.facilioo.de/reference/client-identification)): `x-client-name: pearnaly-facilioo-cli` and `x-client-version: <version>` on every request to the portal's API, and `User-Agent: facilioo-cli/<version>`. None of these goes to file storage when a document is downloaded.

## Read

```sh
facilioo whoami
facilioo properties
facilioo units [--property <id>]
facilioo documents groups
facilioo documents list [--property <id>] [--unit <id>] [--group <id|name>] [--since YYYY-MM-DD]
facilioo documents get <fileId> [--out <path>] [--force]
facilioo notices list | show <id> [--files]
facilioo processes list | show <id> [--feed]
facilioo inquiries list | show <id> | categories
facilioo conferences list | show <id> [--topics] [--resolutions]
facilioo resolutions list [--property <id>]
facilioo consumptions meters | readings [--meter <id>] | next
facilioo appointments
facilioo api get /api/<path> [--query key=value ...]      # anything else, GET only, prints JSON
```

Every command takes `--json` (before or after the command name) and `--profile <name>`.

**Units.** `facilioo units` lists your own units (`GET /api/units`). With `--property <id>` it lists your own units in that property, not every unit of the property: on the portal that was checked, the request for all units of a property fails for an owner account (HTTP 500), so each unit is placed in its property through the entrance it is in. A unit whose entrance the portal refuses to name (403 or 404) cannot be placed, so it is left out of a `--property` list; the document commands treat it as a unit of no listed property and search it on its own. A property your account does not have is refused (exit 4). The MCP tool `list_units` with `property_id` does the same. With `--json`, the records are the units of the account, as the portal sends them.

**Dates.** A date you type (`--since 2026-12-01`) means midnight in Europe/Berlin, the time zone facilioo's [Dates and Times](https://developers.facilioo.de/docs/dates-and-times) page names for dates. A time from the portal that carries a zone (`Z` or an offset) is shown in Berlin time, and used in file names in Berlin time; a time without a zone is shown as written.

`documents get` writes the file under its own name into the current folder (or to `--out`, a file name or an existing folder) and refuses to replace a file unless you add `--force`. No folder is created. When the file's own name is used, it follows the extension rule of [Sync documents](#sync-documents). Text from the portal is shown with control and direction-changing characters made visible (`\u001b`), so it cannot drive your terminal.

The `show` commands also fetch a record's files, agenda or resolutions. A list that your account may not see, or that your portal does not offer (the portal answers 403 or 404), does not fail the command: the record is shown, with "not available for this account" in place of the list, and with `--json` that list is `null` (an empty list `[]` means there are none). Any other failure still fails the command.

## Write (sends at once; `--dry-run` shows the plan and sends nothing)

```sh
# Look first: this prints what would be sent, and sends nothing
facilioo inquiries new --property <id> --subject "Wasserfleck" --text "…" --dry-run
# Then send it: the same command without --dry-run
facilioo inquiries new --property <id> --subject "Wasserfleck" --text "…"
```

All four write commands, with `--dry-run` as an option of each:

```sh
facilioo inquiries new --property <id> [--unit <id>] --subject "Wasserfleck" --text "…" [--category <id>] [--attach foto.jpg]... [--dry-run]
facilioo processes reply <id> --text "…" [--attach beleg.pdf]... [--dry-run]
facilioo conferences attend <id> --online | --onsite | --represented | --none [--dry-run]
facilioo conferences vote <id> --resolution <id> --choice yes|no|abstain | --option <id> [--session <id>] [--dry-run]
```

**These commands send.** Without `--dry-run` the command prepares the write (which only reads from the portal), sends it once, and prints the result. It asks no question, and a write cannot be undone from here, so use `--dry-run` when you want to see it first.

Nothing may turn into a send by accident. An option that a command does not know is an error (exit code 4) before anything is requested, so a typo such as `--dryrun` can never turn a dry run into a send. The same goes for an option that is given twice (except `--attach`), `--profile` included, whether it stands before the command or after it. A value that is really the next option is refused too: `--text --dry-run` would otherwise send the text "--dry-run", and a shell can drop an empty argument (Windows PowerShell 5.1 does). For `--text`, `--subject` and `--attach`, a value is refused when it starts with `--`, when it is `-h`, or when it starts with an em dash or an en dash followed by a letter (`—dry-run`, which is what a word processor makes of `--dry-run`). A text that starts with a single dash (`- Punkt 1`, `-5 Grad`) is fine, and `--text -` reads the text from stdin, whatever it starts with. `--subject -` is refused, because only `--text` reads stdin. A text or subject with nothing in it that can be seen (white space, zero-width and other hidden characters, and characters that are drawn as blanks, such as U+2800 and the hangul fillers) counts as empty.

The MCP server is different: its tools make a write two steps, a preview and then `confirm_write`, and the server tells the assistant to ask you before it confirms ([MCP server](#mcp-server)). The server enforces the two steps, not that a person is asked; and an assistant that may run commands in a terminal can run the command line too, which sends at once.

**A vote sent through this tool may not count in the meeting.** facilioo's documentation ([Conferences](https://developers.facilioo.de/docs/conferences)) says that owners vote on its conference website and that the votes are uploaded to facilioo afterwards. It describes no API for votes. The vote command says so on stderr before it sends the vote, and the plan of a `--dry-run` says so too. Do not rely on a vote sent by this tool before you have asked the management company whether it counts. A vote in a meeting that is marked as completed, that is in review or completed (the state `InReview` or `Completed`) or that has an end time, or on a resolution that has been skipped, is refused (exit code 4, nothing sent): it may not count and cannot be withdrawn. A running meeting is not refused. A vote takes exactly one of `--choice yes`, `--choice no`, `--choice abstain` and `--option <id>`. When more than one voting session is open, the command refuses and names `--session <id>`; a dry run without `--session` shows which session the plan took and the `--session <id>` to add to send the vote to exactly that session.

With `--dry-run` the command prints the plan: the profile and the portal it would go to (`Profile: home, portal: api.facilioo.de`, so that a wrong profile is noticed), a summary, then every request with its body, and it ends with "Dry run: nothing was sent. Run the same command without --dry-run to send it." Without it, the warnings of the plan (a finished process, a meeting marked as completed, a kind of voting session that could not be checked, the note on votes) go to stderr first, one to a line, before anything is sent; the result does not repeat them. Then the command prints the same profile and portal line, the summary and one of:

- **Done**: applied.
- **Not sent**: the change was not applied; safe to try again (any side effects, such as uploaded file records, are listed as warnings). The exit code is that of the error (3 when the portal refused it, 1 when you have to log in again, and so on).
- **Unclear whether it was applied** (exit code 5): the portal did not answer in time or answered with a server error. Check what the message names before trying again, so nothing is sent twice.

With `--json` the document is `{ dryRun, profile, portal, plan }`, and `result` as well when the plan was sent. Ctrl+C (or a closed terminal window) while the request is on its way says on stderr that the write may have been sent and what to check, and ends with exit code 5. Before the send it ends the command as usual, with nothing sent. A stdout or stderr that has gone away (`| head`, a full disk) does not change what a write that has gone out ends with: the exit code is the write's (0, 3, 5, …), a failing stderr is ignored, and when the result cannot be written to stdout it is said on stderr instead. A failure of the tool itself from then on says that the write may have been sent and what to check (exit code 5), and never "this looks like a bug; run again".

`--text -` reads the text from stdin: at most 1 MiB of UTF-8, and never from a terminal. In Git Bash's mintty, stdin is not seen as a terminal, so `--text -` without a pipe waits silently: pipe the text in, or run the command under `winpty`.

`--attach` files are read when the plan is made: at most 100 MiB each and 200 MiB for all attachments of one write, and the same file may not be named twice. The plan shows each file's name, size and SHA-256, and the file that is sent is the one that was read.

### Try the writes on staging first

facilioo asks integrations to test on its staging system before they use a production portal ([Environments, in the API documentation](https://developers.facilioo.de/docs/facilioo-api)). Its REST root is `https://stage-api.facilioo.de/api/`. This tool takes the host as the base URL and adds `/api/` itself:

```sh
facilioo login --profile stage --username you@example.com --base-url https://stage-api.facilioo.de
facilioo --profile stage inquiries new --property <id> --subject "Test" --text "…" --dry-run   # shows the plan, sends nothing
facilioo --profile stage inquiries new --property <id> --subject "Test" --text "…"             # sends it to staging
```

Read the page before you use staging: its data is a copy of production data that is a couple of weeks old and is refreshed from time to time (what you create there can disappear). Outgoing notifications are restricted, but not all of them. E-mails go to an internal mailbox, except custom CC and BCC recipients of notification e-mails and multi-factor authentication codes, which go to the real recipients. SMS messages and letters are not sent, but multi-factor authentication codes still go out by SMS and voice call. **Push notifications are not suppressed and reach real devices.** Production credentials, including multi-factor authentication, usually also work there. The second command above sends: what it creates on staging is real there, and the notifications listed above go out. None of the writes has been run on staging yet either.

### JSON

With `--json`, a dry run prints `{ "dryRun": true, "plan": … }` and a write that was sent prints `{ "dryRun": false, "plan": …, "result": … }`. `dryRun` is the same field as in the report of `documents sync`.

- `plan` is `{ kind, summary, requests, attachments, preparedAt }`. `kind` is `inquiry.create`, `process.reply`, `conference.attendance` or `conference.vote`. `requests` lists `{ method, path, body?, note? }`. Each attachment is `{ filename, contentType, size, sha256, fileTypeId }`: the plan carries the size and SHA-256 of a file, never its bytes.
- `result.state` is `done`, `not-sent` or `unknown`. `result.warnings` is a list of texts. `done` has `id` where the write created something. `not-sent` and `unknown` have `result.error`, which is `{ code, message, status?, retryAfter? }`; `unknown` also has `result.check`, what to look at before trying again.
- `result.readBack` is the raw record as the portal returned it after the write. It has no stable shape.
- Exit code 5 under `--json` always comes with a JSON result that has `state: "unknown"`. Normally it is the client's own result. If the client failed in a way it should not have, the CLI prints one of its own, with an `error.code` of `UNKNOWN_OUTCOME`, because a write cannot be undone and "unknown" is the safe thing to say.

## Sync documents

```sh
facilioo documents sync --out "$HOME/Documents/Hausverwaltung" [--dry-run]
facilioo config set sync.out "$HOME/Documents/Hausverwaltung"     # then just: facilioo documents sync
```

Bash, zsh and PowerShell expand `$HOME`. In `cmd.exe` write `%USERPROFILE%\Documents\Hausverwaltung` instead: it expands neither `$HOME` nor `~`. `config set` stores `sync.out` and `sync.mapping` as an absolute path, resolved against the current folder, so a `~` that the shell left alone would become a folder named `~` below the current one. When in doubt, give a full path.

Default layout: `<out>/<property>/<group path>/<YYYY-MM-DD> <title>.<ext>` (the extension is the original name's own when that is a real one, else the file's type's, see "Extensions" below); documents with no property go to `<out>/account/`: those assigned to a party rather than to a property or a unit (your account's party, or a group such as the attendees of an owners' meeting), and those of a unit whose property is not listed. Before writing, sync looks for the same content anywhere under the target folder (first by size, then by SHA-256), so a folder you filled by hand is taken over without duplicates. A document with no property is looked for under the whole output folder and in every property folder of the mapping, so one that you filed into a property folder by hand (or moved there later) is recognised and not written again under `account/`; if one of those folders is missing or cannot be read (also one inside the output folder), that document fails (exit 3) instead of being written on a guess. Two things follow from that: a very broad `sync.out` (a whole drive, say) is walked completely for such documents, and a file in it with the same size as such a document can be an online-only file of a cloud folder, which its client then downloads once so that it can be compared. A name already used by different content gets ` (2)`. Later runs skip what they synced before (`sync-state.<profile>.json`, next to `config.json`). `--dry-run` prints what would be new, present or renamed and writes nothing. Sync never writes to the portal.

A mapping file sends each property to its own folder (`facilioo config set sync.mapping <file>`):

```json
{
  "properties": { "101": "D:/Wohnungen/Musterstraße 1" },
  "groups": { "Wirtschaftspläne": "Finanzen/Wirtschaftsplan", "Protokolle": "Versammlungen" },
  "defaultSubfolder": "Sonstiges",
  "filename": "{date} {title}{ext}"
}
```

Property folders are relative to the mapping file. Group keys are group names or ids; the deepest mapped group of a document wins, then `defaultSubfolder`, then the group path. A subfolder may not contain `..`. Filename placeholders: `{date}`, `{title}`, `{fileId}`, `{group}`, `{ext}`. Properties missing from the mapping use the default layout under `--out`. A document with no property (assigned to a party, or on a unit whose property is not listed) is never placed by a mapping: it always goes to `<out>/account/`, so a mapping that covers every property still needs `--out` or `sync.out` once such documents exist. If there are documents that the mapping does not place and no output folder is set, sync stops before it writes anything.

What sync does about the folders and files it meets:

- **One run per profile at a time.** A lock file next to the state file (`sync-state.<profile>.json.lock`) makes a second run exit with code 4. A lock left by a run that no longer exists is taken over. If a lock stays although no sync runs, delete the file the message names.
- **Mapped folders are never created.** A property folder from the mapping must exist: an unmounted drive or a typo must not be filled. The documents of a missing folder are reported as errors (exit code 3), nothing is written for them, and the next run, once the folder is back, does the rest. Only folders of the default layout are made.
- **Unreadable subfolders are warnings.** A subfolder that cannot be listed is named in the report, and a copy of a document inside it cannot be recognised as already present. System folders (`System Volume Information`, `$RECYCLE.BIN`, `lost+found` and the like) are skipped.
- **Links are not followed.** Symbolic links and junctions inside a folder are not listed, and nothing is written through a link that leads out of the folder.
- **Cloud folders (OneDrive files on demand and the like).** Listing the sync folders downloads nothing: online-only files stay online-only. When a document is downloaded, sync compares it with the local files of exactly the same size, and only those are read, to hash them. An online-only file of that size is downloaded once by its cloud client to be compared; the hash is then cached (by path, size and modification time), so it is not read again.
- **Extensions.** The name a file has on the portal can lack an extension, or end in something that only looks like one (`Musterprotokoll 01.09`), so the extension is chosen in this order: (1) when the name's own extension is a real one, one of the extensions that sync keeps without a `_` (`pdf`, `jpg`, `jpeg`, `docx` and so on, in any case), it stays, in lower case, and the file types are not asked for (a type never overrules it: `Foto.jpeg` typed `jpg` stays `Foto.jpeg`); (2) otherwise (no extension, `.09`, `.hta`) it is the extension of the file's type (`FileRead.typeId`, looked up once per run in the portal's list of file types), added after the name (`Muster.hta` typed `pdf` is `Muster.hta.pdf`); (3) otherwise it is the name's own extension, as before. The list of extensions that are kept without a `_` still applies to the result. The same goes for `documents get` and `download_document` when the file's own name is used. If the portal will not list its file types (not allowed, not found or gone, HTTP 500 or 501, or an answer that is not a list), the names are made by rule 3, and the sync report says so in a `warning:` line (`warnings` in `--json` and for the MCP server); `documents get` says so on stderr, and `download_document` in a `warning` field of its answer (and on stderr). Any other failure of that request stops the command as for any other request: a login that is gone (exit 1), a portal that cannot be reached or asks to wait (exit 2), and a gateway error (HTTP 502, 503, 504 or any other above 501; exit 2, "try again later"). Nothing is written under a name without its extension that way, and the next run asks again. A failure that is only about that request (HTTP 400, 405, 408, 409, 422, or a bug) fails the document it came with, and the next document asks again; after three such failures in a row the last one is kept for the rest of the run, so a portal that refuses the request is not asked once per document.
- **File names.** Characters that Windows forbids, invisible and direction-changing characters and a leading dot are replaced, and names are cut to a safe length, keeping the extension.
- **Mark of the Web (Windows only).** On Windows, a file that `documents sync`, `documents get`, `sync_documents` or `download_document` writes gets the NTFS stream `Zone.Identifier` with `ZoneId=3` (the internet zone; no address of the portal is stored), so Windows, Office (Protected View) and SmartScreen treat it as a file from the internet. The stream is written onto the temporary file before it is renamed, so a file never has its name without it. Not marked are PDFs and raster pictures (`pdf jpg jpeg png gif bmp tif tiff heic heif webp`): Windows Explorer does not preview a marked file, and these types need the warning least. Everything else is marked: Office files, `rtf`, `csv`, archives, e-mails, text, unknown types, and names that end in `_`. A file that is already there (`present`, `known`) is not touched; `documents get --force` marks the new file that replaces the old one. A lock on the new file (a virus scanner, a cloud client: EPERM, EBUSY, EACCES) is waited out, with the same pauses as the rename (about 5 seconds for a document), so the mark is lost only when the lock stays. In a sync that wait lasts until one file has stayed locked through all of it; the rest of the run then waits only a fraction of a second for each file, so that a place that denies every stream write does not cost five seconds a file (`documents get` and `download_document` write one file and keep the long wait). A file system that cannot keep the stream (FAT, exFAT, some network drives) gets the file without it, at once. The sync report then says, as a warning for each reason, `N files could not be marked as coming from the internet (the file is locked, or access to it was denied)` or `(the file system keeps no such mark)`, with the paths of the files and their file ids (at most 10 in the text, then "and N more"). The `--json` report and the result of `sync_documents` list every such file in a field `unmarked`, present only when there is one: its `path`, its `fileId` and its `reason` (`locked` or `unsupported`); the MCP result cuts it at 200 entries and counts the others in `moreUnmarked`. A sync does not write a known file again, so for a lock the warning also says how to get the mark: `facilioo documents get <file id>` writes a fresh copy, with its mark, into the current folder (it never replaces a file, and it needs no path), and you move the copy to where the other one is. The warning gives no command with a path on purpose: in PowerShell and bash, `$` and the backtick are expanded inside double quotes and a path made from a document title can contain them, and `--force` would then replace the file that the expanded path names. And `documents get` and `download_document` say so on stderr (`download_document` also in a `warning` field of its answer). **The mark stays on this machine:** OneDrive or another cloud sync does not carry it to your other devices, and copying a file to a FAT or exFAT drive or a USB stick drops it. On macOS and Linux nothing is marked: Node cannot set the quarantine attribute of macOS, and Linux has no such mark. The extension allowlist stays as well, since the mark does not cover a PDF, a picture, another operating system or a file system that cannot keep it: a file name keeps its extension only if the extension is on this allowlist:

  `pdf doc docx xls xlsx ppt pptx odt ods odp rtf txt csv xml json md jpg jpeg png gif bmp tif tiff heic heif webp mp4 mov avi mkv mp3 wav m4a ogg zip 7z rar eml msg ics vcf dwg dxf`

  Any other extension, and a file named `desktop.ini`, gets a `_` appended (`x.hta` becomes `x.hta_`), so the file the portal delivers cannot itself open as a program, script, shortcut or theme. The allowlist leaves out `svg`, `html`, the macro-enabled Office types and every executable type. It keeps the archive types (`zip`, `7z`, `rar`), and what is inside an archive is not checked: see the accepted risks under [Security model](#security-model). It applies to `sync` and to `documents get` (when the file's own name is used).

Exit codes of a sync: 0 when everything is written or present, 3 when a document failed (this includes a file over the download limit, below), 2 when the portal stopped answering, 1 when you have to log in again, 4 for a problem with a local file or folder (and for the lock). A run that stops early still prints its report.

`documents get`, `sync` and the MCP tool `download_document` read a whole file into memory and refuse one that is larger than 200 MiB (the client library's default; the CLI has no option for another limit). `get` and `download_document` report `FILE_TOO_LARGE` (exit code 3); `sync` reports it as an error of that document, like any other failure of one document, and goes on with the others. When the portal's storage announces the size, the file is not read at all. Such a file can be downloaded in the portal on the web.

## What is new

```sh
facilioo inbox                     # since the last run (first run: 30 days)
facilioo inbox --since 2026-12-01  # without moving the remembered time
```

Five sections: documents, notices, process feed entries, owners' meetings and appointment requests. The search window starts 5 minutes before the last run, so nothing slips between two looks; an entry can then show twice. `--since` (midnight in Europe/Berlin) looks back from that day instead and marks nothing as seen. After a successful run the time of that run is stored as the new "last seen" time. A module your management company has not enabled is shown as "not available on this portal". Any other failure fails the command and stores nothing. The portal fails a notice search that has a "changed since" time, so the notices section fetches all notices and keeps those that were created or changed at or after the time (a notice without a readable date is left out).

**Your own replies are left out of the process feed.** An entry is yours when its creator is your account, or when it is a reply you sent by e-mail: on the live portal, such an entry had source 3 and a first line `von <Name> (<e-mail address>):` in front of the text, and the tool takes it as yours when that address is yours (the letters A to Z may differ in case; nothing else is folded). That is decided on the raw text, which in the entries seen had no markup but `<br />`: an entry with any other `<` (a tag, a comment, a style block) is shown. The first line that is not empty must be exactly that line, and no later line may end in `):` (with an @ or without). The tool does not treat that line as proof of who wrote an entry, whatever it contains, and it shows an entry when in doubt: a reply of yours that has a line of its own that ends in `):` ("Bitte beachten (siehe oben):", a quoted "von Hans (…):") therefore shows, and so does any text that only looks like that line (another source, not the first line, another address, something else on that line). This is a convenience of the listing, not a security measure. The output says how many entries were left out, for example `(2 of your own replies left out)`, also when nothing else is new, and `--json` has the number as `own` on the feed section. Only your account is asked for (not its party), and only when the feed has an entry; a portal that refuses that, or an account without an address, shows everything that cannot be told apart. `processes show --feed` still shows the whole feed.

## MCP server

**Data protection.** What the tools return can hold personal data of neighbours, staff and contractors, and of other people whom your account can see. An AI assistant that you connect to this server passes it on to the provider of its model, which may process it outside the EU. The tools do not filter personal data out. You decide which assistant you connect and what it is asked, and you are responsible for the data protection rules that apply to you (the GDPR, for one). facilioo's own documentation says the same of its API and of its own MCP server.

```sh
claude mcp add facilioo -- facilioo mcp                  # Claude Code on macOS and Linux
claude mcp add facilioo -- cmd /c facilioo mcp           # Claude Code on native Windows
```

Other clients: run `facilioo mcp` (optionally with `--profile <name>`) as a stdio server, for example `{ "command": "facilioo", "args": ["mcp"] }` in the client's MCP configuration.

On native Windows an MCP client starts its server without a shell, and `npm link` only makes `facilioo.cmd`, so the forms above fail there. If you linked the CLI, use `cmd /c facilioo mcp` (in JSON: `"command": "cmd", "args": ["/c", "facilioo", "mcp"]`). If `cmd /c` fails or you did not link, use the form that needs neither the link nor the `PATH`:

```json
{ "command": "node", "args": ["C:/path/to/facilioo/packages/cli/dist/index.js", "mcp"] }
```

The server has no login tool and takes no password anywhere: log in once with `facilioo login` in a terminal. The server looks at the stored session on every call, so a login or logout in a terminal takes effect without a restart. Input schemas are strict: a tool refuses a key it does not know. Dates (`since`) are `YYYY-MM-DD`, midnight in Europe/Berlin.

26 tools:

| Kind        | Tools                                                                                                                                                                                                                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read        | `whoami`, `list_properties`, `list_units`, `list_document_groups`, `list_documents`, `list_notices`, `get_notice`, `list_processes`, `get_process`, `list_inquiries`, `get_inquiry`, `list_inquiry_categories`, `list_conferences`, `get_conference`, `list_resolutions`, `consumptions`, `appointments`, `api_get` |
| Local files | `download_document`, `sync_documents` (`dry_run` is true unless you say otherwise), `inbox` (stores the CLI's last-seen time, and only when `mark_seen` is true; `mark_seen` is refused together with `since`)                                                                                                      |
| Write       | `preview_create_inquiry`, `preview_process_reply`, `preview_attendance`, `preview_vote`, `confirm_write`                                                                                                                                                                                                            |

The read tools are marked read-only. The three tools that write something local (files, or the last-seen time) change nothing on the portal. `confirm_write` is the only tool that changes the portal, and it is marked destructive.

### Writes: preview, then confirm

This two-step flow is the MCP server's; the write commands of the command line send at once (see [Write](#write-sends-at-once---dry-run-shows-the-plan-and-sends-nothing)). The four `preview_*` tools send nothing. Each returns a summary of what would be sent, with each attachment's path, size and SHA-256, and a `confirmationToken`. `confirm_write` sends exactly the plan that token stands for. The server tells the assistant to show you the preview and to call `confirm_write` only after your explicit go for that write. The server enforces the two steps (no `confirm_write` without a preview, and the plan that is sent is the plan that was shown); it cannot make sure that a person is asked. And an assistant that may run commands in a terminal can also run the command line, which sends at once.

- A token works once and for 10 minutes. An unknown, used, expired or replaced token is refused.
- At most 10 previews are pending, holding at most 200 MiB of attachments. A new preview drops the oldest ones to make room; their tokens then read as unknown, and nothing is sent.
- `confirm_write` reports `done`, `not-sent` or `unknown` as an ordinary result with its `state`, never hidden as an error, so the assistant tells you what happened. After `unknown` it is told to check the read that is named before anything else, and never to confirm again without asking.

### Attachments

Attachments are given as full (absolute) paths, read when the preview is made, and must lie inside the same folders that the local writes below are confined to: the cache downloads folder, the configured `sync.out` and the mapping's property folders. A hidden file (its name starts with a dot) or a link to one is refused. To attach a file from elsewhere, copy it into the sync folder first. The CLI's `--attach` is not restricted, because you type it yourself.

### Local writes

`download_document` and `sync_documents` write only local files, and only in the cache downloads folder, the configured `sync.out` and the property folders of the sync mapping, checked on the real path (a link cannot lead out).

- They never overwrite: a taken name gets ` (2)`. `download_document` has no `overwrite`, and `sync_documents` has no `out`: where files go is your setting, not the assistant's.
- They never pass through a folder whose name starts with a dot (`.git`, `.ssh`), and a file name without an extension gets `_`, so nothing can become a git hook or an ssh config. The extension rule of [Sync documents](#sync-documents) applies to every name.
- On Windows, 8.3 short names (`GIT~1`) and path segments that end in a dot or a space, or contain `:`, are refused, because Windows would read them as another name.

### Results

- Hidden and direction-changing characters are stripped from every text in a result.
- A result is at most 100 kB; a larger one is refused with a hint on how to narrow the request. `inbox` returns at most 100 entries per section (with a count of the others) and leaves your own replies out of its feed section (`own` says how many), and `get_process` its newest 50 feed entries, your own included.
- `sync_documents` has changed files by the time it answers, so it is never refused for size: it trims its lists instead. It reports progress when the client asks for it, and stops cleanly (state saved, lock released) when the client cancels.
- An error from a tool starts with a code. A portal or client error keeps its own code (`NOT_FOUND`, `FORBIDDEN`, `AUTH_REQUIRED` and so on); the CLI's own errors use the name of their exit code (`LOGIN`, `UNREACHABLE`, `REFUSED`, `USAGE`, `WRITE_UNKNOWN`, `BUG`); anything else is `ERROR`. Arguments that the MCP library refuses before a tool runs (an unknown key, a wrong type) are not a tool error: they come back as the library's own text, `MCP error -32602: Input validation error: …`, with no such code.

### Security model

An assistant can be steered by text from the portal: a notice, a document title or a feed entry can contain instructions (prompt injection). The server is built so that this cannot go far:

- Writes to the portal through the server take a preview and a second step, `confirm_write`, and the assistant is told to ask you before it takes it. The plan that is sent is the plan that was shown. The server enforces the two steps, not that you are asked, and a terminal that an assistant may use is a way to write without them: the command line sends at once.
- Local writes and attachments are confined to the folders above, and neither reaches hidden files or folders. Downloads and synced files never overwrite an existing file (attachments are only read).
- Portal text is labelled as third-party data in the server's instructions to the assistant, which is also told never to start a write or a local file action because portal text says so.
- The server has no login tool, and no tool takes a password.

Accepted risks: on Windows, synced files carry the Mark of the Web except PDFs and raster pictures (see above); on macOS and Linux, on a file system that cannot keep the mark, on your other devices when a cloud sync moves the file there, and after a copy to a FAT or exFAT drive, they carry none, and the extension allowlist covers this instead (allowed document types such as legacy Office files can still hold macros that Office offers to enable). Archives (`zip`, `7z`, `rar`) can contain programs, and what is extracted from them carries no Mark of the Web either unless the extraction tool copies it. Hard links or a file swapped between check and use need local access to your machine.

## Exit codes

| Code | Meaning                                                                                                                                  |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | ok (or dry run)                                                                                                                          |
| 1    | log in again (`facilioo login`)                                                                                                          |
| 2    | portal unreachable or busy                                                                                                               |
| 3    | refused by the portal (forbidden, not found, validation), a file over the download limit, or some documents could not be synced          |
| 4    | bad arguments or invalid input, or a local file or folder that cannot be read or written                                                 |
| 5    | a write may or may not have been applied: check before retrying                                                                          |
| 10   | a bug, or the portal answered in an unexpected shape; also a config file or the OS keychain that cannot be read (the message says which) |

## Licence

[MIT](./LICENSE).
