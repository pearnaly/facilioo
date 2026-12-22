# facilioo client, CLI and MCP server

**Your property-management portal, without the clicking.** If your property manager runs its portal on [facilioo](https://www.facilioo.de), these unofficial tools bring it to where you already work: your folders, your terminal, your own code and your AI assistant.

- **Your documents, filed for you.** One command puts statements, minutes, contracts and notices into your own folders, sorted the way you like. It recognises what you filed by hand before, fetches only what is new, and never overwrites a file.
- **What is new, at a glance.** New documents, notices, replies, owners' meetings and appointment requests since your last look, in one list.
- **Ask instead of search.** “What came in this week, and is there a deadline?” The built-in MCP server lets Claude and other AI assistants read the portal for you.
- **Build your own.** A fully typed TypeScript client for facilioo's public API, with only two dependencies.
- **Careful by design.** An AI assistant gets a preview first and can only send in a second step, and it is told to ask you before it does. The command line sends at once, and `--dry-run` shows what would be sent. Your session, and your password if you use `--remember`, are kept in the keychain of your operating system. There is no telemetry, and more than 3,500 tests watch over it all.

```sh
facilioo login --username you@example.com --remember   # log in once and stay logged in
facilioo inbox                                         # what is new since the last look?
facilioo documents sync --out "$HOME/Documents/Home"   # file every document into folders
facilioo mcp                                           # connect your AI assistant
```

Curious? The [CLI README](packages/cli/README.md) gets you started, and the [client README](packages/client/README.md) shows the library.

## The packages

| Package                                  | What                                                                                           |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [`@pearnaly/facilioo`](packages/client)  | TypeScript client library for the facilioo API (written for Node, with standard web APIs only) |
| [`@pearnaly/facilioo-cli`](packages/cli) | `facilioo` command-line tool and MCP server                                                    |

## Please read this first

**This is not an official project.** It is not affiliated with, endorsed by or supported by facilioo GmbH, and facilioo has not reviewed or authorised it. Using it with your facilioo account is subject to facilioo's [general terms](https://app.facilioo.de/gbt.html) and to the [Scope of Use](https://developers.facilioo.de/docs/facilioo-api#scope-of-use) of its API.

**Personal data.** What the tools return can hold personal data of neighbours, staff and contractors, and an AI assistant that you connect to the MCP server passes it on to the provider of its model. You are responsible for that.

## State

- Version 0.1.0. **Not on npm yet:** to try it, build it from a clone (the [CLI README](packages/cli/README.md) shows how). The release process is in [RELEASING.md](RELEASING.md).
- The reads have been checked against one live portal, with a read-only smoke check.
- **The writes have not yet been exercised on a live portal** (opening an inquiry, replying in a process, meeting attendance, voting). They follow facilioo's API document and the requests of the portal's web app. On the command line a write is sent at once; `--dry-run` shows the plan and sends nothing. The MCP server makes a write two steps, a preview and then a second call, and tells the assistant to ask you before it makes that call.
- The tests never reach the network. They run against a fake `fetch`.

## Where to read on

- [`packages/client`](packages/client/README.md): using the library.
- [`packages/cli`](packages/cli/README.md): the commands, the document sync, the MCP server and its security model.
- [`docs/design.md`](docs/design.md): the design, and what is known about the API.
- [`CONTRIBUTING.md`](CONTRIBUTING.md): building, testing, and how this repository treats real portal data.
- [`SECURITY.md`](SECURITY.md): how to report a vulnerability.

## About the API document

The types of the client were derived from facilioo's public API document (an OpenAPI document). The document itself is not included in this repository, and neither is any of its text: [`spec/`](spec/README.md) keeps only the shape of the endpoints that the project calls (names, types, enums and limits), and the generated types are made from that.

## Licence

[MIT](LICENSE). The licence covers the code of this repository, not facilioo's service, its API document or its trademarks.
