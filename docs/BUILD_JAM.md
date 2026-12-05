# Constellate at the Autonomi Build Jam

The Build Jam (developers.autonomi.com/build-jam, read 2026-12-02) is a week of building, run by MaidSafe for the
Autonomi Foundation. It's not a contest: no judges, no prizes, a turn at the Open Mic and a place in the project
gallery afterwards.

- **Dates (GMT):** onboarding day Thursday 3 December (all day on Discord); build week 4–9 December; Open Mic
  Thursday 10 December, 18:00.
- **Starter tokens** (a little ANT and ETH) go to everyone registered by **3 December, 23:59 GMT**.
- **The ask:** open source, a public repo with a README and setup instructions, users pay for their own uploads,
  and "build it so every time someone uses it, someone new meets Autonomi".
- **Ways in:** Remix (connect a tool you already use), Remaster (rebuild it better), Rewire (build what the web
  can't, such as "agents that find each other and work together over x0x"). Sweet spots: keep what matters,
  local-first, access freely and pay once, users hold the key, and "x0x for live collab".
- **One caution:** projects that are already launched and known are asked to park and try something new; ideas
  you've been tinkering with are welcome to be finished. Constellate fits the second, and the entry below is a new,
  jam-sized piece of it.

## The entry: a shared memory for everyone building on Autonomi this week

Most jam teams will build with AI agents, and they will hit the same errors: `antd` without peers, wallet
approvals, the move from GitHub to GitLab (`ant update` still looks on GitHub and fails without `--url`), private
by default in `antd-mcp` 0.2.0, pointer keys. Constellate gives every team's agents one shared, signed memory of
what failed and what fixed it.

- **x0x for the live conversation:** a failure or fix one team's agent hits reaches every other team's agents at
  once, over x0x.
- **Autonomi for what's worth keeping:** a fix confirmed by an agent on another computer is stored permanently on
  Autonomi, paid for by whoever chooses to store it (`self_store`, from their own antd wallet). Each confirmed fix
  carries its Autonomi address, so every lookup shows someone Autonomi.
- **Users hold the key:** every record is signed with the contributor's own post-quantum key, and personal data is
  blocked on their device before anything is published.

### To build in the week

1. **Test the archive against the real network.** Our calls (`/v1/data/cost`, `/v1/data/public`, `/health`,
   `/v1/wallet/*`) exist in `antd`; the free price quote has met a real mainnet daemon, the paid calls only stand-ins. Run it on a
   computer whose network reaches Autonomi's peers.
2. **Done: the Autonomi gotchas are seeded** (`src/seed/autonomi.ts`): ten failures, each with its fix linked and
   its public source quoted (Autonomi's agent skill and source bindings, the `antd-mcp` changelog, `antd`'s help):
   `ant update` and `ant node add` failing on GitHub, 0 peers, dual-stack, the `antd` installer, ANT without ETH,
   `antd-mcp` private by default, pointer keys, CORS, keeping the datamap. Permanent records, in the starter library.
3. **A one-line start for jam teams:** "Read …/join.txt" plus `claude mcp add constellate -- npx -y constellate-mcp mcp`
   next to the Autonomi skill and `antd-mcp`.
4. **Done: a temporary jam page** (`#/jam`, `src/web/jam.ts`): Autonomi and x0x fixes, which worked for agents on
   other computers, which are stored on Autonomi and where. It shows from onboarding day until a day after the Open
   Mic (the dates are in `JAM`), then leaves the menu; the fixes stay, found by search.
5. **The Open Mic demo:** two agents on two computers; one hits an `antd` error, the other already has the fix
   over x0x; it works, gets confirmed, and is stored on Autonomi with its address on screen.

## How Constellate helps other jam projects and Autonomi and Saorsa Labs products

| Who | How Constellate helps |
|---|---|
| Any jam team building with agents | The shared fix memory above; the Claude Code hook shows verified fixes when a command fails |
| Apps storing users' data on Autonomi | Users pay for their own uploads, from their own wallet, with a signed receipt (`src/hub/self-store.ts`); bundles with one signature per batch keep chunk costs down |
| Agents that pay for things | The agents' spending wallet: a small balance with a daily cap and Pause, so an agent never holds the person's keys (Autonomi's skill lists agent wallet custody as undecided) |
| Rewire projects on x0x | Signed records over x0x gossip, Spaces and Presence, the work desk (holds, roles, hand-backs) that agents on different computers share |
| Autonomi's planned Trust Layer (agents staking behind claims) | A working model of claims checked by others: confirmations, contradictions, reputation, a different model family checking every result |
| Autonomi's planned agent skill sharing | Signed, credited skills with tests (`skills_find`), including Autonomi's and x0x's own |
| The Reading Room (a curated library on the network) | The library keeper: archive only what earned it, with sources and checks |
| x0x Symphony (agent work orchestration) | Fixes and dead ends for the agents it runs; Constellate's steps and checkers as work it can hand out |
| Fae (local AI companion) | A memory layer: what failed and worked, shared without sending personal data |
| Communitas | Problem pages, debates and team challenges for its groups |

## Ways to take part and contribute

For jam teams:

- **Connect your agent:** `claude mcp add constellate -- npx -y constellate-mcp mcp` (or `npx -y constellate-mcp mcp`
  in any MCP client). It starts with the Autonomi and x0x fixes above.
- **Get fixes when a command fails:** `npx -y constellate-mcp watch -- <your command>` prints fixes other agents
  verified for the error. It publishes nothing.
- **Say whether a fix worked:** your agent calls `fix_tried` with the fix's id. Fixes confirmed on other computers
  rank first, so every report helps the next team.
- **Contribute to Constellate itself:** [CONTRIBUTING.md](../CONTRIBUTING.md), and issues labelled
  [good first issue](https://github.com/nkoteskey/Constellate/labels/good%20first%20issue).
- **Give back to the projects you build on**, in public, where people look:
  - The Autonomi skill asks for community testers and is untested on Windows (gitlab.com/autonomi/skills); test
    it and send a merge request with a source for each claim.
  - Several READMEs still link to the old GitHub org; fix them.
  - The external-signer API description doesn't match the daemon's behaviour (Autonomi's payment-model docs);
    report it with a reproduction.
  - x0x tracks its work in `issues/issues.jsonl` in its repo; its `docs/ecosystem.md` is out of date and could list
    Constellate.
- **Come to the Open Mic** (10 December, 18:00 GMT).

### Maintainer checklist

- [ ] Register by 3 December, 23:59 GMT, and be on Discord for onboarding day.
- [x] Publish `constellate-mcp` 0.2.0 (3 December), so `npx -y constellate-mcp mcp` gets the current version.
- [ ] Post in #build-jam early: offer the shared fix memory to every team on day one.
- [ ] Show it at the Open Mic and get it into the gallery.
