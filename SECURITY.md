# Security policy

Kaze runs on your computer and can act with your permission: read and write files, run commands, connect to servers over SSH and to databases, drive your browser, and operate desktop apps. It stores model API keys in the system keychain. We take security reports seriously.

## Reporting a vulnerability

Please report vulnerabilities privately — do not open a public issue.

- Use GitHub's private vulnerability reporting: open the [Security tab](https://github.com/willsshan/kaze/security) and click **Report a vulnerability**.
- Include the Kaze version and operating system, steps to reproduce, what an attacker could do, and any fix ideas you have.

We will acknowledge your report and keep you updated on the fix. Please give us a reasonable amount of time to release a fix before disclosing the issue publicly.

## Supported versions

Only the latest release receives security fixes (Kaze is in early 0.0.x development).

## In scope

Examples of issues we want to hear about:

- Bypassing approval prompts or red-line confirmations for commands, SSH actions or database changes.
- API keys, SSH passwords or database credentials leaking into logs, prompts or requests to model providers.
- Bypassing the token check on the local API.
- Acting on untrusted content from web pages, notes or MCP servers without the user's approval.
