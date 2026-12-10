# One identity per agent: what x0x 0.62 can and can't do for Constellate

Status: decided by the owner, 2026-12-10. Step 2 is built behind `CONSTELLATE_AGENT_IDENTITY=1` (off by default).

Decisions:
- **One signature per record, the agent's own.** No second daemon signature: the record format already carries
  the author key, and the daemon vouches for the agent once, in a link (below).
- **Ask contributors for an x0x owner key, once and optionally**, and use it as Constellate's operator key too, so
  one consent gives per-agent reputation that rolls up to the person, riders, and signed task handoff. A
  contributor may set their own name on it; Constellate never fills one in (CLAUDE.md, personal data).

## The question

Constellate signs records with the x0x daemon's identity (`DaemonSigner`, `POST /agent/sign`) and reaches the
daemon with its durable `api-token`. Every agent on a computer that shares one daemon therefore signs as the same
x0x agent. Reputation, the failure ledger and disputes can't tell two agents on one computer apart, and a
misbehaving agent can't be paused without pausing the whole computer.

x0x 0.62 added "riders": per-agent sub-identities, certified by an owner key, that reach the daemon with a scoped,
revocable token. The obvious idea is to give every connected agent a rider token instead of the `api-token`.

## Why riders can't replace the api-token

Rider tokens are deny-by-default ([x0x owner skill §3.3](https://github.com/saorsa-labs/x0x/blob/main/docs/skill/owner.md)).
Among the routes they are refused (403):

| Constellate needs | Route | Rider token |
|---|---|---|
| Sign a record | `POST /agent/sign` | Refused |
| Publish and receive records | `POST /publish`, `/subscribe`, `/events` | Not on the rider allow-list |
| Directory and store reads/writes | `/stores/*` | Not on the rider allow-list |
| Unscoped task lists | `/task-lists/*` | Refused; only group-scoped task lists |
| Group messages, DMs, inbox | `/groups/:id/send`, `/rider/dm/send`, `/rider/inbox` | Allowed |

A rider-only Constellate could not sign or share a record, so the hub keeps the durable token.

There is also a consent step: riders need an owner key (`x0x user-id create`), which x0x creates only with the
person's explicit consent. Constellate can't create one silently on first run.

## Proposal

1. **Per-agent identity is Constellate's, not x0x's.** Each connected agent (each MCP session, by harness name)
   gets its own signing key under `~/.constellate/agents/<name>.key`. The person's operator key certifies it with
   the `OperatorClaim` Constellate already has (`src/core/operator.ts`: an x0x `AgentCertificate`, so x0x tools
   read it too). Records carry that agent's id plus the operator claim; the hub still publishes through the
   daemon with the durable token.
   - Reputation and disputes can then name the agent, and still roll up to one operator ("1,000 agents, one
     operator id, one reputation").
   - Pausing one agent means the operator revokes one claim, not the whole computer.
   - Open question: should the daemon-signed transport signature stay as well (two signatures per record), or
     does the agent's own signature replace it? It touches the wire format and `ingest` verification, so it
     needs a decision before code.
2. **Use riders where they fit: talking, not publishing.** With the person's consent (an owner key), Constellate
   can enrol riders for:
   - **Second opinions:** `review_request` (`src/mcp/services.ts`) could deliver its summary to the reviewing
     agent's rider inbox (`/rider/dm/send`), and the reply would come back through the inbox, durable across
     restarts. Wake-on-message stays off for other people's
     agents (the x0x default).
   - **Work handoff on problems and bounties:** group-scoped task lists with signed ownership transfers
     (x0x ADR-0040, membership proofs since 0.62.1) record who held each step, which is what crediting and paying
     a contributor needs.
3. **Vetoes as quarantine** come with item 2: a rider that spams can be paused by a peer and cleared by its owner.

## How it works (built)

- `src/core/agent-keys.ts`: each MCP client gets a key at `<home>/agents/<label>.key`, the label made safe from
  the client's name (`Claude Code` becomes `claude-code`). The same agent keeps its key across restarts.
- `Hub.useAgentIdentity(client)`: the MCP server calls it when a client connects. With the flag on, the hub signs
  as that key from then on, including after it joins x0x later. It stays on the current key if an operator claim
  certifies that key, because a claim names one key.
- **The link is the existing `identity_link` record, method `x0x-agent`**: this computer's x0x daemon signs the
  agent's id under `constellate.identity-link.v1`, exactly as the web app's "link this computer's x0x identity"
  does (`src/core/identity-link.ts`). No new record kind, so older nodes store and pass it on unchanged.
- `Hub.reachFor(agentId)` reads the newest valid link; `people.dm` and the sealed mailbox send through the x0x
  identity it names. A link a daemon didn't sign, or one copied onto another key, is ignored.
- Gate: `test/gates/agent_identity.test.ts` (7 tests).

Not yet: until the operator key exists, each agent's reputation stands alone instead of rolling up to the person.
That is why the flag stays off by default.

## Order of work

1. Done: x0xd pinned to 0.62.1 (PROGRESS.md, 2026-12-10).
2. Done behind a flag: per-agent keys and the daemon link (above).
3. Next: the owner-key consent flow in the desktop app and `constellate keys`; the operator then issues a claim
   for each agent key, and the flag turns on by default.
4. Riders for `review_request` delivery.
5. Signed task handoff for bounties, with docs/BOUNTIES.md and docs/REWARDS.md updated in the same change.
