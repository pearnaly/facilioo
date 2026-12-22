# Security policy

## Reporting a vulnerability in this project

Please report a vulnerability **privately**, with GitHub's private vulnerability reporting: open the **Security** tab of this repository and choose **Report a vulnerability**. Do not open a public issue or pull request for it, and do not put tokens, passwords or real portal data in a report: describe the problem and how to reproduce it with made-up data.

This project is maintained in spare time, so there is no promise about how fast you get an answer, but a report is read, and it is kept private until a fix is available.

Only the latest release (and the `main` branch) is supported.

## What belongs here

The code of this repository: the client library `@pearnaly/facilioo`, the command-line tool and MCP server `@pearnaly/facilioo-cli`, and the scripts and workflows in this repository. Examples are the way the tool stores or sends a token or a password, how it writes files to your disk, what an AI assistant connected to the MCP server can make it do without your confirmation, or a way to run code through a crafted answer of the portal or a crafted file name. [The security model of the CLI](packages/cli/README.md#security-model) says what the tool already guards against and which risks it accepts.

## What does not belong here

This project is not affiliated with facilioo GmbH and does not run any part of its service. A problem in facilioo's own service, such as its API, its web app or its servers, or in your facilioo account, is for facilioo: please report it to them at support@facilioo.de (the address on the [Getting Help](https://developers.facilioo.de/docs/getting-help) page of its developer documentation, which asks for privacy breaches and security vulnerabilities to be reported there, and not in a public forum), and not here. Never send tokens or passwords.
