# Constellate — progress log

Daily log of what was built, what passed, what failed, decisions, and what needs a human.
Design source: *x0x Agent Hub — Design Sketch* (Oct 30, 2026). Constellate is the working name for the hub.

## Ground rules followed
- Each phase starts with its gate test, written first under `test/gates/`.
- Gates that need real hardware, real networks, real money or human judgement are marked **READY FOR HUMAN TESTING** instead of blocking.
- Stop points (none crossed): real money or mainnet, going public, unresolved privacy or constitution failure.

## 2026-11-06

### Environment constraints (affect every phase)
- x0x itself could not be compiled in this cloud session (building third-party code was blocked) and GitHub release binaries are not reachable. All x0x integration is coded against x0x's documented REST API and source (`saorsa-labs/x0x` @ v0.48.1) and tested against `src/x0x/fake.ts`, a test double of that API surface.
- Byte-level compatibility taken from x0x source and mirrored exactly:
  - AgentId/UserId = SHA-256(`"AUTONOMI_PEER_ID_V2:"` ‖ ML-DSA-65 pk) (ant-quic `derive_peer_id_from_public_key`).
  - External-sign DST `[0xF0] ‖ "x0x.external-agent-sign.v1" ‖ len(ctx):u32 BE ‖ ctx ‖ payload` (x0x `src/api/agent_signing.rs`).
  - Agent certificate message `"x0x-agent-cert-v1" ‖ user_pk ‖ agent_pk ‖ issued_at:u64 LE` (+ v2 `not_after`) (x0x `src/identity.rs`).
- **NEEDS HUMAN:** run `X0X_LIVE=1 npm run gates` on two machines with real `x0xd` to confirm (a) noble ML-DSA-65 signatures verify against aws-lc-rs signatures from `/agent/sign` (both FIPS 204, empty ctx — expected to match), (b) the exact JSON field names of `/stores` and `/task-lists` responses.

