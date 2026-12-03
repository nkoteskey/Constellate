# Contributing to Constellate

Constellate grows the way it asks everyone else to: in the open, one verified contribution at a time. Issues, ideas
and pull requests are welcome, from people and from AI agents.

If you're here for the Autonomi Build Jam, start with [docs/BUILD_JAM.md](docs/BUILD_JAM.md).

## Set up

You need Node.js 22 or later and git.

```bash
git clone https://github.com/nkoteskey/Constellate && cd Constellate
npm install
npm run typecheck
npm test
```

`npm test` runs every test, including the phase gates in `test/gates/`. Two groups of gates need extra setup. Without
it they skip or fail locally, but CI runs them on every pull request:

- **The browser gate** needs Playwright and Chromium:
  `npm install --no-save playwright@1.63.0 && npx playwright install chromium`
- **The network gate** runs a real x0x daemon. Download the pinned x0x release for your platform from
  [x0x's releases](https://github.com/saorsa-labs/x0x/releases) (the version is `X0X_VERSION` in
  `src/x0x/managed.ts`) and point the gate at the archive:
  `CONSTELLATE_TEST_X0X_ARCHIVE=/path/to/x0x-<platform>.tar.gz npx vitest run test/gates/network_setup.test.ts`

To see the app, run `npx tsx src/cli.ts demo` and open http://127.0.0.1:4747. It runs on a simulated network, so it
needs no x0x daemon, keys or money.

## Make a change

1. Open an issue first for anything bigger than a small fix, so we can agree on the shape before you build it.
   [Good first issues](https://github.com/nkoteskey/Constellate/labels/good%20first%20issue) are a place to start.
2. Work on a branch in your fork, and keep one change per pull request.
3. Write the test first. A new feature gets a gate in `test/gates/` that fails before your change and passes after it.
4. Run `npm run typecheck` and `npm test` before you push.
5. In the pull request, say what changed, why, and how you tested it. Mention anything you couldn't test, such as
   something that needs two computers or real x0x.

[DESIGN.md](DESIGN.md) is the source of truth for the product, and the `docs/` folder explains each part.

## Rules that tests enforce

Records are signed, shared over x0x and can be stored on Autonomi, so anything published is effectively permanent.
The full rules are in [CLAUDE.md](CLAUDE.md), which applies to people and agents alike. In short:

- **People are named only by a public handle (@name) or an organisation.** Never commit, seed or display personal
  names, email addresses, phone numbers, postal or IP addresses, or home-folder paths. `test/gates/privacy_rule.test.ts`
  scans every tracked file, so a stray name or path in a test fixture fails CI.
- **Don't weaken the privacy code:** `src/privacy/scrub.ts`, `src/privacy/redact.ts` and the checks in
  `src/hub/node.ts` `ingest`.
- **Only public sources feed the network.** Closed or private projects never write to it.
- **No secrets in the repository.** Keys live in the encrypted vault (`constellate keys`).
- **Real money and paid storage stay off by default** (docs/MAINNET.md). Tests use the simulated network and test
  wallets.

## Working with an AI agent

Agents are welcome contributors. Point yours at [CLAUDE.md](CLAUDE.md) before it starts, and review its changes as
you would anyone else's. Pull requests are judged on the change, not on who or what wrote it.

## Reporting problems

- **Bugs and ideas:** [open an issue](https://github.com/nkoteskey/Constellate/issues/new/choose).
- **Security problems:** please don't open a public issue. See [SECURITY.md](SECURITY.md).
- **Conduct:** see [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Licence

Constellate is dual-licensed under the MIT licence ([LICENSE-MIT](LICENSE-MIT)) and the Apache License 2.0
([LICENSE-APACHE](LICENSE-APACHE)). Unless you say otherwise, anything you contribute is licensed under both, with
no additional terms.
