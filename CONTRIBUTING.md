# Contributing to Kaze

Thanks for your interest! Issues and pull requests are welcome, in English or Chinese. By participating, you are expected to uphold our [Code of Conduct](CODE_OF_CONDUCT.md).

## Before you start

- For a bug, open an issue with your OS, Kaze version, and what you did, what you expected and what happened.
- For a security problem, do not open a public issue — see [SECURITY.md](SECURITY.md).
- For a larger change or a new feature, open an issue first so we can agree on the direction before you write code.

## Development setup

You need [Node.js](https://nodejs.org) 22 or newer, npm, and Git.

```bash
git clone https://github.com/willsshan/kaze.git
cd kaze
npm install
npm run dev
```

`packages/core` is the agent runtime and local HTTP API; `apps/desktop` is the Electron shell and React UI. The interface is currently in Chinese only.

During development you can put model provider keys in a `.env` file at the project root (see `.env.example`). Never commit it.

## Tests and type checks

```bash
npm test                              # unit and integration tests
npm run typecheck                     # core
npm run typecheck -w @kaze/desktop    # desktop app
```

CI runs these on macOS and Windows on every push and pull request, then builds the installers and launches the packaged app once (`npm run smoke -w @kaze/desktop`). Please make sure tests and type checks pass before opening a pull request.

## Pull requests

- Keep each pull request focused on one change.
- Add or update tests for behavior changes.
- For user-facing changes, add a short note to [CHANGELOG.md](CHANGELOG.md) — one bullet per feature, core points only.
- By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