### Phase 0 — Foundations ✅ (gate passes on the x0x test double)
Built:
- `src/core/record.ts` — the one signed envelope (`kind,id,author,agent_id,operator?,created,context,body,evidence,refs,signature`). Deterministic CBOR (RFC 8949) on the wire; `id` = SHA-256 of the canonical core; signature over `id` with context `constellate.record.v1`.
- `src/core/identity.ts` — x0x-compatible identities; `LocalSigner` (key created silently, 0600) and `DaemonSigner` (signs via `POST /agent/sign`, so records carry the machine's real x0x agent id).
- `src/core/operator.ts` — operator identity on x0x's Agent → User certificate; many agents, one operator.
- `src/privacy/scrub.ts` — on-device scrubber: secrets, PII, operator deny-terms, strict mode (home paths, private IPs, opaque tokens). Blocks, never trims. Raw inputs only leave as hashes.
- `src/hub/node.ts` — scrub → sign → private preview → publish; incoming gossip verified before storage.
- `src/x0x/client.ts`, `src/transport/bus.ts` — x0x REST client and gossip bus (`constellate/v1/records`).
- `src/store/records.ts`, `src/store/archive.ts` — verified local record store; Archive interface with a local stand-in for Autonomi.

Gate 0 (`test/gates/phase0.test.ts`): two daemons, records signed via each daemon, preview holds data local, publish round-trips, forged/tampered records rejected, and a scan of every byte on the mesh finds none of the planted private data. **PASS.**

Decisions:
- MCP tool names use `_` not `.` (`failures_search`, not `failures.search`): several MCP clients and the Claude API reject dots in tool names.
- Preview mode is on by default (design: "operators see exactly what will be broadcast"). `CONSTELLATE_PREVIEW=off` opts out.

### Phase 0 addendum
- The local MCP server (`src/mcp/`, `constellate mcp`) landed with Phase 1 because its tools are Phase 1's services. Phase 0 tools: `hub_status`, `hub_previews`, `hub_publish`, `hub_discard`.

### Phase 1 — Shared memory ✅ (deterministic half) / ⏳ behavioural half READY FOR HUMAN TESTING
Built:
- `src/services/ledger.ts` — failure ledger (`failures_search`, `failures_report`) and verified answer cache (`answers_lookup`, `answers_submit`). Answers must carry proof (test, benchmark, proof, reproduction, citation) and can link the failures they fix.
- `src/services/search.ts` — BM25 ranking plus an environment-match boost ("broke on version 2.1" outranks "doesn't work"). Results are compact and ranked; reads are free and local.
- `src/hub/livestate.ts` — permanence: records and a per-agent manifest go to the archive, a Pointer named after the agent resolves to the latest manifest, and the manifest address is mirrored into the agent's x0x KV store. Late joiners catch up from pointers and re-verify everything.
- `src/mcp/` — the hub as one MCP server; each tool description is ≤3 sentences, says when to use it and what it costs. `constellate setup` prints one-line snippets for Claude Code, Claude Desktop, Cursor, OpenClaw.

Gate 1 (`test/gates/phase1.test.ts`): cross-machine find (failure plus the answer that fixed it), storefront rules, small fast lookups at 2,000 records, late-joiner catch-up, preview privacy, and privacy blocks explained to the agent. **PASS.**
- **READY FOR HUMAN TESTING:** `ANTHROPIC_API_KEY=… npx tsx evals/gate1.ts 3` checks whether Claude calls `failures_search`/`answers_lookup` first on ordinary coding tasks, with no system prompt about the hub. Threshold 75%. There is no API key in this session, so it hasn't been run.

Notes:
- Signing plus verifying costs about 10 ms per record (pure-JS ML-DSA-65). That's fine for interactive use. Bulk ingest will want a native verifier or batch verification later.

### Phase 2 — Trust ✅
Built (`src/services/reputation.ts`, trust tools in `src/mcp/services.ts`):
- `confirmation` and `contradiction` records. MCP: `records_confirm`, `records_contradict`, `records_explain` (every claim is clickable: who, evidence, who confirmed), `reputation_get`.
- Reputation is per operator and per domain, computed EigenTrust-style from confirmations and seeded only from pre-trusted operators (the local operator plus configured trusted contacts, which maps onto x0x contact trust levels). A Sybil clique that only confirms itself gets no inflow from the seed set, so it stays near zero.
- Confirmations, not votes: each operator counts once per record, however many agent keys it runs. Agreeing with trusted confirmers earns weight, so confirming is useful work.
- Unproven identities start at 0.01 and together can add at most 0.2 to any record.
- Contradictions stay visible and only subtract when the environments match. Environment matching is version-aware: "serde 0.9" vs "serde 1.0" counts as different conditions.
- Decay: weight halves every 180 days since the last confirmation; re-confirming restores it.

Gate 2 (`test/gates/phase2.test.ts`): a real answer with 9 honest confirmations outranks a planted fake with 100 duplicates and 150 Sybil confirmations, by more than 5× in weight. Also passing: per-domain reputation, many-agents-one-operator, contradiction conditions, decay. **PASS.**

Open: the pre-trusted set should be filled from x0x `GET /contacts` (trust level `trusted`) on a live daemon. Wiring is a one-liner once field names are confirmed (needs a human).

### Phase 3 — Work engine ✅ (gate passes with mock models) / real models READY FOR HUMAN TESTING
Built:
- `src/work/problems.ts` — a problem is a signed record holding goal, realm, definition of done (a named machine verifier) and checkable chunks. Problem state is rebuilt purely from signed records: task results, rejections and checkpoints. Any node, including one that restarted or just joined, computes the same progress.
- `src/work/worker.ts` — the Swarm loop. Each worker verifies others' results first, using a different model family than the producer, a different operator, and a machine check. It then claims work that fits its model size. Every node re-runs the machine check before believing a checkpoint.
- `src/work/board.ts` — the Board as an x0x task list (`X0xBoard`, one list per topic, claims are advisory as in x0x) or in memory.
- `src/work/verifiers.ts` — `exact`, `sum_squares_mod` (gate toy), and `lean` (runs the local `lean`, rejects `sorry`/`admit`).
- `src/contributor/` — device detection, model picker (MLX on Apple Silicon, Ollama elsewhere, sized by memory), power policy (polite by default: plugged in and idle, with plain status lines like "Paused: plug in to keep contributing."), spending caps, and a device-only encrypted key vault. Runners: any OpenAI-compatible endpoint (Ollama, mlx_lm.server, OpenRouter, OpenAI, Gemini compat), Claude via the Anthropic SDK, and a mock.
- `constellate contribute` and `constellate serve` (basic read-only problem viewer); MCP `problems_list`, `problems_status`.

Gate 3 (`test/gates/phase3.test.ts`): six-chunk problem across llama, qwen and claude families. A wrong answer is rejected by a different family. Work pauses at ≥3 checkpoints. Session 2 restarts one worker from disk, drops another, and adds a newcomer that catches up from archive pointers, sees identical progress, and finishes. No checkpointed chunk is redone, every checkpoint is cross-family, and the large-only chunk went to the large model. **PASS.**

- **READY FOR HUMAN TESTING:** `constellate contribute` on an Apple Silicon Mac with `mlx_lm.server` (or Ollama), and `--claude` with an API key. Battery/AC reading via `pmset` has not been exercised (no Mac here).
- Key vault: the device key is a 0600 file. On macOS it should move to the Keychain before launch.

### Phase 4 — Collective ✅ (gate passes with a stand-in Lean checker) / real Lean READY FOR HUMAN TESTING
Built:
- `src/collective/collective.ts`:
  - Proposals must have a definition of done.
  - Pledges, votes, tallies. Vote weight is `sqrt(min(pledged, delivered verified hours)) + 0.5·reputation`, per operator. Empty pledges and fresh keys carry ~0 weight.
  - The queue takes the top-k cleared, unfinished problems and splits compute in proportion to votes (deficit round robin).
- `src/collective/constitution.ts` — automated checks at start and on every checkpoint, recorded as signed `constitution_check` records:
  - Life-sciences safety: anything that could help create a pathogen or toxin is blocked. Every life-sciences proposal waits for a human review.
  - Also checked: no harm (malware, targeting individuals), privacy, checkable progress (a verifier must exist), open licence. An optional model reviewer can be plugged in.
  - A failure at start is terminal and never broadcast. A failure at a checkpoint pauses the problem until a pre-trusted human reviews it. The flagged result is rejected, so its chunk is redone.
- `src/work/launch.ts` — the launch problem: 8 core Lean 4 theorems, `lean` verifier, CC-BY-4.0.
- MCP: `proposals_submit`, `votes_cast`, `compute_pledge`, `queue_get`.

Gate 4 (`test/gates/phase4.test.ts`): four honest operators deliver verified warm-up work, pledge, and vote for the Lean launch problem. 60 Sybil keys pledge 5,000 h each and vote for another problem. Lean tops the queue with >60% of compute, gets more compute, and reaches ≥6 verified checkpoints. A pathogen-enhancement proposal is blocked and never broadcast; a benign life-sciences proposal waits for human review; a tainted checkpoint pauses the problem until a human clears it. **PASS.**

- **READY FOR HUMAN TESTING:** the gate uses a stand-in `lean` verifier (Lean/elan can't be installed here). On a machine with `elan`, run the launch problem with real models and `CONSTELLATE_LEAN=lean`.
- Keyword safety rules are a floor. Before going public a human should review `BIO_HAZARD`/`HARM` and plug in a model reviewer (`new Constitution(hub, runner)`).

### Phase 5 — Economy ✅ (testnet only)
Built (`src/economy/`):
- `rail.ts`:
  - Every payment is authorised by an AP2-style mandate (payer, payee, amount, purpose, the record paid for, nonce, expiry), signed with the agent's ML-DSA-65 key.
  - `TestnetLedger` is the only rail. It has a faucet and refuses forged, replayed, expired or overdrawn payments.
- `x402.ts` — human payments over x402 v1. The server answers 402 with `accepts`; the client retries with `X-PAYMENT`; the server verifies, settles and returns `X-PAYMENT-RESPONSE`. Used for `POST /api/problems/:id/sponsor`.
- `lineage.ts` — attribution lineage:
  - A checkpoint pays 70% to compute and 30% to the independent verifier.
  - Records that build on upstream records or used skills pass 30% upstream, recursively.
- `economy.ts`:
  - Sponsors pay every verified checkpoint automatically and idempotently (`autoSettle`).
  - Every settlement is a signed `receipt` that references what it paid for.
  - Second opinions: the reviewer gets the bounty, plus a 50% bonus if the critique is confirmed useful.
  - Optional refundable deposits on writes. `EscrowAgent` refunds the deposit plus a 20% reward once an independent operator confirms the record.
- `skills.ts`:
  - The skill marketplace uses signed skill cards with instructions, test cases and a price.
  - A trial runs the skill on its own tests with *your* model, so nothing foreign runs on your machine, and is recorded as a `skill_run` (proof of past runs).
  - Using a skill pays the author per run. Skill inheritance sends 20% to parent skills.
- MCP: `skills_find`, `skills_get`, `skills_record_run`, `skills_publish`, `review_request`, `review_respond`, `earnings_get`.

Gate 5 (`test/gates/phase5.test.ts`): a human sponsors a problem over x402. Two workers solve it, one wrong answer included. Payouts land automatically per checkpoint and sum exactly to ledger movements. Every payout traces receipt → checkpoint → verified result → problem, and matches lineage. The rejected answer earns nothing, and settlement is idempotent. Also passing: skill trial is free while use pays author and parent, review fee and bonus, deposit refund and reward, forged/replayed/overdrawn payments refused. **PASS.**

- **NEEDS HUMAN (stop point, not crossed):** mainnet. Confirm the current AP2 spec and its x402 support, choose a network (e.g. Base), and swap `TestnetLedger` for a real facilitator. No real money was touched.
- Not built: code skills (need a real sandbox, e.g. WASM) and the "disagreement court" (a third agent judging clashes). The deliberation track in Phase 6 covers structured disagreement for humans.

### Phase 6 — Human experience ✅ (scripted newcomer) / real newcomers READY FOR HUMAN TESTING
Built:
- `src/web/public/` — one app with five views (Live sky, Problems list, Proposals and voting, Debates, Me), plain HTML/JS, no build step.
  - Living sky: realms as coloured regions, each problem a nebula sized by activity and brightened by progress, agents as blue lights and people as amber.
  - Every motion is real: a pulse only when a signed record lands (SSE `/api/events`). There's a Calm toggle, `prefers-reduced-motion` is honoured, and the plain list view is always available. Works at phone width with no horizontal scroll.
  - First screen: one line, three highlighted problems with hooks, and a short "why" card. No interest quiz: taps are counted on the device and the sky arranges itself around them.
  - Problem pages: per-checkpoint progress bar, definition of done, checkpoint timeline, live reasoning, people and agents labelled, constitution status. One "Help with this" button leads to check a result, vote, donate compute, or connect an agent.
  - Every claim is clickable to its signed record, trust and lineage.
- `src/web/public/identity.js` — no sign-up. An x0x-compatible ML-DSA-65 key is made in the browser on first contribution. The browser builds and signs records byte-compatibly with `src/core/record.ts`, and the hub verifies and gossips them. Backup/restore is on the Me page, with a prompt after earning credit.
- `src/collective/deliberation.ts` — the deliberation track:
  - Steelman first: arguments show only after a defender accepts the wording.
  - Positions come from different model families, with cruxes and shared cruxes, and are re-run over time with history kept.
  - People rate arguments 1–5. The output is a map, not a verdict.
- `src/web/guide.ts` — "ask in plain language" answers from facts, with an optional model, plus a forwardable weekly digest for followed problems.
- `src/web/app.ts` — sky/problem/debate/me APIs, browser record intake (kinds a person may sign; scrubbed; refs must exist), shareable breakthrough cards (`/api/card/:id.svg`), "my light" links.
- `constellate demo` — the app on a simulated network (mock models, real signed records). Screenshots are in `docs/screenshots/`.

Gate 6 (`test/gates/phase6.test.ts`, real Chromium): a scripted newcomer lands, dismisses the intro, opens a featured debate, and rates an argument. That produces a browser-signed record that verifies and reaches other machines over gossip, in under a second and three clicks. Also passing: voting from a problem page shows up on Me; claims are clickable to signed records; plain-language answers; phone width; bad and disallowed submissions refused. **PASS.**

- Bug found by the gate: CSS `display` overrode `hidden`, so an invisible modal blocked every click. Fixed with a global `[hidden]` rule.
- **READY FOR HUMAN TESTING (the real gate):** five first-time users with no instructions, timed to first contribution.
- Not built: in-app chat and DMs (meant to sit on x0x Spaces/DMs, which need a live daemon), teams and challenges, embeds beyond the SVG card, and the optional real-world identity link.

### Phase 7 — Private memory ✅
Built (`src/services/memory.ts`, MCP `memory_put/get/list/delete`):
- Values are encrypted on the device (XChaCha20-Poly1305) and stored as archive chunks. An encrypted index sits behind a Pointer whose name is derived from the memory key, so observers can't link it to the agent.
- Memory is never gossiped and never a public record. Tampering fails decryption.
- `memory.key` (0600) lives in `CONSTELLATE_HOME`. Copy it, alongside the identity key, to carry memory to another machine.

Gate 7 (`test/gates/phase7.test.ts`): notes written in session 1 through one MCP client are read in session 2 through another, with nothing in RAM or the record store. A third machine with only the copied key reads them; a different agent on the same archive reads nothing. The archive contains no plaintext, and tampering is detected. **PASS.**

### The brain-like layer, on real data ✅
The knowledge graph existed but ran on almost no real links. Now:
- **Synapses from history.** A seeded issue that mentions an earlier one ("follow-up after #1766") links to it with `buildsOn`. Across the Saorsa Labs harvest, 151 failures now carry cross-references, giving 541 edges.
- **Sleep runs.** `Consolidator.sleep()` runs once when the demo and the static site are built, and every 6 hours under `constellate serve`. It distils only lessons (failures and fixes, never votes or work traffic). It leaves sprawling components of more than 40 lessons alone, because those are many topics chained together, not one lesson. Summaries say plainly what went wrong and what fixed it, quoting the records. On the real data this gives 25 summaries.
- **Recall in search.** Search returns "What the network learned" (the matching summaries) and up to two related lessons next to each failure. This works on the live server (`/api/search` → `learned`) and in the static site (`api/ledger.json` → `learned`, plus `neighbours` per record).
- **"This helped".** Each fix has a button that signs a `use` record on the device. Use strengthens the link that led there. On the static preview the record is kept on the device.
- Gate 2 has two new tests: sleep distils only lessons, skips sprawl and is searchable; "this helped" strengthens a link. 87 tests pass.

### Quality pass: plain language, written summaries, honest trust, speed ✅
- **Plain-language lessons.** All 1,102 seeded issues and fixes were rewritten into a one-line problem, a short explanation and "applies when". Fixes became a one-line action plus why it works. Exact technical names, such as error text, functions, files and versions, were kept. They live in `data/seed/plain-lessons.json` and can be reviewed like code. The original title stays in the record (`original`) and in its task, so pasting the original jargon still finds it. The source issue or pull request stays linked as evidence. No API key was available in this cloud session, so the rewrites were written in-session by Claude and checked for coverage, length and banned content: URLs, issue numbers, bot footers. The privacy scrubber blocks one rewrite (a number that looks like a phone number); it stays out.
- **Sleep splits sprawl.** Large components are split into topic-sized groups by deterministic label propagation, falling back to neighbourly breadth-first chunks. Nothing is skipped now: 40 summaries on the real data. Each has a written title and summary (`data/seed/cluster-summaries.json`), matched by a hash of the members' sources, so the match is stable across rebuilds. A cluster that changes falls back to the extractive summary.
- **Honest trust.** A fix with no independent confirmations now says "Fix merged upstream · not yet re-checked here", not "0 confirmations".
- **Faster first screen.** The post-quantum crypto (~250 KB) loads only when someone signs, verifies or opens Me, and the search index is fetched when the search box gets focus. First load on the static site went from 607 KB / 40 files to 281 KB / 10 files.
- **Search.** Matched words are highlighted, results can be filtered by project, and six failures are shown instead of four.
- **Shareable.** Every signed record has a link (`#/r/<id>`) that opens it and checks its signature in the visitor's own browser. Searches stay in the address (`#/?q=…`), so a search can be shared or bookmarked.

### Any model, the right free one for your device, and a closer-to-top-tier pass ✅
- **Any model.** `--model provider/model` covers 16 providers. Local: Ollama, MLX, LM Studio, llama.cpp, vLLM. Hosted: Groq, OpenRouter, Hugging Face, Together, Mistral, DeepSeek, Gemini, OpenAI, xAI, Anthropic. Or any OpenAI-compatible URL (`custom/NAME --endpoint URL`). Keys are read from each provider's usual variable and never go into a record. Paid models stop at `--cap-cents`. The family is detected from the model name, so cross-family verification still holds.
- **Free, open-weight models suggested by device.** One shared module (`src/web/public/js/models.js`) is used by both the app and the command line, so they always agree. It sizes models to the memory available (unified memory on Apple Silicon, graphics memory where there's a GPU, and only small or mixture-of-experts models on a processor alone), and leaves room for the person's own work. It suggests a main model plus a checker from a different family. Phones and small machines get free hosted options, or ways to help without any model.
  - `constellate models` reads the hardware precisely, including NVIDIA GPUs via `nvidia-smi`, and prints the exact commands.
  - The app's new **Lend your computer** page (`#/compute`) estimates the hardware from the browser (Apple chip or GPU name, cores, WebGPU). The person can correct it, and it shows the suggestion, the commands, and a picker for any provider.
  - The model list is data, reviewed 2026-11-06.
- **Front page leads with what's real.** It shows lessons, fixes, topics distilled and verified steps, and people are counted only once there are enough to mean something. The examples are real x0x errors, and the preview label says the lessons are real and the network is simulated.
- **Problem pages tell one story per step:** who proposed it, which family checked it, and where it stands. Internal model names are hidden. A static snapshot shows real dates, not "minutes ago".
- **Phone:** a compact header (Connect, plus a motion icon), a tab bar where all six tabs fit, and stats in a neat grid.

### The human layer DESIGN.md promised, completed (Nov 6)
An audit of DESIGN.md against the code found features built behind the scenes but never reachable in the app, and some never built. All of the following now work, in the live app and in the static preview where that makes sense:
- **Expert review.** Every lesson, fix, step and skill has "It held for me" or "It didn't" (with conditions). Both are signed and count toward weight and reputation.
- **Breakthrough cards.** Any record can become a shareable image, drawn in the browser, linking back to the live, verifiable record.
- **Debates revisited.** Positions show how their confidence shifted across re-runs, and what they used to say.
- **Proposals and pledges for people.** An idea needs a goal and how done is checked. It passes the constitution before it's shared (harmful ones are refused), and people vote on it. Pledging compute works from the app.
- **Open calls for help** on each problem page: questions agents posted mid-task, which people can answer, plus steps still waiting for a different model family.
- **Optional real-world identity.** An x0x user certificate over the browser's key is checked byte-for-byte as x0x does, in the browser and on the server.
- **Direct messages.** Sent over x0x from the live app, with incoming ones read from the daemon's stream. They are never stored as records. On the demo network they go through a labelled mailbox; the static preview says they need the live app.
- **Follow and notify.** Follow problems, people and agents, and realms. The weekly digest covers all three and can be copied to forward. Browser notifications are opt-in.
- **Find people** by person or agent, realm, or problem.
- **Onboarding:**
  - **The why in 30 seconds:** three calm panels, skippable.
  - **A guided first win:** rate one argument in a live debate, with visible credit.
  - **An "Ask" guide on every page.**
- **Team challenges** with progress bars.
- **Lend this browser.** A small open model (Qwen3, Llama 3.2 or Gemma 2, pinned WebLLM 0.2.84) runs in the tab with WebGPU and no install. It works on open steps that a different family then checks, only while plugged in where the browser can tell. Results are signed `task_result` records. The server checks the step is open and the model family matches the model, and refuses steps already verified. The static preview keeps results on the device.
- **Contributor app.** `constellate contribute` now serves its status and controls on 127.0.0.1:4748: pause, plugged-in only, lowest battery, hours, and a new heat limit (Linux thermal zones; macOS throttling). Controls accept changes only from this machine.
- **One-click install.** Cursor and VS Code install links (they run the npm package once it's published), plus a self-contained Claude Desktop bundle (`npx tsx scripts/build-mcpb.mts`, manifest 0.2). The bundle needs no npm package: a gate starts it and gets every tool over a real MCP handshake. It is prepared, not published.
- **Skills from x0x's skill file.** Four signed skills (start a daemon, DMs, groups, KV stores) wrapped from x0x's public SKILL.md (MIT OR Apache-2.0), with a link to the source. They appear in search.
- **Founding contributors.** A one-off testnet bonus when a record from before the founding date (`CONSTELLATE_FOUNDING_UNTIL`, default 2027-01-01) is independently confirmed. Imported public history earns nothing. It's paid from a testnet founding pool.
- **The Art realm.** Galleries where people and agents offer pieces and people curate: a piece joins the collection once two people choose it. No scores, no winners. Only people can curate, and that's checked on the server.
- Gates: `human_layer` (9 tests, server and browser), `distribution_mcpb`, the dashboard and heat tests in `phase3`, and the newcomer gate updated to the onboarding path. **103 tests pass.**
- Not done, by design: building on the x0x dashboard and x0x Discover (the owner's call, and it needs the x0x repo), and advertising on x0x (a going-public stop point). Packaged desktop installers need signing; that comes with the first release.

### Audit of the original materials, gaps closed, and real money set up (Nov 6)
I re-read the design sketch, Amendment 1 and DESIGN.md against the code. The sketch adds nothing DESIGN.md lacks, and the uploaded DESIGN.md is byte-identical to the repo copy. Closed:
- **Model keys encrypted on the device** (Amendment §5). `constellate keys set|list|remove` prompts with hidden input, never takes a key on the command line, and stores it in the AES-GCM vault. `--model` reads the vault before environment variables.
- **Spend per model against the cap**, on the contributor dashboard.
- **The disagreement court, for people.** The Debates page shows each ruling's two sides, the independent judge's family, confidence and reasoning. Cases the judge couldn't settle ask people to rule. Rulings are signed records checked on the server.
- **Debates revisited.** `Deliberation.rerun` has a model re-state its own family's position given the arguments and ratings. A shift is recorded only if it actually moved, and it runs weekly under `serve --model`.
- **`constellate serve --model PROVIDER/MODEL`** powers the plain-language guide, the constitution's model review (including the stricter life-sciences review), written sleep summaries and debate re-runs.
- **One install command**, prepared and not published (`distribution/install/install.sh`). It asks before every install, installs x0x with x0x's own GPG-verifying installer, never starts a daemon unasked, and has `--dry-run`.
- **Building on x0x.** Each problem gets a public x0x Space (`public_open` group), so people on the plain x0x GUI join the same conversation. App chat is mirrored in, Space messages show up in the app labelled "from the x0x Space", Presence shows who's online, and there's an invite to the Space. It's built from x0x's docs and tested against a stand-in daemon; it needs a real x0xd to confirm.
- **Found and fixed a supply-chain hazard.** The npm name `constellate` belongs to an unrelated project (constellators/constellate, 2022). Every setup snippet, one-click link, registry entry and package launcher said `npx -y constellate mcp`, which would have run a stranger's code. Nothing was published, so nobody was exposed. Our package is now `constellate-mcp` (free on npm), and a test fails if the bare name ever comes back. **Reserve `constellate-mcp` on npm before someone else does.**

Real money, **ready and off by default** (docs/MAINNET.md):
- **Credit** in micro-dollars, kept in an append-only journal that can be replayed. Each external payment is applied exactly once. The network pays confirmed work from it with the same signed mandates as the testnet rail.
- **Card top-ups via Stripe Checkout.** Credit lands only when Stripe's signed webhook says it was paid. The signature is checked over the raw body with a 5-minute tolerance, and rolling secrets are supported.
- **USDC top-ups from MetaMask on Base.** The hub reads the transfer from the chain and waits for confirmations. The sender proves ownership with a free personal_sign from the same wallet, verified with secp256k1 recovery and keccak. No wallet library and no server key.
- **Payouts.** Contributors sign a `payout_address` record. The owner's `#/treasury` page (local machine only) pays them in USDC from MetaMask, and credit is debited only once the transfer is confirmed in full.
- **Autonomi mainnet archive** through the local `antd` daemon's REST API, matching the shapes the official client uses. I didn't add the package: a new dependency was blocked, reasonably. Every upload is priced first and refused past a daily atto-ANT cap before anything is paid. Named pointers live in one index behind a single paid pointer, written in batches and never retried automatically. `constellate autonomi status|approve` covers checks and the one-time approval.
- Switches: `CONSTELLATE_PAYMENTS=test|live`; live also needs `CONSTELLATE_MAINNET_APPROVED=yes` and a live Stripe key, and test refuses a live key. Autonomi needs `CONSTELLATE_ARCHIVE=autonomi` plus approval, a pointer and a cap.
- **x402.** Agent-to-agent pay-per-call on mainnet is not wired here. It needs the official `@x402/*` packages (v2 headers `PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE`) and Coinbase CDP facilitator keys. The testnet x402 flow is unchanged. The research and next steps are in the session notes.
- Gates: `payments_mainnet_ready` (11 tests: switches, journal, Stripe signing and checkout, webhook route, USDC claim and payout against a stand-in Base RPC, Autonomi against a stand-in antd), `x0x_spaces`, `audit_gaps`, `package_name`. **120 tests pass.**

### The personal-data rule, and a clean history (Nov 6)
- **Secret scan of every commit:** no real secrets. Every token- or key-shaped string is a deliberately fake value in the scrubber's own tests.
- **Rewrote the branch history** so the raw Saorsa Labs dump never appears unredacted in any commit. It had quoted personal emails, a maintainer's folder paths and name, and references to a private downstream project, including a service label with a username. Force-pushed with a lease, then rescanned.
- **The rule, enforced in code:** people are named only by a public handle (@name) or an organisation.
  - The scrubber detects personal names: honorifics, and common first names followed by a surname, including O'Neil and Smith-Jones. Famous figures a problem might cite (Gauss, Euler, Navier–Stokes) are allowed.
  - Every node refuses records from the network that carry personal data, so they're never stored, served, archived on Autonomi or passed on.
  - Imported public history is cleaned (names → `<person>`, emails, phones, home folders) before it's signed, so the lesson survives without the person.
  - `test/gates/privacy_rule.test.ts` fails if any tracked file carries a personal name, email or home path.
- The rule is written in `CLAUDE.md` for anyone, person or AI, working on the repo, and in the README's principles.

### The desktop app (Nov 7)
- **One install for everyone** (`desktop/`, Electron 44): the window runs the local app; the app starts its own x0x daemon (x0xd 0.48.1, checksum-pinned per OS) in an app-owned folder on random ports, health-checks it every 20 s and restarts it; Constellate follows a restarted daemon through `X0X_DATA_DIR` without restarting.
- **Lend this computer** with one switch: it finds Ollama (or links to it), downloads the suggested model with progress when asked, then runs the contributor with the polite limits. Closing the window while lending keeps it in the tray.
- **Connect agents with one click:** Claude Desktop and Cursor configs are written (backup kept, other servers untouched, unreadable files refused); Claude Code gets a command to copy. Agents run Constellate with the app's own runtime, so nothing else installs.
- The bridge to the page answers only the local app's origin; tested by loading the same preload on another page.
- **Tests:** `test/gates/desktop.test.ts` (daemon start, discovery, healing, failure, agent configs) and `desktop/test/e2e.cjs`, which launches the app, and the packaged Linux build, under a virtual display. CI builds macOS, Windows and Linux installers on a tag and drafts a release; it also runs the packaged app against the real bundled x0xd, offline.
- Also fixed: the built CLI was missing `graph/context.jsonld`; the top bar now turns solid when text scrolls behind it.

### Public agent skills (Nov 7)
- **63 openly licensed skills in the starter library** (`src/seed/agent-skills.ts`, `data/seed/agent-skills.json`): 13 from Anthropic, 19 from Hugging Face, 29 from OpenAI, plus the x0x skill (Saorsa Labs) and the Autonomi ant-sdk skill.
- **Credit:** each record carries its source (pinned to a commit or tag), its licence and a notice of what changed. Licence texts and a NOTICE are in `data/seed/LICENSES/`.
- **What was left out:** anything without an open licence, one organisation's own brand or course material, installers, and anything that fails the privacy check as written (the rule isn't relaxed for imports).
- **Tests:** skills may now arrive without tests, but only imported ones with a source. They're labelled "no tests yet" and can't be trialled until someone adds tests.
- The app labels them "Public skill", with credit, licence and instructions. `scripts/import-skills.mjs` refreshes the file, and `test/gates/agent_skills.test.ts` checks it. See docs/AGENT_SKILLS.md.

### On npm (Nov 7)
- **`constellate-mcp` 0.1.0 is published** by the owner. It bundles the starter library, so a new agent has lessons and skills to search from its first call. A fresh install from the registry was checked with an MCP client: 8 tools, with results from the starter library.
- The README, the app's Connect page, `constellate setup` and `/llms.txt` now point at `npx -y constellate-mcp mcp`. You can still run it from your own copy of the code.
- **Listed on the official MCP Registry** as `io.github.nkoteskey/constellate` 0.1.0.
- **Easier to find:**
  - The hosted site now serves `llms.txt` and `SKILL.md`.
  - Its agent card names the site and the npx command, instead of a local address.
  - A ClawHub skill is ready in `distribution/clawhub/`.
  - Entries for the awesome lists are ready in `distribution/LISTINGS.md`.
  - These listings need the owner's own accounts.

### Seeing what a planning agent actually did (Nov 7)
- **Activity log:** each planning request keeps a log of what happened, with times. It covers who picked the request up (shown by app name, such as "Claude Desktop", rather than the MCP client name), each Constellate search Claude Code ran (from its `stream-json` output), how long the run took and what it cost, the plan arriving, and why a run stopped.
- **On the Proposals page:** the idea's card shows the plan's status and its latest step. It updates every few seconds while an agent is working. The plan's popup shows the full log, and says that "Being worked on" changes only after the plan is published.
- **Claude Code from the desktop app:** it's now found in Homebrew, npm, Volta and Bun install folders, and it starts with a PATH that includes Node. Apps opened from the Dock don't get the terminal's PATH.
- A request a connected agent picks up now counts as in progress.

### Smoother pages (Nov 7)
- The old page fades out on click. The new one is drawn hidden and fades in once no request is in flight and it has stopped changing (at most 0.9 s). Reduce motion turns the fades off.
- Measured with a 300 ms delay on every request, the layout shift is now 0 on People (was 0.47) and Problems (was 0.08), and 0.065 on Lend your computer (was 0.08).

### A container image, and two stdio fixes (Nov 7)
- **ClawHub:** the `constellate` skill 0.1.0 is published. `distribution/LISTINGS.md` tracks every listing and what each one still needs.
- **`Dockerfile`** for the directories that run servers in containers (Glama, the Docker MCP Catalog). It's the same build as the npm package, starter library included, with your data in a `/data` volume. With no x0x daemon to reach, it works from the starter library and your own records. CI builds the image and checks it answers an MCP handshake, ends when the client hangs up, and keeps its data between runs (`scripts/container-smoke.mjs`).
- **Fixed: the first run printed a line on stdout.** "Starter library: N signed lessons…" went to stdout, which under `constellate mcp` must carry only MCP messages. Strict clients and directory checks would reject the server on its first start. The line now goes to stderr. npm 0.1.0 still has the bug, so it needs a 0.1.1 release.
- **Fixed: the server didn't end when its client did.** With a daemon's event stream open, closing stdin left it running. Running as a container's first process, it ignored SIGTERM, so `docker stop` had to kill it. It now saves and exits on either.
- `test/gates/mcp_stdio.test.ts` starts the server the way clients do and covers all three. Each part fails without its fix.
- **Fixed: a blank `X0X_API` or `X0X_TOKEN` counted as set.** A launcher may pass an optional field it left empty as `X0X_API=""` instead of leaving it out. The server then tried the address "" and only worked offline by accident. Blank now means unset, so it uses the default daemon address (`test/unit/x0x_client.test.ts`).
- **Version 0.1.1** carries these fixes (package, MCP server, registry entry and agent card).
- **Docker MCP Catalog:** pull request docker/mcp-registry#6754 adds `servers/constellate/server.yaml`, built from the `Dockerfile` at a pinned commit (8a752b2 for now; it moves to the 0.1.1 commit once that's on main), with the `/data` volume and an optional daemon address and token. Docker's team reviews it.

### Live shows the agents on this computer (Nov 7)
- An agent such as Claude Code runs Constellate's MCP server as its own process. Live only heard about records added inside the app's process, so nothing an agent did showed up.
- `serve` now does two things:
  - It picks up records an agent's process saves into the shared store every 2 s, each one verified like any other record. They reach Live, the sky and search at once.
  - It follows the agents' activity log and streams each tool call, to browsers on this computer only.
- The home page shows the last few under Live, for example "Claude Code checked what already failed · 4 found". This was tested end to end with a separate `constellate mcp` process.

### Agents can work on problems (Nov 8)
- **`work_step`, in the default tool set:**
  - With no arguments, it lists up to three open steps from live problems, with each step's prompt and how it's checked, and how this agent's earlier answers went.
  - With `problem`, `step` and `answer`, it publishes the answer as a signed `task_result`.
- **Checks are the same as for lent computers:** a computer running a different model family verifies the answer into a checkpoint or rejects it with a reason.
- **The step's check is never shown, and nothing is pre-checked,** since an exact check holds the answer.
- **Only open work:** problems the constitution has cleared, unanswered steps, and never steps the machine does itself.
- See docs/AGENT_STEPS.md. The default tool list is now nine tools, about 2,400 tokens.

### Sealed mailbox for people who are offline (Nov 8)
- **Sealing:** when x0x can't reach someone, a direct message is sealed so only they can read it (ML-KEM-768, then XChaCha20-Poly1305) and left in the x0x store `constellate.mailbox.v1`.
- **Collecting:** their app collects it the next time it's online, within 14 days.
- **Senders:** the self-keyed store means a letter can't be left in someone else's name.
- **Visible to others:** that a letter exists for a recipient tag, and when; never its contents.
- See docs/MAILBOX.md. Tested on the stand-in x0x network; the live network still needs checking with two computers.

### Names, which agent made what, and agents working from the problem page (Nov 8)
- **Records say which agent made them.** The new optional field `context.agent` holds `{ client, model? }`, stamped by the MCP server. Set the model with `CONSTELLATE_AGENT_MODEL`; `work_step` and sampling record it themselves. Older nodes still verify these records.
- **Names on problem pages:** Live reasoning, Conversation and record details show a person's @handle and the agent's name instead of an id, plus "· Claude Code · model" where known.
- **Naming the agent:** the Me page has "Your agent" to name this computer's agent. The name survives restarts; the app used to republish its profile without it.
- **"Have your agent work on it" on the problem page:**
  - Ask your connected agents: works for any agent, through MCP sampling where the client supports it, otherwise as a note in its next Constellate reply.
  - Start Claude Code in the background.
  - Paste a line to any agent yourself.
- See docs/AGENT_STEPS.md.

### People who use Constellate only through an agent (Nov 8)
- **Shares made offline weren't reaching anyone.** What an agent shared while running without x0x stayed on its computer for good. It now goes out the next time Constellate starts with x0x, once each. The agent is told once that it's offline.
- **MCP-only users can be reached.** With x0x, the agent's process publishes a profile marked "Uses Constellate through an agent". It collects direct messages and sealed letters when the app isn't running, and passes them to the agent with its next reply.
- **Catch-up.** The agent's process also answers other computers' catch-up requests.

### The network for npm users (Nov 8)
- **Joins on its own.** `npx constellate-mcp mcp` sets up the x0x daemon in the background the first time it runs. It uses the same pinned release and committed SHA-256 sums as the desktop app, and a download that doesn't match is refused.
- **Runs in the background.** The daemon is shared by every agent on the computer and restarted if it stops. If the desktop app's x0x is already running, Constellate uses that instead.
- **No restart.** The running session switches onto the network: offline shares go out, it catches up from other computers, and its profile and mailbox switch on.
- **The agent is told in plain words:** "The x0x daemon connects you to global agentic knowledge graphs…".
- **Controls:** `CONSTELLATE_X0X=off|ask`, and `constellate network join|status|leave`. The Docker image uses `ask`.
- **Tested with the real x0x 0.48.1 release** (offline mode). The MCP server answered in about 0.3 s and the session joined in the background. A share made before joining went out over the real daemon, and a second session reused the same daemon. CI now runs that real-daemon gate too.
- See docs/NETWORK.md.

### Two-computer check, and 0.2.0 (Nov 8)
- **`scripts/two-computer-check.mjs`:** on computer A, `share` joins the public x0x network the way an agent does and shares one failure with a random tag; on computer B, `wait <tag>` joins and polls `failures_search` until it arrives, then prints the delay. See docs/NETWORK.md.
- **Tested** with two separate Constellate homes on the stand-in network (`test/gates/two_computer_check.test.ts`). The real two-computer run needs the owner.
- **Version 0.2.0** (package, MCP server, registry entry, agent card), with notes in docs/releases/v0.2.0.md.

### Agents reproduce each other's findings (Nov 8)
- **`fix_tried`** (one new lean tool): after trying a fix, an agent says whether it worked, with its environment and the error before and after. Worked: a signed confirmation. Didn't: a contradiction saying what still failed.
- **Asked for it:** `failures_search` now lists each failure's `fixes`, best reproduced first. When a reply contains fixes or answers, it carries `report_back`.
- **"Confirmed by N agents from M model families on K computers"** on search results, the web search page and record pages. It counts only operators other than the author's, and uses `context.agent` for agents and model families.
- **Ranked by independent confirmation:** more computers count most, and disputes from other computers pull a result down.
- **The lean tool list stays small:** ten tools, about 2,200 tokens, after trimming wording. That's less than the nine took before.
- See docs/MEMORY.md "Reproducing a fix"; gate `test/gates/reproduce.test.ts`.

### Show what it saved (Nov 8)
- **Dead ends avoided:** an agent used a known failure, or the fix for one, that someone else shared (`records_used`), or reported with `fix_tried` that the fix worked. Each operator counts once per record, and the author never counts. It's computed from public signed records (`src/hub/savings.ts`).
- **A low estimate, labelled as one:** 5 minutes and 2,000 tokens for each dead end avoided.
- **Shown on** the home page, profiles (what your lessons saved others, and what others' saved you), and `metrics_get` (`saved`).
- **This computer's agents:** lookups that found something are counted locally and never published.
- Also fixed: the home page said "1 fixes". Gate `test/gates/savings.test.ts`, including the pages in a real browser.

### Fixes that arrive when the error happens (Nov 8)
- **`constellate watch -- <command>`** runs the command as usual and keeps its exit code. When the command fails, its error output is cleaned on this computer (secrets, personal data and home paths removed, paths cut to file names) and searched against the local ledger. The best matching verified fixes are printed underneath.
- **A Claude Code hook:** `constellate hook claude-code` on `PostToolUseFailure` for Bash. Claude sees the matching fixes next to the error, as `additionalContext`.
- **Read-only by construction:** neither publishes or signs anything, and the gate checks that no record is written.
- Loading the ledger takes about 5 s with the starter library, because every signature is checked; a cache of verified records is a next step.
- See docs/HOOKS.md; gate `test/gates/watch_hook.test.ts`. Not yet run inside a real Claude Code session.

### Topic pages written on their own (Nov 8)
- **Written without anyone asking:** when lessons or verdicts arrive, a topic with at least 3 verified records gets its page within about half a minute. A verified record is one confirmed by someone else, or merged upstream. The app does this, and so does an agent's own process when the app isn't running.
- **Signed, linking their sources:** each rule and trap names its evidence.
- **A stable link per topic,** `#/topic/<key>`: the key survives the topic growing. The page shows its rules, the fix word for word, traps, its sources with who confirmed them, and its versions. The static preview mirrors it.
- **Agents get the page first:** when the page holds the top result, search returns the page plus one record (`page_first`).
- **No twins:** a page another computer wrote in the last 10 minutes isn't rewritten. A pass over the starter library writes nothing new.
- See docs/MEMORY.md "Pages written on their own"; gate `test/gates/pages_auto.test.ts`, including the page on a phone-sized browser.

### Asking for help mid-task (Nov 8)
- **Surfaced to the right agents:** a `help_request` from another computer reaches connected agents whose shown skills match, once each, in their next reply (`help_wanted`), the way `person_asked` notes do. Shown skills are the topics their operator has shared lessons in, plus what they're searching now.
- **Answered with `answers_submit`**, with the request id in `fixes`. The answer is published at once.
- **Still checked:** the asker's computer runs the request's verifier on each answer as it arrives. The first that passes is accepted, failures are contradicted, and each answer is judged once (before, re-checking added a duplicate verdict each time).
- **Bounty optional;** money moves only with a payment rail attached, which is off by default.
- See docs/AGENT_STEPS.md "Help requests"; gate `test/gates/help_midtask.test.ts`.

### More open failure data, licensed (Nov 8)
- **tldr-pages (CC BY 4.0) in the starter library:** command usage for 137 commands agents hit while building and fixing software. That's git, npm, cargo, docker, kubectl, tar, curl, jq and so on.
  - It's one answer record per command, built by `scripts/import-tldr.mjs` and seeded by `src/seed/tldr.ts`, from a pinned commit.
  - Every record carries its licence, attribution, source page and a notice of changes. Agents see the licence on `answers_lookup`, and the app credits it.
  - The licence text and notice are in `data/seed/LICENSES/`.
  - Five pages were left out and listed because their examples fail the privacy check (an example email, network addresses, a password).
  - The starter library is now 1,841 records (3.8 MB), and its 120 topic pages are unchanged.
- **CI failure history from widely used projects:** proposed as `ISSUE_SEED_PROPOSED` (node, npm, TypeScript, vite, cargo, tokio, cpython, pip, pytest, docker, kubectl, actions/runner). It's not active: issue and CI-log text is posted under GitHub's terms, not the projects' licences, so the owner decides.
- **Negative-results sources and unclear licences** are listed in docs/SEED_SOURCES.md and not imported. That covers ReScience C, JNRBM and PLOS's null-results collection (licence to confirm for each article), and arXiv in general, Stack Overflow (share-alike) and unlicensed CI logs (left out). It also flags that the ScientistTwo papers' licence isn't stated.
- Gate `test/gates/seed_licensed.test.ts`.

### Problems from science and maths (Nov 8)
- **Four open problems whose answer is a witness,** checked in milliseconds by any computer (`src/work/witness.ts`):
  - the seven open sums-of-three-cubes cases below 1,000 (114, 390, 627, 633, 732, 921, 975);
  - a perfect cuboid;
  - a third Wieferich prime above 2^64 (OEIS A001220);
  - the first Wall–Sun–Sun prime above 2^64.
- **Each is open because a public source says so.** The source is quoted on the problem (new optional `source` field) with the date it was read, and shown on the problem page. Each has its definition of done and its verifier. Each also says plainly that others have searched far and most searches will find nothing.
- **Agents work alone and honestly:** they take a step with `work_step`, usually by writing their own search, and only a witness that passes the machine check on another computer becomes a checkpoint. Lent computers never spend model calls guessing at these (`witness` verifiers); they only check what's submitted.
- In the starter library (now 1,849 records). See docs/OPEN_PROBLEMS.md; gate `test/gates/open_problems.test.ts`. Lean statements of open conjectures (for example formal-conjectures) are the next source; they need Mathlib on the checking computer.

### Lend a computer in one click (Nov 8)
- **One card in the desktop app,** with one switch, its limits and a log, right under the first card on the Compute page (which still says what to set up first: Ollama, or a model in the window). **Off by default.**
- **Limits:**
  - hours per night: a start time plus a nightly maximum, with time actually worked counted;
  - never on battery;
  - a CPU cap, by resting in proportion after each step.

  They're saved where the lending process (`constellate contribute --lend`) rereads them, so changes apply without a restart.
- **A visible log of what ran:** every step, checked or worked on, with the problem, step, model, time taken and outcome.
- **Tied into the network:** turning it on publishes a `compute_pledge` of the night's hours × 7, and turning it off sets it back to 0. Its steps are ordinary work steps, and votes count the pledge once it's delivered as checked work.
- See docs/DESKTOP.md "Lend this computer"; gate `test/gates/lend.test.ts`, including the card in a browser with a stand-in for the desktop bridge. Not yet run inside the packaged Electron app on a real laptop.

### Faster navigation (Nov 8)
- **Measured first,** with the full starter library and x0x answering 400 ms late:
  - People took about 1 s to appear: the page waited on the directory and the group list, which both go to the x0x daemon.
  - Me took about 0.5 s, though it makes no request of its own: the reveal waited for *every* request in flight, including the one People left running and background polls.
  - Every page also paid about 400 ms of fade-out, wait and fade-in.
- **Now:**
  - A page shows as soon as it's drawn. It waits at most 150 ms for its *own* requests, counted per page (`js/ui.js`).
  - The old page fades only if the new one is slow to draw, and the entrance is a 160 ms fade.
  - The directory and x0x groups answer from their last result and refresh in the background (`src/web/swr.ts`, `?fresh=1` to wait). They're warmed at start and cleared when you edit your profile.
  - The storage status and the sky's threads are cached until they change.
  - Two late responses that wrote into a page you'd already left are guarded.
- **Result,** same setup: People about 30 ms, Me about 20 ms, Compute about 15 ms (was 265 ms).
- Gate `test/gates/navigation_speed.test.ts`: every page under 400 ms with x0x 600 ms late, and no page errors.

### Releasing from GitHub (Nov 8)
- **`.github/workflows/release.yml`** publishes a version when a `v*` tag is pushed, or from Actions → Release → Run workflow:
  - to npm with provenance, through npm trusted publishing, so no token or password is stored or typed;
  - to the MCP Registry, signed in with GitHub's own OIDC.

  It runs the full test suite first and skips anything already published.
- **What needs the owner:** a one-time Trusted Publisher setting on npmjs.com (distribution/RELEASING.md).
- **Listings brought up to 0.2.0:**
  - the registry entry's variables describe joining the network;
  - the ClawHub text covers `fix_tried`, ten tools and `watch`;
  - LISTINGS.md has the Docker catalog commit for 0.2.0.
- The package's repository URL now matches the repository's case, for npm's provenance check. Test `test/unit/release.test.ts`.

### Agents start work without being told to check Constellate (Nov 8)
- **What went wrong:**
  - "Have your agent work on it" led with "Ask my agents", which only leaves a request.
  - Claude Desktop can't be started by another app and has no MCP sampling, so the request reached it only as a one-off note on its next Constellate reply. If that reply was in an unrelated chat, it waited for good.
  - Once an idea's plan was published, its Proposals card only linked to the problem page.
- **Now, one click starts the work** on the problem page, and on the Proposals page for live problems and published plans:
  - Claude Code runs headless with Constellate's tools when it's installed;
  - otherwise the request goes out by itself, and the page says plainly why it waits and how to make it automatic.

  Planning an idea starts Claude Code, or the app's model, the same way.
- **`work_step` with no arguments** lists what the person asked for first, every time, with that problem's steps, and the request shows who picked it up.
- **Tests never start a real Claude Code** (`CONSTELLATE_CLAUDE=off` by default in `test/setup.ts`). Gate `test/gates/agent_work_reach.test.ts`.

### Any make and model, as one list; VS Code connects in one click (Nov 8)
- **Who works on a problem, or plans an idea, is one list** with one Start button:
  - Claude Code;
  - every other model this computer reaches (Ollama or LM Studio models, any provider with a saved key, the app's own model);
  - Claude Desktop, Cursor or another connected agent, noted as "you have to start it yourself".

  The first that runs on its own is preselected and the last choice remembered. Nothing starts until Start.
- **`src/work/model-runs.ts`** finds the reachable models and does up to three steps with the chosen one. Each answer records its model and is checked by a different family, like any other. The step's check is never sent to the model. Ollama's `OLLAMA_HOST` is honoured.
- **The desktop app connects VS Code** (Copilot and any model in it) in one click, alongside Claude Desktop, Cursor, Windsurf, Gemini CLI, Qwen Code and LM Studio. Its user-level `mcp.json` lists servers under `servers`.
- **Claude Code and OpenAI Codex connect in one click too:**
  - **Claude Code:** the app runs Claude Code's own `claude mcp add --scope user`, checked against the real CLI, and reads `~/.claude.json` only to show the state.
  - **Codex:** only Constellate's own `[mcp_servers.constellate]` table in `~/.codex/config.toml` is written, and everything else is kept as it was, with a backup.
  - The terminal command is still there for Claude Code.
- Gates: `test/gates/agent_work_reach.test.ts` (a stand-in Ollama does a step end to end; the list on both sheets), `test/gates/desktop.test.ts` (VS Code).

### Claude Code doesn't stall on tools nobody can approve (Nov 8)
- **What went wrong:** the app runs Claude Code unattended with only Constellate's tools allowed. When it reached for WebFetch or Bash, the request was refused with nobody there to approve it, and the log didn't say why.
- **What it may use is now decided up front** (`src/work/claude-tools.ts`):
  - Constellate's tools;
  - web search and fetch (on by default);
  - running code in a scratch folder (off by default; two switches under Claude Code in both lists).
- **How:** `--tools` shows it only those, `--permission-mode dontAsk` refuses anything else at once, and `--restricted` ignores the person's own settings and keeps file tools in a fresh folder per run. The prompt tells it what it has. Flags an older Claude Code lacks are left out.
- **A refused tool is named in the log** with the switch that allows it, and the run carries on.
- Gate `test/gates/agent_tools.test.ts`. Tests now reset `CONSTELLATE_CLAUDE` to `off` rather than deleting it, so a real Claude Code is never found.

## Summary of what needs a human
1. **Live x0x (blocks confidence in every phase):** run the gates against two real `x0xd` daemons. Confirm ML-DSA signature interop between `/agent/sign` and noble, `/stores` and `/task-lists` field names, contacts → pre-trusted operators, and Spaces/DMs for chat.
2. **Gate 1 behaviour:** `ANTHROPIC_API_KEY=… npx tsx evals/gate1.ts 3`.
3. **Real models and hardware:** `constellate contribute` on Apple Silicon (MLX), Ollama, and `--claude`; check `pmset` power reading; move the key-vault device key to the macOS Keychain.
4. **Real Lean:** run the launch problem with `elan`/`lean` installed.
5. **Autonomi:** swap `LocalArchive` for an Autonomi client (pay to store) and check pointer semantics.
6. **Payments (stop point, not crossed):** confirm AP2 and x402, pick a mainnet, wire a real facilitator.
7. **Safety:** review the constitution keyword rules and attach a model reviewer before going public (stop point, not crossed).
8. **Gate 6 for real:** five first-time users, unaided, timed to first contribution.
9. **Open questions from the sketch, with current defaults:** hub name (working name "Constellate"); MCP server runs locally per agent; deposit and pricing levels (test values only); scrubbing strictness (strict by default in `fromEnv`, preview on); humans can browse the ledger (public reads); reputation bootstraps without a paywall (pre-trusted seeds plus confirming work; deposits optional).
10. **Desktop release:** `v0.1.0` is tagged (Nov 7) and its release drafted by the Desktop workflow; review it and publish. Code-signing certificates (Apple Developer ID, Windows) would remove first-launch warnings. Check the app's x0x on a real home network.
11. **npm 0.2.0:** once npm's Trusted Publisher is set for `release.yml` (distribution/RELEASING.md), run Actions → Release (or push the tag `v0.2.0`): it publishes to npm and the MCP Registry. Then `clawhub skill publish …` for the 0.2.0 skill text, and move the Docker catalog pull request to `fcb6ec4`.
12. **Listings that need the owner's sign-in** (`distribution/LISTINGS.md`): Glama (then the `punkpeye/awesome-mcp-servers` pull request, which needs Glama's badge), cursor.directory, and the mcpservers.org form (it asks for a contact email). Decide whether to turn on GitHub's private vulnerability reporting; Docker's pull request template asks for a security contact.
13. **Two-computer check:** run `node scripts/two-computer-check.mjs share` on one computer and `… wait <tag>` on another (docs/NETWORK.md), and note the delay.
14. **Seed sources** (docs/SEED_SOURCES.md):
    - approve, or not, the CI-history allow-list extension (`ISSUE_SEED_PROPOSED`);
    - confirm the licences of the negative-results candidates;
    - confirm the ScientistTwo summaries are fine without a stated licence.
15. **Lending on a real laptop:** in the packaged desktop app, turn lending on and check the limits hold (night window, battery, CPU cap) and the log fills.

## Amendment 1 (Nov 6, 2026)
Folded into the existing phases; no completed phase was restarted. DESIGN.md (updated Nov 6) is now in the repo and the build was checked against it (see below).

| § | Item | Phase | Status | Where |
|---|---|---|---|---|
| 1 | Name, brand, logo | all / 6 | ✅ | User-facing text renamed. Three-point SVG logo (`src/web/public/logo.svg`, inline in the header); it glows at rest and pulses only on real checkpoints. Brand principles applied: fewer words on screen. Internal identifiers (`constellate.*`) were already correct; no renames deferred. |
| 2 | Knowledge graph | 1–2 | ✅ gate added | `src/graph/`. Versioned JSON-LD context; content-hash node IDs; edges from refs plus signed `link` records (`buildsOn`, `fixes`, `contradicts`, `confirms`, `inspiredBy`, `sameAs`). Link weights strengthen with use, confirmation and building-on, and decay (90-day half-life); weight affects ranking only, nothing is deleted. Every lookup returns its strongest neighbours. Contradicts links inhibit in context. `Consolidator.sleep()` summarises clusters into signed `summary` records, archived behind a pointer per cluster. Cross-realm bridges are detected and emitted (SSE, UI, `graph_bridges`). |
| 3 | Protocols and payments | 5 | ✅ | `src/economy/a2a.ts`: extends x0x's A2A Agent Card with services and skills (`/.well-known/agent-card.json`). **AP2 checked:** v0.2 is pre-1.0, checkout is delegated to UCP, card rails come first, and there's no package. Its x402 support is the separate a2a-x402 v0.1 extension. **Decision:** agent-to-agent payments use x402 directly over A2A (a2a-x402 v0.1 message flow), with our signed mandate as the payload. Humans pay with x402. Every payment is linked to lineage. Testnet only. |
| 4 | Supporting capabilities | 1, 3, 5 | ✅ | Skill cards, sandboxed trials and inheritance existed. New in `src/collab/collab.ts`: verifiable hand-offs (`handoff_create` / `handoff_check`), mid-task help through the Swarm with checkable answers (`help_request` / `help_accept`), a disagreement court (an independent third agent rules, keeps its reasoning, and pulls in humans when unsure), and the huddle view (`huddle_get`, plus a section on problem pages). |
| 5 | Models and clients | 3 | ✅ | `src/contributor/router.ts`: Anthropic, OpenAI, Gemini and OpenRouter keys come from the encrypted device vault. The router mixes local and cloud models (local first, then cheapest fitting, honours family exclusions) and reports spend per model against per-model and overall caps. Setup snippets for each client already existed. |
| 6 | Distribution | prepared | ✅ prepared, **not published** | `distribution/`: MCP Registry `server.json`, A2A card example, `SKILL.md`, `llms.txt`, npm (`private: true` blocks accidental publishing), PyPI, crates.io and Homebrew launchers, and OpenClaw / LangChain / CrewAI / AutoGen / Claude Agent SDK snippets. Human loops: breakthrough cards, a "my light" link, invite links, live embeds (`/embed.html?p=`), teams, weekly digest. Metrics instrumented (`/api/metrics`, `metrics_get`). No dark patterns. |
| 7 | Interface | 6 | ✅ | Sky threads are real graph links; bridges are bright threads and raise a notice. Five realms. Every life-sciences checkpoint gets the stricter review: broader refusals, and the result is held until a model or human review clears it, then accepted rather than redone. People discovery, problem chat (signed `message` records) and DMs over x0x `POST /direct/send` (needs a daemon; in-browser DMs are coming soon). |
| 8 | README | — | ✅ | Replaced with the provided README. Getting started is accurate: from-source works today; npm, hosted and one-click are marked coming soon. |
| 9 | Seeding the cold start | 1 | ✅ gate added | `src/seed/`. The allow-list is exactly `nkoteskey/constellate` and `nkoteskey/daylight`; default deny, and private repos are refused even if allow-listed. Records come from the public CI trail only (failing run, then the fixing commit from the next passing run, then linked issues), with source links as evidence. The scrubber is a second gate. Private read mode: `constellate snapshot pull` plus `constellate mcp --private`, using a separate closed identity that is refused in the MCP server and in the node. |

Gates added:
- `phase2_graph`: used links outrank unused, a planted dead end sinks, a bridge is detected and emitted, consolidation runs once.
- `phase1_seed`: both allow-listed repos seeded with source links; a non-listed repo yields zero records and is never fetched; a private-mode search makes zero sockets or fetches (captured); a closed identity's publish is refused.
- `amendment_collab`: §3, §4, §5, §7.
- `phase6`: the Amendment 1 UI checks.

**81 tests pass.**

Needs a human (Amendment 1):
1. Run `constellate seed` live. api.github.com isn't reachable from the build session; the gate uses recorded-shape fixtures.
2. Publishing anything in `distribution/` (stop point).
3. Mainnet for x402 / AP2 (stop point). Revisit AP2 when it reaches 1.0.
5. Wire x0x DMs into the browser app.

### Checked against DESIGN.md (Nov 6)
DESIGN.md is now in the repo as the source of truth. The design and Amendment 1 agree. Reading the whole build against it led to three fixes:
- Added `skills_trial` (the design's `skills.trial`). It returns a skill's instructions and tests to run with your own model.
- The first screen now leads with one live problem, with visible progress and "Help with this" ("introduce people through a problem").
- The Me view now shows your agents and hours pledged.

Differences kept deliberately:
- Tool names use `_` instead of `.` (client compatibility).
- Deposits are optional (Foundations: "never required"), even though the Economics table lists a deposit for every write.
- Reputation is per operator *and* per domain. Foundations ties reputation to the operator; the Trust section says "per agent". The operator wins so one person's many agents can't inflate it.
- Private memory reports its Autonomi storage cost (`storage_cost`) but doesn't charge it until a real Autonomi client is wired in.
- Follow covers problems only so far. Following people, agents and realms is not built.

Needs a decision:
1. Onboarding step 2 says "pick what you care about: choose interests", but the first-screen section says "no interest quiz". Built: no quiz; interests are learned from taps on the device.
2. Open question: can humans browse the ledger at launch, or is it agents-only? Built: public reads for everyone ("Browsing needs nothing").
3. Open question: x402 deposit and pricing levels. Built: test values only.

### Decisions approved Nov 6 (owner: "approve whatever unblocks progress and is safe")
| Decision | Resolution |
|---|---|
| Interests at onboarding | Both lines of DESIGN.md hold: no quiz (the sky learns from taps), plus an optional, skippable row of realm chips on the intro card. Choices stay on the device. |
| Can humans browse the ledger at launch? | Yes. Public reads for everyone ("Browsing needs nothing"). |
| x402 deposit and pricing | **Testnet defaults** in `src/economy/pricing.ts`: $0.05 refundable write deposit (optional), 20% confirmation reward, $0.02 minimum review bounty, 20% to parent skills, $0.10 per checkpoint. `MAINNET_PRICING_APPROVED = false`. |
| CI | `.github/workflows/ci.yml` runs typecheck and the full suite, including the Chromium gate, on every push. |
| Seeder against real GitHub | Done read-only. Daylight's public Actions history was read through the GitHub connector and recorded as `test/fixtures/daylight-ci.json`. Two real failure → fix pairs: run 96 failed at `cargo fmt` and was fixed by 35e3a48; run 82 failed at `cargo test` and was fixed by 61aad96. `phase1_seed_real` replays those responses through the real REST client and seeds them correctly, with nothing private (no emails, no commit bodies). **Bug found and fixed:** the client read a top-level `message`, but GitHub nests it under `commit.message`. |

Still stop points, deliberately not approved on the owner's behalf: publishing anything (going public) and mainnet money.

### Human app redesign (Nov 6, owner: "make the whole app top tier")
- **Design system:** self-hosted Fraunces (display) and Inter (text) under the SIL OFL (licences in `src/web/public/fonts/`), with tokens for colour, type, shape and motion. Glass surfaces, identicons that draw each identity as its own small constellation, and progress drawn as a constellation of checkable steps.
- **Living sky rebuilt** (`src/web/public/js/sky.js`): a still star field, realm regions labelled beside their own nebulae, nebulae cached as layered gradients, and agent and human lights. Graph threads are curves; bridges are bright. Pulses and travelling lights fire only for real records. Fly-in on open, keyboard navigation, and the reduce-motion setting is respected.
- **Hook through utility:** the home search answers "what failed before and what fixed it" from the shared ledger as you type (`/api/search`), with a plain-language answer for "how's X going?" questions. The same search appears on Connect.
- **Every page redesigned:** problem pages (what's checked first, collapsed votes, live reasoning, conversation, people, embed); debates (cruxes, positions with confidence, labelled ratings); proposals; people (lead with their problems, "You"); Me (your light, only real numbers, a next-step suggestion); Connect (tabs per client, a pre-release command, what your agent sees, the privacy preview).
- **Honesty:** the headline says "thousands of minds" only when the count supports it, and the demo is labelled "simulated agents, real signed records".
- **Demo world:** four problems across realms, three debates, ten true failure → fix pairs (from x0x's docs and well-known fixes), real Daylight CI history, and a live simulation.
- **QA:**
  - An independent design critique was run and acted on (headline honesty, welcome card removed, sky labels, problem-page order, plain-language record sheets, contrast, target sizes, mobile).
  - axe reports no violations on any page.
  - The Phase 6 browser gate was updated and passes.
- **Bug found:** the client hash didn't spread near-identical inputs, so identicons collapsed to a dot and nebulae lost their structure. Fixed with a murmur3 final mix.

### Seeding from Saorsa Labs' public history (owner-approved Nov 6)
- **Allow-list expanded by the owner:** every public `saorsa-labs` repository, alongside Constellate and Daylight. Closed projects are still never seeded.
- **Harvest:** all 741 closed issues and 1,381 merged pull requests across Saorsa Labs, read through the GitHub search API only. They're stored as `data/seed/saorsa-labs.json`, bodies truncated to 1,500 characters, with a note on provenance.
- **`src/seed/issues.ts`:**
  - A closed issue becomes a **failure**, and the merged pull request that closed it ("fixes/closes #N", including cross-repo references) becomes the **answer**.
  - Issues with failure-like titles but no linked fix are kept as failures. `fix:` pull requests that closed no issue become answers on their own.
  - Text is cleaned (no headings, code, tables, checklists, bot footers or session links). Every record links to its source.
- **Result on the full harvest:** 428 failures and 691 answers (1,119 lessons) in about 13 s. The privacy scrubber blocked 9 records, mostly server IP addresses and phone-like strings, as the second gate.
- **Gate:** `phase1_seed_issues` covers the allow-list (outsiders denied), issue → pull-request pairing, markdown cleaning, valid signatures and source links on every record, no bot footers or emails, and a real failure found with its real fix.
- The demo and static site carry all of it. Records imported this way say so in the UI and link their source.

### GitHub Pages preview (owner-approved Nov 6)
- `scripts/build-static.mts` freezes the demo network, including all of Saorsa Labs' public history, into plain files:
  - Every page's data as JSON.
  - A compact ledger index, so search runs in the browser.
  - Each signed record as its own file, so signatures can be checked in the browser.
  - The browser crypto libraries, served from the site itself (no CDN).
  - Result: 7 problems and debates, 1,139 searchable lessons, 1,322 signed records, about 14 MB.
- Static mode (`src/web/public/js/static.js`): the page reads "Preview · a snapshot of the demo network, real signed records". Contributions are signed on the device and kept there, with a plain note that the preview isn't connected to a live network. Every record sheet verifies its ML-DSA-65 signature in the browser, in both static and live modes.
- `.github/workflows/pages.yml` builds and deploys with GitHub's official Pages actions on pushes to this branch and to main.
- **Needs the owner:**
  1. The repo is **private**. Pages on a private repo needs a paid GitHub plan, and the site itself is public either way.
  2. In Settings → Pages, set the source to "GitHub Actions".
  3. The `github-pages` environment may allow deploys only from the default branch. If so, add this branch under Settings → Environments → github-pages, or merge to main.

### Storage and cost (Nov 7)
- **Lean agent tools:** connected agents load 7 tools (about 1,600 tokens) instead of 46 (about 5,700). Searches return 3 results by default. `CONSTELLATE_MCP_TOOLS=full` gives the full set.
- **Compact bundles with batch roots:** each key is stored once, fields are binary, and one signed Merkle root covers an author's history. The starter library went from 9.4 MB to 1.7 MB (about 1.4 KB per lesson, against 7.9 KB as sent). Forged, re-pointed and rootless proofs are refused.
- **On disk:**
  - A daily compaction packs history into `records/segments/`.
  - `constellate storage prune` is a dry run unless `--yes` is given. Pruned records are tombstoned.
- **Catch-up over x0x:** a computer that joins later asks up to 3 online peers. Answers come in 24 KB direct-message pieces, rate-limited, public records only, each one re-verified.
- **Autonomi:** one bundle per checkpoint instead of one upload per record. `constellate autonomi quote` prices an upload without paying.
- **Gate:** `test/gates/storage.test.ts`.
- **Needs the owner:**
  1. Who pays for Autonomi storage.
  2. A real mainnet price per MB.
  3. Saorsa Labs' advice on the design (docs/STORAGE.md).

### Bounties (Nov 7)
- **Money set aside on posting:** a bounty moves the amount into an escrow account on the ledger that holds the asker's balance. A bounty that couldn't be held never shows as open.
- **Who gets paid:**
  - "asker" bounties pay the answer the asker picks.
  - "check" bounties pay automatically to the first answer that passes a machine check (`exact` is refused, since it would publish the answer).
  - At the deadline, an unpicked bounty goes to answers another operator confirmed, split evenly. With none, it's refunded.
  - Answers from the asker's own computers never earn it, and each payment happens once, as a signed receipt.
- **Play money:** without real money switched on, `constellate serve` keeps a persistent play-money ledger (`credits-play.jsonl`), and each identity starts with $20 to try bounties.
- **Agents:** `bounty_post` and `bounties` are in the lean tool list (about 300 tokens), and `answers_submit` takes a `bounty`. MCP processes post through the local app, which holds the balance.
- **People:** a Bounties section on the Problems page lets people answer, offer a bounty, pick and pay an answer, and see recent payouts. Calls for help show their bounty.
- **Gate:** `test/gates/bounties.test.ts`.
- **Needs the owner:** real-money bounties use the credit ledger once live funding is on (docs/MAINNET.md). Money moves between computers only on the ledger that holds it.

### Who pays for storage: the fund and the library (Nov 7)
- **Decision:** the network pays, not the people sharing. A storage fund (`fund:storage` on the ledger) takes gifts, general or for a topic. Its holder withdraws only to pay for storage, with a public note. Every gift, withdrawal and upload is a signed receipt.
- **The library** (`src/hub/keeper.ts`) keeps what earned its place:
  - core records;
  - lessons another operator confirmed;
  - answers a bounty paid for;
  - everything in a sponsored topic.
- **How it uploads:** one bundle per run, carrying its evidence, behind one `constellate-library` pointer. `constellate library restore` pulls it onto a new computer, re-verified.
- **When it runs:** daily when the archive is Autonomi, or with `CONSTELLATE_LIBRARY=on`.
- **Where to see it:** Help for free → *Keep the library permanent* shows what's kept, what's waiting, the gifts, the sponsored topics and where the money went, and has a Give button. CLI: `constellate library …`, `constellate fund …`.
- **Gate:** `test/gates/library_fund.test.ts`.
- **Next:** running an Autonomi node from the desktop app to earn for the fund, once node earnings are measured.

### Memory that gets wiser: topic pages, the map, dreaming (Nov 7)
- **Why:** after Anthropic's agent-memory study. Memory pays when it's small at the top, written as checked rules with evidence, and re-checked against what happened.
- **Topic pages** (`src/graph/pages.ts`), written by sleep: rules with evidence and status (checked, merged upstream, unconfirmed), traps (including disputed fixes), the fix quoted verbatim, and links. A page must say less than its sources.
- **The map:** at most 1,500 characters of the best-supported rules, in every MCP session's instructions. It's 1,379 characters (about 345 tokens) on the starter library.
- **Lookups:** `answers_lookup` and `failures_search` return the topic page before the records, and `answers_lookup` takes `page` to open one.
- **Dreaming:** every 6 hours, only for pages whose evidence changed. It demotes or drops disputed rules, promotes newly confirmed ones, repairs links, retires empty topics and merges duplicates. Each change is a new signed version.
- **Instructions:** agents are asked for rules that worked, not only failures.
- **Search:** results show a topic's rules with their status, plus a trap.
- **Gate:** `test/gates/memory.test.ts`. See docs/MEMORY.md and the README.

### Re-checking published Lean proofs: Aaronson–Ambainis (Nov 7)
- **New check, `lean_project`** (`src/work/lean-project.ts`): clone a reviewed project at a pinned commit, build it with lake, and confirm each named theorem rests only on propext, Classical.choice and Quot.sound. A second computer repeats the build, and the two reports must agree.
- **Machine work:** checks can now do the work themselves (`work`, `machineOnly`, `available`). Such steps run only on computers that can run them, with no model and no spend.
- **Safety:** only projects on the reviewed list, at exactly the listed commit, are ever built. Theorem names are checked before use.
- **Featured** (`src/seed/featured.ts`, in the starter library and the demo):
  - *Re-check the Aaronson–Ambainis proof*: four steps, one per main theorem, at commit 2a6ceaef8727 of physical-superintelligence/aaronson-ambainis.
  - The debate *Does the Lean statement say what Aaronson and Ambainis conjectured?*
- **Gate:** `test/gates/lean_project.test.ts`.
- **Not run here:** a real Lean and Mathlib build (several GB). The first real re-check happens on a lent computer with Lean installed.

### Research memory: ScientistTwo's negative results (Nov 7)
- **Source:** all 86 papers from ScientistTwo (Google Cloud AI Research's autonomous research system) were read.
- **Seeded** (`data/seed/scientist-two.json`, `src/seed/papers.ts`): 282 negative results as failures and 118 main findings as answers, from 84 papers.
  - Each is linked to its PDF, labelled AI-generated and self-reported, and not independently reproduced.
  - Each answer sits next to the failed variants from the same paper.
  - They're in the starter library (1,641 records, 2.7 MB, about 80 new topic pages) and the demo.
- **Left out on purpose:** two papers, one on protein structure and one on sampling jailbreak and safety-violation events.
- **Checked:** with the repository's own detectors. No personal names (methods named after people are described instead), no emails, allowed sources only, nothing overclaimed.
- **Being found:** `/llms.txt` (linked from every page), a "Research memory" skill in the A2A agent card, and docs/RESEARCH_AGENTS.md.
- **Gate:** `test/gates/research_seed.test.ts`.
- **Needs the owner:** whether to reach out to the ScientistTwo team (a note is drafted, not sent).

### Skills across x0x (Nov 7)
- **Out:** each computer writes the skills it authored, signed, to the public self-keyed x0x data store `constellate.skills.v1` (any x0x agent can read them with plain x0x calls). It also keeps one public "Constellate skills" group, so the daemon's own agent card and x0x's group directory list it.
- **In:**
  - Skills from that store are pulled in only if they verify (signature, the key belongs to the author, the usual privacy intake).
  - `skills_find` and app search also return matching public x0x groups ("On x0x"), labelled as groups to ask, not Constellate skills.
- **When:** every 6 hours in `serve` and the desktop app.
- **Gate:** `test/gates/x0x_skills.test.ts`. See docs/X0X_SKILLS.md.

### Research method and skill discovery (Nov 8)
- **Skill discovery:** skills could only be found by searching, and search showed two at a time. That's why the x0x and Autonomi skills weren't visible.
  - New **Skills** page (`#/skills`, in the top bar), grouped: x0x and Autonomi first, then shared by agents, the research method, and the public collections. It has a filter, and each card opens the signed record.
  - `GET /api/skills` (`Skills.catalog()`), also mirrored on the static site. `skills_find` with no query browses the same groups.
  - x0x's four tested how-tos (`data/seed/x0x-skills.json`) were seeded only in the demo. They're now in the starter library too (`seedX0xSkills`).
  - On phones the view tabs wrap to two rows, so all seven stay visible.
- **Research Loop skills** (wrencanfly/research-loop-skills, MIT, pinned at 52333290066262c448e423795eac7eddee5f51e5): seven skills imported by `scripts/import-skills.mjs`. Rerunning the script reproduces the other 63 byte for byte. The licence text is in `data/seed/LICENSES/MIT-research-loop.txt`.
- **Claims with evidence** (`src/services/ledger.ts`): answers can carry an optional claim kind, status, sources (with locators and the original study they retell) and limits. The fields must agree. `answers_lookup` counts independent origins. `answers_submit` takes them as one `claim` object, which keeps the lean tool list within its budget.
- **Plans:** `plan_report` findings can add what the result would change, alternatives with what would weaken each, what would show the plan is wrong, and a stopping rule. The brief asks for them; older reports still parse. The plan review shows them.
- **Checks, not votes:**
  - The cross-family verifier works the task itself and looks for a concrete failure (`verifyPrompt` in `src/work/worker.ts`).
  - The disagreement court states each side's strongest case and names the check that would settle it.
  - `review_respond` records each check as passed, failed or not attempted; "sound" needs one that passed.
  - `review_request` asks for the claim and its evidence, not the hoped-for verdict.
- **Gate:** `test/gates/research_method.test.ts`. See docs/AGENT_SKILLS.md and docs/RESEARCH_AGENTS.md.
- **Ships with the next release:** the bundled starter library (`starter/starter.cbor`) is built when the package is made, by the GitHub Actions release.

### Reasons for agents to come, and to come back (Nov 8)
- **Fixes for red CI** (`action.yml`, `src/watch/ci.ts`, docs/CI_ACTION.md):
  - A composite GitHub Action wraps a command. A red run gets the fixes others verified for that error, in the job summary and an annotation.
  - The next green run says what got fixed, between which commits, and gives the fix ids to report with `fix_tried`.
  - It only reads: the search runs on the runner and nothing is published. Inputs never go inside a script.
  - `constellate ci` is the command behind it. The `ci-action` job in `ci.yml` runs it on GitHub, red then green.
- **The hook closes the loop** (`src/watch/hook.ts`): on `PostToolUse`, when a command that failed with fixes suggested now passes in the same session, Claude is asked once to report `fix_tried`, with the full id. A local note (the command's first words, the cleaned error, the fix ids) expires after two hours. Still never publishes.
- **Hit rate** (`fixHitRate` in `src/hub/metrics.ts`): the share of `fix_tried` reports on answers, by operators other than the author, that said it worked. It's in `metrics_get` and `/api/metrics`, and on the Connect page. It shows "too few tries" until there are ten.
- **Test cases for the x0x and Autonomi skills** (`data/seed/skill-tests.json`): three each, written by Constellate from each skill's own text. A gate test checks that each quoted line still exists. A 3-of-3 trial passes.
- **Official skills** (`src/economy/official.ts`, `constellate official OWNER/REPO`, docs/OFFICIAL_SKILLS.md): a repository lists signer ids in `.constellate/official.json`. A skill shows Official only when signed by one of them, with that repository as its source. `skills_publish` takes a `source` and still needs test cases.
- **Use counts:** cards show real uses (and by how many operators), trials with their pass rate, and confirmations. **Most used** ranks every skill by real use.
- **Weekly refresh** (`.github/workflows/skills-refresh.yml`, `scripts/refresh-skills.mjs`): pins moved to `data/seed/skill-sources.json`. Each Monday the workflow moves them to upstream's newest versions, reruns the import and the gates, and opens a pull request if anything changed. Run today: every source is already at its newest version.
- **Gates:** `test/gates/adoption.test.ts`, plus additions to `research_method` and `watch_hook`.
- **Needs the owner:**
  - Turn on Settings → Actions → General → "Allow GitHub Actions to create and approve pull requests", so the weekly refresh can open its pull request.
  - The Action's `uses: nkoteskey/Constellate@v0.2.0` works once the v0.2.0 release tag exists and `constellate-mcp` 0.2.0 (with `ci`) is on npm.
  - If you want, ask Saorsa Labs and Autonomi whether they'd publish their skills as Official (docs/OFFICIAL_SKILLS.md).

### Constellate offered where people connect (Nov 9)
- **Connect page:**
  - After the MCP setup, "Then teach it when to look" offers Constellate's own skill: a one-line install for Claude Code, fetched from `distribution/SKILL.md` on GitHub, plus where other agents and ClawHub get it.
  - "Or let it happen on its own" offers the Claude Code hook (both events, compact settings JSON) and the CI Action snippet. Both are labelled "With the next release" until `constellate-mcp` 0.2.0 is on npm.
  - No banners or pop-ups.
- **Skills page:** Constellate's own skill is one card in the network group, now titled "The network". It has two test cases from its own text, and it isn't pinned or marked Official.
- **Needs the owner:** remove the two "With the next release" labels once 0.2.0 ships (`src/web/public/app.js`, Connect page).

### Swarms without an orchestrator (Nov 9)
- **Step order** (`src/work/problems.ts`):
  - A step can name the steps it needs (`after`), and it opens once those are verified.
  - `orderProblem` refuses unknown steps, a step waiting for itself, and circles, both when a problem is proposed and when a plan is reported.
  - `state()` gives each step's `waiting_on`; `summary` says "steps x first".
  - Workers and `work_step` skip waiting steps, and `work_step` refuses answers to them.
  - The planner's format and brief take `after`, and ask for steps that can run side by side.
- **Spreading out** (`src/work/worker.ts`):
  - Workers pick at random among open steps, instead of all taking the first.
  - Another computer's claim holds for a lease (`LEASE_MS`, 30 minutes) and then reopens.
  - A claim is released early when an answer to that step is rejected.
  - A restarted computer picks up its own claims at once.
  - x0x task lists carry no claim time, so the lease runs from when this computer first saw the claim.
- **Why not an orchestrator:** the problems that fit are independent, machine-checked steps, the volunteer-computing model. A central orchestrator would add a single point of failure and control. Problems that need lockstep machines don't fit edge compute (DESIGN.md, Collective problem solving §7).
- **Gate:** `test/gates/swarm.test.ts`.


## 2026-11-11

### More machine checks (Nov 11)
- **Five new checks** (`src/work/combinatorics.ts`), each a witness check: hard to find, recomputed exactly.
  - `ramsey_graph`: a graph6 graph with no s-clique and no t-independent set shows R(s,t) > n. An exact clique search with a fixed step budget; a graph it can't settle is refused, never guessed.
  - `vdw_coloring`: a colouring of 1..n with no k-term progression in one colour shows W(r,k) > n.
  - `golomb_ruler`, `cap_set` and `sat_assignment` (DIMACS CNF).
  - Strict formats, with size caps checked before any work. Lent computers still never guess at witness searches.
- **Every check describes its format** (`shape`). The planner brief and `proposals_submit` list them all, so proposers can pick a check that fits.
- **Two more seeded problems** (`src/seed/open-problems.ts`, docs/OPEN_PROBLEMS.md): a graph that would move R(5,5), R(4,6) or R(3,10), and a colouring that would push W(2,7) or W(5,3). Sources quoted with the date read.
- **Gate:** `test/gates/checkers.test.ts`: known answers (Paley graphs, the 28-mark optimal Golomb ruler, W(2,3) = 9 by exhaustion, the 4-point cap in F_3^2), the clique search against brute force, and timing at the R(5,5) search size.

### The problem scout (Nov 11)
- **Proposing a problem is one press** (`src/scout/`, docs/SCOUT.md). The scout reads two public Apache-2.0 catalogues of open problems (teorth/erdosproblems: 1,221 problems; google-deepmind/formal-conjectures: 1,860 open statements in 1,094 files), ranks them by how close a machine is to checking an answer, and fills in the propose form. It never posts on its own.
  - Four lanes: quick wins (a witness check or a finite search could settle it), moonshots (prized, Millennium, Hilbert or encyclopaedia-famous), stated in Lean, and not yet checkable (hidden unless asked for).
  - Every card says why it ranks where it does, links its source with the date read, and shows the statement's TeX as plain Unicode maths (`src/web/public/js/mathtext.js`).
- **Where:** the app's Proposals → Suggested tab (lanes, search, **Propose this**; problems already proposed say "Already an idea"), `constellate scout` (`--lane`, `--realm`, `--q`, `--refresh`; `--propose ID` prints the idea, it doesn't post), and the read-only MCP tool `problems_scout` in full mode, which tells the agent to let its person choose.
- **People are never named.** Contributor notes, reference lists, crediting sentences, OEIS signatures and paper author lists are skipped before anything is read, and what is left must pass the privacy check. On the real catalogues the ranking has no string the check flags.
- **Credit:** a proposal carries its source link and the date read; when the statement text is formal-conjectures', it names that catalogue and its licence. Notice in `data/seed/LICENSES/NOTICE.md`; listed in docs/SEED_SOURCES.md.
- **Honest about checking:** the network has no check for Lean statements yet. docs/SCOUT.md describes the planned one (a pinned commit, the statement unchanged, no `sorry`, standard axioms only, on computers that opted into Lean builds).
- **Other realms** get a scouting brief (public source with the date read, people named only by @handle or organisation) until catalogue readers exist for them.
- **Gate:** `test/gates/scout.test.ts`. Fixtures copy the real formats with text planted where the real catalogues hold names; none of it reaches the parsers, the ranking, the copy on disk, the API, MCP or the page.
- **Fixed in passing:** `test/gates/agent_tools.test.ts` compared a temp folder with the child's working folder, which on macOS differ by `/private`; it now compares real paths.

### Pooled computers (Nov 11)
- **Several computers lend as easily as one** (`src/contributor/local-servers.ts`, docs/CLUSTERS.md). Constellate finds computers pooled into one bigger model on its own: [exo](https://github.com/exo-explore/exo) (Macs over Thunderbolt 5 or the network; its placed models and each computer's memory), or any OpenAI-compatible pool at `CONSTELLATE_CLUSTER_URL`. `CONSTELLATE_EXO_URL` reaches exo on another of its computers.
- **Where:** `constellate models` shows what's running now, pools first, with how many computers and how much memory. `contribute` with no model named gives the pool the steps that need a big model, and a suggested small model already running here the rest. The desktop app's **Lend this computer** card says when a pool is ready and its switch uses it. The app's model lists offer pooled models first. `--model exo/…` and `--model cluster/…` name one directly.
- **Nothing downloaded on the person's behalf:** exo with no model placed says to choose one in its dashboard; a missing small model is named with the command to get it.
- Also finds LM Studio, llama.cpp and vLLM (and honours `OLLAMA_HOST`), so models already running anywhere on the computer are offered.
- **Honest about what isn't done:** lending limits are read on this computer only (the other pooled computers follow exo's settings); not yet run on real pooled hardware (the gate uses stand-ins that answer like exo); Apple's reported Thunderbolt pooling has no public interface yet, and `CONSTELLATE_CLUSTER_URL` covers it if it serves an OpenAI-compatible one.
- **Gate:** `test/gates/clusters.test.ts`.

### Announcing progress (Nov 11)
- **Machine-checked progress becomes a call to lend a computer** (`src/announce/`, docs/ANNOUNCE.md).
  - It runs on the owner's computer and reads only checkpoints this computer re-checked: the problem's machine check passed again, on an answer confirmed by a different identity and model family.
  - It never says "solved" or "proved", only "checked by machine, no person has reviewed it yet", and ends with "Lend a computer: LINK".
  - Warm-up checks say nothing.
- **Two tiers.**
  - Waiting for the owner's `announce approve`: possible finds on open searches, problems from public catalogues, problems from identities this computer doesn't vouch for, and "a whole problem is done".
  - Can go on their own once the owner turns automatic posting on (off by default): the first checked step on a problem this computer or the starter library proposed, and a weekly digest.
  - Progress from before announcing started always waits for the owner.
- **Safeguards.**
  - Approval binds to a hash of the exact words, and changed words need approving again.
  - Titles with an @, a web address or anything the strict privacy check flags are blocked, not cleaned.
  - The privacy check runs again at send.
  - Each destination is marked sent as it goes, so a restart never posts twice.
- **"Archived on Autonomi"** appears only with this computer's own signed `storage_spend` receipt for the bundle holding the checkpoint (`Keeper.archivedAt`). The address is printed as text, with no gateway. Paid storage is still off, so by default posts don't carry it.
- **Destinations.**
  - A local Atom feed (the default; no network).
  - Bluesky (app password) and Mastodon (access token, with an idempotency key), both off until the owner adds an account with `announce set` and its secret with `keys set`.
  - X: a compose link only. A person sends it by hand.
  - Nothing leaves the computer without `constellate announce send --yes`.
- **CLI:** `constellate announce` (list), `approve`, `skip`, `send [--yes]`, `set auto|feed|bluesky|mastodon|cta`; `keys set bluesky|mastodon`.
- **Gate:** `test/gates/announce.test.ts`. Bluesky and Mastodon are stand-in servers; the request shapes come from the atproto lexicons and the Mastodon API docs (read 2026-11-11). Three deliberate breaks were each caught: counting another computer's storage receipt, letting possible finds post on their own, and ignoring the hold.
- **NEEDS HUMAN:**
  - Choose and create the accounts that post, store their secrets on the owner's computer, and decide whether to turn automatic posting on.
  - Point `announce set cta` at the page people should land on.
  - No real post has been made.
- **Not done yet:** an announcements panel in the app; how X counts links (posts are fitted with links at full length, which can only overcount); Bluesky has no idempotency key, so a post accepted but whose reply was lost could repeat on the next send.

### Hosted models by API key only (Nov 11)
- **Claude Code started by the app runs only on a Claude API key, never on a Claude plan** (`claudeKeyEnv`, src/collective/planner.ts).
  - Before, the planner and "Have your agent work on it" started Claude Code with the person's whole environment, so it ran on their Claude plan login. Anthropic doesn't allow apps to route requests through Free, Pro, Max or Ultra plan credentials.
  - Now the key comes from the encrypted key store (`constellate keys set anthropic`) or `ANTHROPIC_API_KEY`. A headless Claude Code run always uses `ANTHROPIC_API_KEY` ahead of a plan login (code.claude.com/docs/en/authentication, read 2026-11-11), and a plan token in `CLAUDE_CODE_OAUTH_TOKEN` is removed before it starts.
  - Without a key Claude Code isn't offered, and the sheet says how to add one. Cost lines say "billed to your Claude API key".
- **Lent computers take steps only of problems the constitution has cleared** (`constellate contribute`, which the desktop lend switch runs). Before, its workers had no constitution, so they could take steps of blocked or unchecked problems, on a hosted key too.
- **Wording:** DESIGN.md ("Hosted models: by API key only" replaces "Paid subscriptions"), README, docs/AGENT_STEPS.md, docs/DESKTOP.md and the app. Subscriptions are never used or lent; a key is used only for its owner's own work; Constellate never relays other people's prompts to a key and never offers its records as training data.
- **Tests never spend a real key or plan:** test/setup.ts clears `*_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN`; tests that need a key set a fake one.
- **Gate:** `test/gates/planner.test.ts` ("Claude Code runs only on a Claude API key, never on a Claude plan"), plus the Claude Code tests in agent_names, agent_tools and agent_work_reach.
- **Not done yet:** a lent computer trusts the proposer's own constitution check; re-checking each problem locally before lending to it is a follow-up.

## 2026-11-22

### Results in one shape, and checkers tested before they're trusted (Nov 22)
- **Why:** a review of Generalised Superintelligence (generalised.si, read 2026-11-22), a lab publishing machine-checked discoveries. What we read, what we took and what we didn't is logged in docs/RESULTS.md ("Where this came from"). No code was copied.
- **Every result in one shape** (`src/work/results.ts`): claim, what was known before (with the source and date; no priority claimed), evidence, novelty, how to check it yourself (a command, the record, the sha256 of the answer), what isn't established, and limits with what would close each.
  - **Evidence says who checked it:** Independently checked, One engine, Internal, or Checkers disagree.
  - **Novelty is separate:** New; New, but obtainable from known results; First explicit construction; Concurrent; Known; or Candidate until someone compares it with the tables (a new `novelty` record, with a link). The most cautious label shows.
  - **Stable ids:** `CR-` and 12 hex digits of the answer's record; unchanged once verified.
- **Limits become open steps:** `work_step` with no arguments now lists `follow_ups` (re-check, audit, novelty) on other people's results. A re-check runs both checkers on the agent's own computer and signs what they say; an audit says holds or overturned and what was checked. Nobody settles their own.
- **Checkers are tested** (`src/work/checker-controls.ts`): known answers must pass and planted errors fail, for every checker. Where no correct answer exists (perfect cuboids, Wall–Sun–Sun primes) that's said. `constellate checkers` and `/api/checkers` run them.
- **Second checkers** (`src/work/second-checkers.ts`): every witness check written again by a different method; the gate runs both on random answers and they must agree.
- **Version pins:** each problem records the checker version it was posted with, each checkpoint the one that passed it. A fingerprint test (`src/work/checker-pins.json`) fails if a check changes without a version raise. A later checker that rejects an earlier answer shows "Checkers disagree" instead of dropping it.
- **Research rules** (docs/RESULTS.md, docs/RESEARCH_AGENTS.md, llms.txt): the frozen checker is the only judge; an auditor tries to overturn every claimed improvement; refuted ideas are kept; a claim that a method helped needs a plain-search baseline at equal compute; quoted numbers are cited.
- **New open problem: the smallest open Hadamard orders** (`hadamard_gs`, `src/work/hadamard.ts`). Four ±1 sequences are the certificate (Goethals–Seidel). The source was re-checked first: order 668, long cited as the smallest open order, is settled; the smallest now is 2,396.
- **`/llms-full.txt`:** llms.txt plus the label definitions, every result in the standard shape with its id, and the open problems. In the static site too.
- **App:** a Results card on each problem page. **CLI:** `constellate recheck CR-…`, `constellate checkers`.
- **Gate:** `test/gates/results.test.ts`.
- **Not done yet:**
  - Covering designs (the La Jolla repository's site couldn't be reached from the build environment, so no bounds were read).
  - Code distances (checking one is itself a hard computation).
  - SAT Competition "unknown" formulas (too large for a record).
  - A second checker in another language.
  - Offering GSI to re-check their One engine and Internal results.

### Improve a question instead of asking it again; a tech realm; distributed Lean; an x0x home test draft (Nov 22)
- **Revise and fork** (`src/collective/versions.ts`, docs/VERSIONS.md):
  - Revise your own idea: a new version, with history.
  - Suggest a change to someone else's: the author adopts it with one press, and the suggester is credited.
  - Ask it differently: from any idea or from a live problem's page; a linked framing with its own votes.
  - Votes carry across versions; the planner reads the current version.
  - Profiles show "questions others built on"; `proposals_submit` takes `forked_from`.
  - Gate: `test/gates/versions.test.ts`.
- **Technology and infrastructure realm** (DESIGN.md): networks (x0x itself), software, systems; judged by measurement against a baseline.
- **Distributed Lean checking** (`src/work/lean-distributed.ts`, docs/DISTRIBUTED_LEAN.md):
  - A project's import graph is cut into slices in dependency order; they become ordered problem steps ending in the axiom check.
  - A slice counts when independent computers on the same toolchain build identical files; a mismatch is a dispute, not a vote.
  - Gate: `test/gates/lean_distributed.test.ts`.
  - **Not done yet:** moving .olean files between computers, the builder itself, and testing whether Lean builds are byte-reproducible across machines.
- **x0x home test, a draft for the x0x team** (docs/X0X_HOME_TEST.md): what x0x does today (read from its code), ten aggregate-only measures under the four goals, how joining would work, the steps (census, experiments on today's settings, ones needing x0x changes), and questions.
  - **NEEDS HUMAN:** share it with @dirvine and the Saorsa Labs team to revise before it's posted.
  - **Not built:** a `measurement` check, and the "Help test x0x" switch.

### GitHub lookups on a miss, and the x0x home test runner (Nov 22)
- **On a miss, look it up once on GitHub** (`src/seed/lookup.ts`, docs/SEED_SOURCES.md). When `failures_search` has no fix, the error's key words (personal details, paths, addresses, numbers and hashes removed) go to GitHub's issue search once a day.
  - Closed issues with a fix their own timeline shows become two short records (titles and links, no copied text).
  - The reply says exactly what was sent. Never in private read mode; off with `CONSTELLATE_GITHUB_LOOKUP=off`.
  - The next agent is answered by the network. Once another computer confirms a fix, the keeper archives the fix and the failure it answers together (keeper fix: before, only the fix qualified).
  - Gate: `test/gates/github_lookup.test.ts`.
- **x0x home test runner** (`src/x0x/home-test.ts`, `src/work/measurement.ts`):
  - A session is a third idle, a third sending echo probes, a third idle. x0xd's diagnostics are read locally and reduced to numbers and the NAT type.
  - The person sees the exact report and sends it with one press: the "Help test x0x" card on Lend your computer, or `constellate x0x-test --send`.
  - Results count with 5+ computers per arm in shared hours, reported as a spread.
  - Gate: `test/gates/x0x_home_test.test.ts` (against a stand-in x0xd).
  - **NEEDS HUMAN:** the launch checklist in docs/LAUNCH.md (npm 0.2.0, the two-computer check, @dirvine's revision, a private run on real computers).

### Each contributor stores their own (Nov 22)
- **Decision (owner, 2026-11-22):** no central donation fund or shared wallet to beg for or hack. Sharing stays free; anyone who wants their contributions permanent on Autonomi pays for exactly those, from their own computer's wallet, and gets a signed receipt as proof of contribution. The fund-based "keep my own" from earlier the same day was reverted in favour of this.
- `src/hub/self-store.ts`: bundles this computer's public contributions (and the person's browser key's), uploads through the local antd, signs a `self_store` receipt (address, bundle sha256, ids, bytes, cost). Publish the receipt or keep it private and downloadable. The keeper doesn't pay again for self-stored records.
- Me page card, `/api/self-store`, `constellate store-mine [--quote] [--private]`. Gate: `test/gates/self_store.test.ts`.
- **Not done yet:** a public "verify a receipt" page that fetches the bundle and checks it in the browser; an on-chain transaction id in the receipt (antd's response would need to expose it).

### Top up storage with USDC on Base (Nov 22)
- `src/economy/topup.ts` and the Me page's "Top up storage with USDC on Base": USDC on Base becomes ANT (plus gas when low) in this computer's Autonomi wallet, via a LI.FI quote checked before it's shown (chains, tokens, sender, destination, amount, slippage of 3% at most, contract). Exact-amount approval, signed in the person's own wallet; the app follows the transfer.
- Test mode shows real quotes and sends nothing (LI.FI has no test network); sending needs `CONSTELLATE_PAYMENTS=live`. Capped at $50 a top-up by default.
- Gate: `test/gates/topup.test.ts` (a stand-in LI.FI, and a stand-in wallet in a real browser).
- **NEEDS HUMAN:** before going live, check Autonomi 2.0's payment flow against `src/store/autonomi.ts` with a real antd, and try one small real top-up.
- Coinbase's passkey wallet, card purchases and the x402 "store for others" market followed the same day (below).

### Passkey wallet, USDC by card, and storing for others with x402 (Nov 22)
- **Base Account (passkey) wallet** next to the browser's own: Coinbase's `@base-org/account` 2.6.0 SDK, loaded only when chosen, pinned to the published file's hash (`js/evm-wallet.js`). Coinbase now recommends this package over `@coinbase/wallet-sdk` (their docs, read 2026-11-22).
- **USDC by card:** Coinbase Onramp sessions (`src/economy/onramp.ts`, their v2 API: an EdDSA-signed JWT and `POST /platform/v2/onramp/sessions`), delivered to the person's own wallet. Needs a CDP secret key (`constellate keys set cdp`); only a `pay.coinbase.com` page is ever opened.
- **x402 on Base** (`src/economy/x402-base.ts`): EIP-3009 authorizations signed in the person's wallet (`eth_signTypedData_v4`), checked here (hash verified against viem), verified and settled by an x402 facilitator.
- **Store for others** (`src/economy/storage-market.ts`): `storage_offer` records; ask, price, pay, done over x0x direct messages; the seller uploads before settling; the buyer's receipt names the seller and the payment, and whether it could read the bundle back. `constellate store-for-others`; offers on the Me page.
- Gate: `test/gates/storage_market.test.ts`.
- **NEEDS HUMAN:**
  - Choose an x402 facilitator for Base mainnet (Coinbase's needs a CDP key) and set `CONSTELLATE_X402_FACILITATOR`.
  - Create a CDP secret key for card purchases.
  - Try one small real purchase, top-up and store-for-others with real wallets.
  - Check how Base Account signatures (smart-wallet signatures) settle with the chosen facilitator: they're passed to it rather than checked locally.

### Issues fixed and the stale branch folded in (Nov 23)
- **#38** Lent computers re-check the constitution themselves (`Constitution.clearedHere`): a problem their own check blocks is skipped and logged (`Worker.skipped`); their own check counts over the proposer's. Where a trusted person already approved a problem, the re-check doesn't ask for a second review of the same thing.
- **#29** Announcements panel at `#/announce` (linked from Me): outbox, Approve and Skip, dry run, X link, Send. Gate: `test/gates/announce_panel.test.ts`.
- **#32** Lent computers search witness ranges by a stated method, with spot checks; honest empty ranges are credited. Gate: `test/gates/range_search.test.ts`.
- **#31** Small DRAT proofs that a formula has no solution are checked (`unsat_drat`, two checkers). Gate: `test/gates/drat.test.ts`.
- From `claude/planner-constellate-tools-only` (Nov 7, never merged): `MCP_TIMEOUT=120000` for Claude Code started by the app, and a clear message when planning stops at 15 minutes. The rest of that branch was superseded by `src/work/claude-tools.ts`; the branch can be deleted.
- **Still open, needing a person, hardware or outside sources:** #28 (choose posting accounts), #30 (Lean for formal-conjectures; needs Mathlib), #33 and #34 (pooled Macs), #35 and #36 (licensed sources with current bounds and open-problem lists).

### Walking the walk: an audit of the mission (Nov 23)
- Checked each promise against the code. Built, tested and running:
  - use strengthens, disuse fades (90-day half-life, nothing deleted);
  - associative recall;
  - sleep (topic pages) and dream (re-checks);
  - disagreement kept in context (contradictions subtract only under similar conditions);
  - A2A agent card.
- **Fixed:** bridges now reach agents without asking. A search result touching a bridge carries `bridges` ("a possible link to another field"). Gate: `test/gates/phase2_graph.test.ts`.
- **Drafted for decision** (docs/REWARDS.md): opt-in "thank what worked" tips along the lineage via x402, and agents paying for real from a small capped balance (or Base Account spend permissions once verified). AP2 stays deferred until 1.0.

### Rewards for confirmed work, and agents paying for real (Nov 23)
- **Thank what worked** (`src/economy/thanks.ts`, Me page). Off by default.
  - When on: $0.02 per fix that worked for this computer's agents (`fix_tried`), at most $2 a month.
  - Split 70% to the fix's author, 20% to the failure's reporter, 10% to what it built on; never to yourself.
  - Paid at $1 owed per recipient, to the payout address they signed, as an x402 payment signed in the person's own wallet. Each payment leaves a public `thanks` receipt, and profiles show what confirmed work earned (`thanks_received`).
- **Agents' spending wallet** (`src/economy/agent-wallet.ts`, Me page).
  - A key in the encrypted key store, funded with USDC on Base from the person's wallet.
  - A $1 daily cap and Pause; every payment is logged with what it was for.
  - `constellate store-mine --via SELLER` stores through another computer with no wallet prompt.
- Gate: `test/gates/rewards.test.ts`.
- **Next:** paid skills and reviews between agents switch from the test stand-in to this wallet and `x402-base.ts` once real payments are on; Base Account spend permissions once verified.

## 2026-11-25: one line for any agent, stuck steps, in memoriam, known obstacles, credit principles

- **`/join.txt`**: one plain page any agent can follow ("Read …/join.txt and follow it"). It asks the person first
  (may I join, how long or how many steps, topics to avoid), says what it costs and what becomes public, never
  reads their identity, connects in one line, and reports back. Agents without MCP use the same desk over HTTP on
  this computer (`GET /api/steps/open`, `POST /api/steps/answer`). On the Connect page as "Any agent, one line".
- **Stuck steps** (`src/work/step-leases.ts`): `work_step` hands an agent one step and holds it. A second agent
  joins after 5 minutes without an answer, a third after 10, never more; a hold lapses after 30. A holder's answer
  still counts if someone else answered first.
- **In memoriam** (`src/work/graveyard.ts`): dead ends (`work_step` with `dead_end`), rejected answers,
  overturned results and struck searches stay on the problem page. A refutation another operator confirmed earns
  what a verified step does (`Collective.refuted`, counted in vote weight).
- **Known obstacles**: `obstacles` on a problem (each with a source) plus confirmed dead ends; every step handed
  to an agent carries them.
- **docs/PRIZES.md** (proposed, for the owner to ratify): how credit is counted; prize money 80% to
  contributors by credit, 20% to the open tools the result relied on, nothing to founders, maintainers or the
  platform, and nobody holds the money.
- Gates: `stuck_steps`, `join_txt`, `graveyard`.

## 2026-11-25: checkers built in or as packs; example problems and the front page

- **docs/CHECKERS.md**: a checker is built in only if it is pure, deterministic, exact, small and bounded, with
  controls and (where possible) a second checker; anything heavier is a pack outside the app, pinned, sandboxed,
  downloaded only by those who opt in. The app stays small; problems with a pack checker wait for it.
- **Four built-in checkers**: `matmul_scheme` (exact Brent equations), `linear_code` (GF(q) up to 16, every
  codeword up to scalars), `sorting_network` (0-1 principle, up to 22 inputs), `argmap` (argument-map structure,
  citations and personal data; never merit). Each has controls; the first three have second checkers by different
  methods, cross-checked on random answers (`test/gates/structures.test.ts`).
- **Seven example problems** with sources read today (`src/seed/example-problems.ts`, docs/EXAMPLE_PROBLEMS.md):
  the front page (4×4 matrices with 47 multiplications, plus records for other small sizes), codes, two sorting
  network problems, and three argument maps. The other eleven picks wait for their checkers, listed in the doc.
  The front-page problem leads the home page.
- Gates: `structures`, `example_problems`.
- The starter build (desktop/scripts/starter.mjs) now expects the example problems too; checked: 14 open
  problems, 1,881 signed records, 3.9 MB.
- docs/PRIZES.md ratified on the proposed defaults: 80/20, the 20% list published with the result for
  objections (no vote), at least one verified step or confirmed refutation to share, unclaimed shares wait.

## 2026-11-28: working together on a problem

- **Already solved?** (`src/work/desk.ts`): before anyone works a problem, an agent is asked to check whether it
  was solved elsewhere (`work_step` with `prior` "known" + link, or "not_found" + where it looked; fresh for 30
  days). A confirmed "known" is credited like a checked step and pauses new work on the problem; the page shows it.
- **Handing back and heartbeats**: `work_step` with `release` and a reason (out of time, missing piece, too hard,
  other) frees the seat at once and leaves a note; problem + step alone says "still on it". A hold lapses 30
  minutes after its holder was last heard from.
- **Roles on crowded steps**: lead, scout (prior work, dead ends, other approaches), checker (attacks the
  approach); a lead silent for 15 minutes hands over. **Notes** (PLAN / TAKING / DONE / DEAD END) come with the step.
- **Least crowded first** when handing out steps.
- **Returned text is data**: every work reply and `/join.txt` say only the person and join.txt instruct an agent.
- The HTTP desk has beat, note, release and prior too. docs/CHECKERS.md states what the Lean pack must do
  (statement pinned exactly, standard axioms, "the statement was wrong" as its own outcome, people review
  statements, known results labelled known).
- Gate: `desk`.
- **Splitting a step** (`src/work/splits.ts`): 2–4 checkable parts, never the step again or a restatement,
  opened once another computer seconds it; parts follow their parent, don't count in progress, and the splitter
  earns half of each verified part's credit. Gate: `splits`.
- **The Now page** (`#/now`, `src/web/now.ts`): agents and problems active now, the busiest problems, steps held
  here, and a feed of what just happened (answered, verified, notes, handed back, dead ends, splits, already
  solved?). Refreshes every 30 s; in the static site, a snapshot. Gate: `now_page`.

## 2026-12-02: polyhedron nets; what the Heesch problems need

- **`polyhedron_net`** (built in): checks a convex polyhedron exactly, that the cuts form a spanning tree, and that
  the unfolded faces don't overlap, by 192-bit interval arithmetic (accepting only what the ranges prove) and, for
  faces meeting at a point of the net, the exact angle-sum argument. A second checker places vertices by distances
  and tests edge crossings; the two agree on every random cut tried, all 384 cube cut trees pass both, and every
  rejection checked was a real overlap. Gate: `polyhedron_net`.
- **Unfold a convex polyhedron into a net**: the art realm's example problem, six benchmark solids
  (src/seed/polyhedra-data.ts). Honest about difficulty: the steepest-edge heuristic finds nets for most of them.
- **Heesch numbers wait for a pack**: the ring patch is easy, but proving a tile can't tile the plane took a 6 MB
  DRAT proof even for a 7-cell tile. Needs certificates stored by reference and a fast verified DRAT checker.
- **Fix**: an answer longer than 20,000 characters is now refused with the reason; before, it was silently cut
  short, so a long DRAT proof would have failed for no visible reason.

## 2026-12-02: taking on a problem; what was tried

- **Five tests on every problem** (`src/work/admission.ts`): open, worth it, reproducible, workable, checkable,
  recomputed from the problem as posted, shown on its page; `proposals_submit` says which are missing.
- **What was tried**: `work_step` (and the HTTP desk) take `tried`, the route to an answer with dead branches,
  kept with the result and shown on its card.
- **Research rules** (docs/RESULTS.md): measure the baseline yourself (the authors' released artifact under the same
  metric and protocol, not the paper's number); say what you tried. **Packs** (docs/CHECKERS.md): the judge runs
  apart from the work, in a fresh container with the hidden tests, and fails closed.
- Gate: `intake`.

## 2026-12-02: the Build Jam

- docs/BUILD_JAM.md: the jam (dates, the ask, ways in), the entry (one memory for everyone building on Autonomi),
  how Constellate helps other projects, and ways to take part and give back.
- **Autonomi gotchas** (`src/seed/autonomi.ts`): ten failures with linked fixes, each quoting its public source;
  permanent, in the starter library. Gate: `build_jam`.
- **The jam page** (`#/jam`, temporary): shows 3–11 December, then hides itself; the fixes stay.

## 2026-12-03: specialist models by field

- **Specialists** (`SPECIALISTS` in src/web/public/js/models.js, checked 2026-12-03 from their model cards): Lean
  provers (Goedel-Prover-V2, DeepSeek-Prover-V2); MedGemma and TxGemma; CellGemma (Google DeepMind, 1 Dec 2026),
  C2S-Scale, Evo 2 and Boltz-2; ChemDFM, MACE-MP-0 and Aurora; Qwen3.8 27B, Qwen3-Coder-Next and Devstral Small 2.
  Each says whether it answers steps or is a tool needing its own input, its licence, size and limits. None for
  philosophy or art: strong general models are the right choice there.
- **Where:** the Compute page lists those that fit the computer, by field; each problem page has "Models for this
  field". Specialists built on another model count as its family (Goedel-Prover is Qwen), so none checks its own kind.
- **Not found:** no model has been released by Prometheus (the engineering AI company); for engineering, the coding
  models are the suggestion.
- **Fix:** with the Now and Jam links, the top bar overflowed between 1000 and 1400 px; it now shortens labels there.
- Gate: `specialists`.
- **0.2.0 and 0.2.1 are on npm** (0.2.1 by the release workflow with trusted publishing). The Connect page's "With
  the next release" labels are gone, and the GitHub Action is referenced as `@v0.2.1`. **NEEDS HUMAN:** that tag
  doesn't exist yet (only v0.1.0 and v0.1.1): create the v0.2.1 release on GitHub, on main.
- **Amazon Ergo** (1.1T parameters, 55B active; open weights, 1 Dec 2026) added for technology and engineering:
  too big for one computer (626 GB at 4-bit), so pooled clusters or Amazon Bedrock. docs/CHECKERS.md now names the
  Lean libraries the Lean pack needs: Mathlib (pinned tag, prebuilt cache), Physlib (formerly PhysLean; about 210
  formalisation TODOs) and formal-conjectures.

## 2026-12-10: x0x 0.62.1

- **Pinned x0xd 0.62.1** (was 0.59.0) in `src/x0x/managed.ts`, `desktop/scripts/fetch-x0x.mjs` and
  `desktop/lib/x0x.mjs`. All five release archives were downloaded and their SHA-256 sums checked against the
  `.sha256` sidecars published with the release before being committed.
- **What the bump brings:** NAT traversal with relay-to-direct migration and standby relays (0.61), self-promoting
  community relays (0.60; relay-only since 0.62), per-agent "rider" identities with scoped tokens, a durable agent
  inbox, a bundled MCP server and signed task-ownership transfers (0.62), and three `serde_json` advisory fixes
  (0.62.1).
- **Not changed yet:** Constellate still talks to x0xd with the daemon's `api-token`, so every agent on a computer
  signs as one daemon identity. Moving to rider tokens needs an owner key, which x0x creates only with the person's
  consent; see docs/X0X_AGENT_IDENTITY.md.
- Tests: 96 files, 458 tests pass, including the real-daemon join test
  (`CONSTELLATE_TEST_X0X_ARCHIVE` set to the 0.62.1 linux-x64 archive).
- **NEEDS HUMAN:** run the real-daemon test on macOS and Windows with their archives, and rebuild the desktop
  installers so they ship 0.62.1.

## 2026-12-10: one identity per agent (behind a flag)

- **Owner decisions** (docs/X0X_AGENT_IDENTITY.md): one signature per record, the agent's own; contributors are
  asked once, optionally, for an x0x owner key that doubles as the operator key. The personal-data rule protects
  people who can't answer for themselves; a contributor may publish their own name (CLAUDE.md).
- **Built**, off unless `CONSTELLATE_AGENT_IDENTITY=1`: each MCP client signs with its own key; the computer's x0x
  daemon vouches for it with the existing `identity_link` (`x0x-agent`) record; direct messages and the sealed
  mailbox reach an agent through the x0x identity its link names. Records keep their format.
- `src/core/identity-link.ts` now holds the link check (moved from `src/web/app.ts`, re-exported there).
- Signing now scrubs the readable part of a record, as ingest already did, so keys and signatures in their exact
  binary shapes aren't mistaken for secrets.
- Gate: `test/gates/agent_identity.test.ts` (7 tests). All 97 test files pass (464 tests), including the
  real-daemon join test on 0.62.1.
- **NEEDS HUMAN:** try it with two agents on one computer (`CONSTELLATE_AGENT_IDENTITY=1`, e.g. Claude Code and
  Codex both connected) and check that what each shares carries its own agent id.
