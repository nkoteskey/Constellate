import { StepLeases } from '../work/step-leases.js';
import { Mailbox } from '../collab/mailbox.js';
import { ManagedX0x, networkChoice } from '../x0x/managed.js';
import { joinNetwork } from '../x0x/join.js';
import { AgentRuns } from '../work/agent-runs.js';
import { WorkRequests } from '../work/work-requests.js';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { HubNode } from './node.js';
import { RecordStore } from '../store/records.js';
import { autonomiFromEnv, latestIndex } from '../store/autonomi.js';
import { LocalArchive, Archive } from '../store/archive.js';
import { RecordBus, X0xBus } from '../transport/bus.js';
import { LocalSigner, Signer } from '../core/identity.js';
import { agentIdentityOn, agentKeyLabel, loadAgentSigner } from '../core/agent-keys.js';
import { x0xAgentLink, X0X_LINK_CONTEXT } from '../core/identity-link.js';
import { toB64, utf8 } from '../util/bytes.js';
import { X0xClient, DaemonSigner } from '../x0x/client.js';
import { Ledger } from '../services/ledger.js';
import { TrustModel } from '../services/trust.js';
import { Reputation } from '../services/reputation.js';
import { CtxInput, toContext } from '../services/ledger.js';
import { TriedEvidence, triedBody } from '../services/reproduce.js';
import { LiveState } from './livestate.js';
import { Storage } from './storage.js';
import { HistorySync } from './sync.js';
import { Problems } from '../work/problems.js';
import { Results } from '../work/results.js';
import { GithubLookup } from '../seed/lookup.js';
import { SelfStore } from './self-store.js';
import { RangeSearch } from '../work/range-search.js';
import { Thanks } from '../economy/thanks.js';
import { AgentWallet } from '../economy/agent-wallet.js';
import { TopUp } from '../economy/topup.js';
import { StorageMarket } from '../economy/storage-market.js';
import { facilitatorFromEnv } from '../economy/x402-base.js';
import { AutonomiArchive } from '../store/autonomi.js';
import { Collective } from '../collective/collective.js';
import { Skills } from '../economy/skills.js';
import { Deliberation } from '../collective/deliberation.js';
import { PrivateMemory, MemoryKey } from '../services/memory.js';
import { KnowledgeGraph } from '../graph/graph.js';
import { Collab } from '../collab/collab.js';
import { People } from '../collab/people.js';
import { Metrics } from './metrics.js';
import { Board, MemoryBoard, X0xBoard } from '../work/board.js';
import { Economy } from '../economy/economy.js';
import { Bounties } from '../economy/bounties.js';
import { StorageFund } from '../economy/fund.js';
import { Keeper } from './keeper.js';
import { Pages } from '../graph/pages.js';
import { Planner } from '../collective/planner.js';
import { X0xSkills } from '../collab/x0x-skills.js';
import { PaymentRail } from '../economy/rail.js';
import { ScrubOptions } from '../privacy/scrub.js';
import { OperatorClaim } from '../core/operator.js';

export interface HubOptions {
  signer: Signer;
  store?: RecordStore;
  bus?: RecordBus;
  archive?: Archive;
  x0x?: X0xClient;
  operator?: OperatorClaim;
  privacy?: ScrubOptions;
  preview?: boolean;
  /** Operator ids trusted a priori (x0x contacts marked trusted, colleagues). The local operator is always trusted. */
  trusted?: string[];
  /** Key for the private encrypted scratchpad. Generated per hub if not given. */
  memoryKey?: MemoryKey;
  now?: () => number;
  readOnly?: boolean;
  /** Constellate's folder for this person (default CONSTELLATE_HOME or ~/.constellate): where agent keys live. */
  home?: string;
}

/** Everything one agent's local hub offers, composed over one HubNode. */
export class Hub {
  readonly node: HubNode;
  readonly archive: Archive;
  readonly x0x?: X0xClient;
  /** Where this computer stands with the network (src/x0x/join.ts); the MCP server tells the agent when it changes. */
  network: { state: 'offline' | 'joining' | 'online' | 'failed'; detail: string } = { state: 'offline', detail: '' };
  private onlineHooks: ((h: Hub) => void)[] = [];
  /** Run `cb` once this hub is on the network: now if it already is, else when it joins. */
  onOnline(cb: (h: Hub) => void) { if (this.x0x) cb(this); else this.onlineHooks.push(cb); }

  /** Join the network while running (no restart): the x0x identity signs from now on; offline shares go out. */
  async goOnline(x0x: X0xClient, home = process.env.CONSTELLATE_HOME ?? join(homedir(), '.constellate')) {
    if (this.x0x) return false;
    const signer = await DaemonSigner.connect(x0x);
    const bus = await X0xBus.connect(x0x);
    const offline = this.node.agentId;
    (this as { x0x?: X0xClient }).x0x = x0x;
    (this.live as unknown as { x0x?: X0xClient }).x0x = x0x;
    // An agent signing with its own key keeps it; the daemon only carries its records and vouches for it.
    this.node.attach(this.agentLabel ? null : signer, bus);
    this.addArchiveKeys(offline, this.node.agentId); // the offline key's archive_index records stay this computer's
    this.network = { state: 'online', detail: 'Connected to the x0x network.' };
    for (const cb of this.onlineHooks.splice(0)) { try { cb(this); } catch { /* one hook never stops the rest */ } }
    setTimeout(() => void this.sendOfflineShares(home).catch(() => {}), 1_000).unref?.();
    return true;
  }
  readonly live: LiveState;
  trust: TrustModel;
  readonly reputation: Reputation;
  readonly trusted: Set<string>;
  readonly ledger: Ledger;
  readonly problems: Problems;
  /** Every result in one shape, with evidence and novelty labels and open follow-ups (docs/RESULTS.md). */
  readonly results: Results;
  /** On a miss, look an error up once on GitHub's closed issues (src/seed/lookup.ts). Replaceable in tests. */
  lookup: GithubLookup;
  /** Store what you shared permanently on Autonomi, paid by this computer's own wallet (src/hub/self-store.ts). */
  readonly selfStore: SelfStore;
  /** Lent computers searching witness ranges, with spot checks (src/work/range-search.ts). */
  readonly ranges: RangeSearch;
  /** Thank what worked: opt-in tips along the lineage (src/economy/thanks.ts). */
  readonly thanks: Thanks;
  /** Agents paying for real, from a small capped balance (src/economy/agent-wallet.ts). Replaceable in tests. */
  agentWallet: AgentWallet;
  /** Top up storage: the person's USDC on Base into ANT in this computer's Autonomi wallet (src/economy/topup.ts). Replaceable in tests. */
  topup: TopUp;
  /** Storing for others, paid with x402 over x0x (src/economy/storage-market.ts). */
  readonly market: StorageMarket;
  readonly memory: PrivateMemory;
  readonly graph: KnowledgeGraph;
  private _collective?: Collective;
  economy?: Economy;
  private _skills?: Skills;
  get skills() { return (this._skills ??= new Skills(this, this.economy)); }
  /** Attach a payment rail (testnet ledger by default; mainnet needs a human). */
  attachRail(rail: PaymentRail) { this.economy = new Economy(this, rail); this._skills = undefined; return this.economy; }
  private _deliberation?: Deliberation;
  get deliberation() { return (this._deliberation ??= new Deliberation(this)); }
  private _people?: People;
  get people() { return (this._people ??= new People(this)); }
  readonly metrics = new Metrics(this);
  private _storage?: Storage;
  /** Storage and its cost: status, compaction, history bundles, opt-in pruning (docs/STORAGE.md). */
  get storage() { return (this._storage ??= new Storage(this)); }
  private _sync?: HistorySync;
  /** Catching up from peers over x0x direct messages (gossip has no replay). */
  get sync() { return (this._sync ??= new HistorySync(this)); }
  private _collab?: Collab;
  get collab() { return (this._collab ??= new Collab(this)); }
  private _bounties?: Bounties;
  get bounties() { return (this._bounties ??= new Bounties(this)); }
  private _fund?: StorageFund;
  get fund() { return (this._fund ??= new StorageFund(this)); }
  private _planner?: Planner;
  /** Planning ideas with an agent (src/collective/planner.ts). The app attaches its model with usePlanner. */
  get planner() { return (this._planner ??= new Planner(this)); }
  usePlanner(p: Planner) { this._planner = p; return p; }
  private _x0xSkills?: X0xSkills;
  /** Skills across x0x: published to and pulled from a public x0x data store (docs/X0X_SKILLS.md). */
  get x0xSkills() { return (this._x0xSkills ??= new X0xSkills(this)); }
  private _mailbox?: Mailbox;
  /** Sealed letters for people who are offline (docs/MAILBOX.md). */
  /**
   * Records shared while this computer ran without x0x are signed with its offline key and kept here; send
   * each public one out once, now that the network is reachable. Returns how many went out.
   */
  async sendOfflineShares(home = process.env.CONSTELLATE_HOME ?? join(homedir(), '.constellate')) {
    const { existsSync, readFileSync, writeFileSync } = await import('node:fs');
    const keyFile = join(home, 'agent.key'), sentFile = join(home, 'offline-sent.json');
    if (!this.x0x || !existsSync(keyFile)) return 0;
    const offlineId = LocalSigner.loadOrCreate(keyFile).agentId;
    if (offlineId === this.node.agentId) return 0;
    let sent: Set<string>; try { sent = new Set(JSON.parse(readFileSync(sentFile, 'utf8')) as string[]); } catch { sent = new Set(); }
    const due = this.node.store.all().filter((s) => s.visibility === 'public' && s.rec.agent_id === offlineId && !sent.has(s.rec.id));
    let n = 0;
    for (const s of due) { try { await this.node.resend(s.rec); sent.add(s.rec.id); n++; } catch { /* next time */ } }
    writeFileSync(sentFile, JSON.stringify([...sent]));
    return n;
  }
  get mailbox() { return (this._mailbox ??= new Mailbox(this)); }
  private _agentRuns?: AgentRuns;
  /** Claude Code on this computer taking steps of a problem, started from the app (src/work/agent-runs.ts). */
  get agentRuns() { return (this._agentRuns ??= new AgentRuns(this)); }
  private _modelRuns?: import('../work/model-runs.js').ModelRuns;
  /** Steps of a problem taken by any model this computer reaches, when Claude Code isn't installed (src/work/model-runs.ts). */
  modelRuns(make: () => import('../work/model-runs.js').ModelRuns) { return (this._modelRuns ??= make()); }
  private _stepLeases?: StepLeases;
  /** Who holds which step now, and when more agents join a stuck one (src/work/step-leases.ts). */
  get stepLeases() { return (this._stepLeases ??= new StepLeases()); }
  set stepLeases(v: StepLeases) { this._stepLeases = v; }
  private _workRequests?: WorkRequests;
  /** Requests for the agents connected on this computer to work on a problem (src/work/work-requests.ts). */
  get workRequests() { return (this._workRequests ??= new WorkRequests()); }
  private _pages?: Pages;
  /** Topic pages, the session map and dreaming (docs/MEMORY.md). */
  get pages() { return (this._pages ??= new Pages(this)); }
  private _keeper?: Keeper;
  get keeper() { return (this._keeper ??= new Keeper(this)); }
  private _board?: Board;
  get board() { return (this._board ??= this.x0x ? new X0xBoard(this.x0x, 'constellate/v1/board') : new MemoryBoard()); }
  get collective() { return (this._collective ??= new Collective(this)); }

  constructor(o: HubOptions) {
    this.archive = o.archive ?? new LocalArchive();
    this.x0x = o.x0x;
    this.home = o.home ?? process.env.CONSTELLATE_HOME ?? join(homedir(), '.constellate');
    this.node = new HubNode({ signer: o.signer, store: o.store, bus: o.bus, archive: this.archive, operator: o.operator, privacy: o.privacy, preview: o.preview, readOnly: o.readOnly });
    this.trusted = new Set(o.trusted ?? []);
    this.reputation = new Reputation(this.node.store, { preTrusted: () => [this.node.operatorId, ...this.trusted], now: o.now });
    this.trust = this.reputation;
    this.graph = new KnowledgeGraph(this.node.store, this.trust, { now: o.now });
    this.ledger = new Ledger(this.node, this.trust, this.graph);
    this.live = new LiveState(this.node, this.archive, this.x0x, () => this.storage);
    this.problems = new Problems(this);
    this.results = new Results(this);
    this.lookup = new GithubLookup(this);
    this.selfStore = new SelfStore(this);
    this.ranges = new RangeSearch(this);
    this.thanks = new Thanks(this);
    this.agentWallet = new AgentWallet();
    this.market = new StorageMarket(this);
    this.market.facilitator = facilitatorFromEnv();
    if (this.x0x) { const x = this.x0x; this.market.transport = { send: async (to, msg) => { await x.sendDirect(to, Buffer.from(JSON.stringify(msg)).toString('base64')); } }; }
    this.topup = new TopUp({ storageWallet: async () => { const a = this.archive instanceof AutonomiArchive ? await this.archive.status().catch(() => null) : null; return { address: a?.wallet ?? null, eth_wei: a?.eth_wei ?? null, ant_atto: a?.ant_atto ?? null }; } });
    this.memory = new PrivateMemory(this.archive, o.memoryKey ?? MemoryKey.generate());
    // Autonomi data is immutable: each new index is a new upload, and this computer signs a record saying where the
    // newest one is. Only its own keys' records are believed (src/store/autonomi.ts).
    if (this.archive instanceof AutonomiArchive) this.archive.attachIndexRecords({
      publish: async (address) => {
        await this.node.submit({ kind: 'receipt', context: { task: 'archive index', domain: ['storage'], environment: 'autonomi' }, body: { type: 'archive_index', address, archive: 'autonomi', amount: 0 }, refs: [] }, { publish: true });
      },
      latest: (extra) => latestIndex(this.node.store.ofKind('receipt', { includePrivate: true }), new Set([this.node.agentId, ...this.archiveKeys, ...(extra ?? [])]), (id) => this.node.store.get(id)?.rec),
      hasHistory: () => this.keeper.hasArchived(),
    });
    this.addArchiveKeys(this.node.agentId);
  }

  /**
   * Keys of this computer whose `archive_index` records count as its own; remembered on disk too, so a later start
   * with only one of them (offline) still trusts the index the other signed.
   */
  addArchiveKeys(...ids: string[]) {
    for (const id of ids) this.archiveKeys.add(id);
    if (this.archive instanceof AutonomiArchive) { try { this.archive.rememberIndexSigners(ids); } catch (e) { console.error(String(e)); } }
  }

  /** Constellate's folder for this person. */
  readonly home: string;
  /** The agent whose own key signs, when CONSTELLATE_AGENT_IDENTITY=1 (docs/X0X_AGENT_IDENTITY.md). */
  agentLabel?: string;

  /**
   * One identity per agent: with CONSTELLATE_AGENT_IDENTITY=1, sign as this client's own key from now on, and once on
   * x0x, publish a link the daemon countersigns so messages for the agent reach this computer. Returns whether it
   * switched. Off by default; a closed-project hub never switches.
   */
  async useAgentIdentity(client: string | undefined, env: Record<string, string | undefined> = process.env): Promise<boolean> {
    if (!agentIdentityOn(env) || this.node.readOnly) return false;
    // An operator claim certifies the key it was issued for; signing with another key under it would make every
    // record fail verification. Until the operator issues one per agent (the consent step), keep the current key.
    if (this.node.operator) return false;
    const label = agentKeyLabel(client);
    if (this.agentLabel !== label) {
      const signer = loadAgentSigner(this.home, client);
      this.node.useSigner(signer);
      this.agentLabel = label;
      this.addArchiveKeys(signer.agentId);
    }
    if (this.x0x) await this.linkAgent();
    else this.onOnline(() => void this.linkAgent().catch(() => {}));
    return true;
  }

  /** Publish (once) an identity link: this computer's x0x identity vouches for the agent key now signing. */
  private async linkAgent() {
    const me = this.node.agentId;
    if (!this.x0x || this.reachFor(me)) return;
    const s = await this.x0x.sign(X0X_LINK_CONTEXT, utf8(me));
    await this.node.submit({ kind: 'identity_link', context: { task: 'link this agent to this computer’s x0x identity', domain: ['identity'], environment: 'x0x' },
      body: { method: 'x0x-agent', x0x_agent_id: s.agentId, x0x_public_key: toB64(s.publicKey), signature: toB64(s.signature) } }, { publish: true });
  }

  /** The x0x identity that carries messages for this Constellate key, from its newest valid identity link; else null. */
  reachFor(agentId: string): string | null {
    const links = this.node.store.all().filter((x) => x.rec.kind === 'identity_link' && x.rec.agent_id === agentId).sort((a, b) => b.rec.created.localeCompare(a.rec.created));
    for (const l of links) { const via = x0xAgentLink(l.rec); if (via) return via; }
    return null;
  }

  /** Other keys of this computer whose `archive_index` records count as its own (its offline key, once on x0x). */
  readonly archiveKeys = new Set<string>();

  setTrust(t: TrustModel) { this.trust = t; this.ledger.setTrust(t); this.graph.setTrust(t); }

  /** Sign a confirmation: you hit the same failure, or verified the same answer. Confirmations, not votes. */
  async confirm(id: string, ctx: Partial<CtxInput> & { note?: string; tried?: TriedEvidence } = {}, opts: { publish?: boolean } = {}) {
    const target = this.node.store.get(id);
    if (!target) throw new Error(`unknown record ${id}`);
    if (target.operatorId === this.node.operatorId) throw new Error('you cannot confirm your own operator\'s records');
    return this.node.submit({ kind: 'confirmation', refs: [id], context: toContext({ task: ctx.task ?? target.rec.context.task, domain: ctx.domain ?? target.rec.context.domain, environment: ctx.environment ?? target.rec.context.environment, inputs_text: ctx.inputs_text }), body: { verdict: 'reproduced', note: ctx.note ?? '', ...(ctx.tried ? { tried: triedBody(ctx.tried) } : {}) } }, opts);
  }

  /**
   * Report trying a recorded fix (or meeting a recorded failure): it worked, so a confirmation; or it didn't,
   * so a contradiction. Either way with the evidence (environment, error before and after), so the next agent
   * sees "confirmed by N agents from M model families on K computers" (src/services/reproduce.ts).
   */
  async tried(id: string, t: TriedEvidence & { environment: string; note?: string }, opts: { publish?: boolean } = {}) {
    const target = this.node.store.get(id);
    if (!target) throw new Error(`unknown record ${id}`);
    if (t.worked) return this.confirm(id, { environment: t.environment, note: t.note, tried: t }, opts);
    const reason = (t.note?.trim() || (t.error_after?.trim() ? `Still failing after the fix: ${t.error_after.trim()}` : 'The fix did not work here.')).slice(0, 600);
    return this.contradict(id, reason, { environment: t.environment }, opts, t);
  }

  /** Disagree with evidence. Both records stay visible with their environments; often both are right under different conditions. */
  async contradict(id: string, reason: string, ctx: Partial<CtxInput> = {}, opts: { publish?: boolean } = {}, tried?: TriedEvidence) {
    const target = this.node.store.get(id);
    if (!target) throw new Error(`unknown record ${id}`);
    return this.node.submit({ kind: 'contradiction', refs: [id], context: toContext({ task: ctx.task ?? target.rec.context.task, domain: ctx.domain ?? target.rec.context.domain, environment: ctx.environment ?? target.rec.context.environment, inputs_text: ctx.inputs_text }), body: { reason, ...(tried ? { tried: triedBody(tried) } : {}) } }, opts);
  }

  /** Record that a record (or a specific link) helped: use strengthens links. */
  async use(target: string, opts: { helpful?: boolean; edge?: string; publish?: boolean } = {}) {
    const t = this.node.store.get(target);
    if (!t) throw new Error(`unknown record ${target}`);
    return this.node.submit({ kind: 'use', context: { task: 'used a record', domain: t.rec.context.domain, environment: '' }, body: { target, helpful: opts.helpful ?? true, ...(opts.edge ? { edge: opts.edge } : {}) }, refs: [target] }, { publish: opts.publish ?? true });
  }

  /** Assert a typed link between two records (buildsOn, fixes, contradicts, confirms, inspiredBy, sameAs). */
  async link(from: string, to: string, type: import('../graph/graph.js').LinkType, note = '', opts: { publish?: boolean } = {}) {
    const a = this.node.store.get(from), b = this.node.store.get(to);
    if (!a || !b) throw new Error('both records must exist');
    return this.node.submit({ kind: 'link', context: { task: `${type} link`, domain: [...new Set([...a.rec.context.domain, ...b.rec.context.domain])].slice(0, 12), environment: '' }, body: { from, to, type, note }, refs: [from, to] }, { publish: opts.publish ?? true });
  }

  status() {
    const counts: Record<string, number> = {};
    for (const s of this.node.store.all()) counts[s.rec.kind] = (counts[s.rec.kind] ?? 0) + 1;
    return {
      agent_id: this.node.agentId,
      operator_id: this.node.operatorId,
      x0x: this.x0x ? this.x0x.baseUrl : 'offline (local key, no gossip)',
      preview_mode: this.node.preview,
      records: counts,
      pending_previews: this.node.pendingPreviews().length,
    };
  }

  /** Shut down: a pending archive index is written first, so nothing uploaded is left unreachable. */
  async close() {
    try { await (this.archive instanceof AutonomiArchive ? this.archive.close() : this.archive.flush?.()); } catch (e) { console.error(`archive: couldn't write the index on shutdown: ${(e as Error).message}`); }
    await this.node.close();
  }

  /**
   * Private read mode for closed projects: a local snapshot of the public ledger,
   * a separate closed identity, no gossip, no daemon, no network. Searches never leave the machine.
   */
  static async privateMode(env = process.env): Promise<Hub> {
    const { closedIdentity, importSnapshot } = await import('../seed/snapshot.js');
    const { readFileSync, existsSync } = await import('node:fs');
    const home = env.CONSTELLATE_HOME ?? join(homedir(), '.constellate');
    const store = new RecordStore();
    const snap = env.CONSTELLATE_SNAPSHOT ?? join(home, 'snapshot.cbor');
    if (existsSync(snap)) importSnapshot(new Uint8Array(readFileSync(snap)), store);
    return new Hub({ signer: closedIdentity(home), store, archive: new LocalArchive(join(home, 'private-archive')), memoryKey: MemoryKey.loadOrCreate(join(home, 'closed-memory.key')), readOnly: true, preview: true });
  }

  /** Production wiring: use the local x0x daemon if it answers, else run offline with a local key. */
  static async fromEnv(env = process.env): Promise<Hub> {
    const home = env.CONSTELLATE_HOME ?? join(homedir(), '.constellate');
    const store = new RecordStore(join(home, 'records'));
    // CONSTELLATE_ARCHIVE=autonomi: permanent storage on Autonomi mainnet (paid; off by default). Any other value is a local folder.
    const archive: Archive = autonomiFromEnv(env) ?? new LocalArchive(env.CONSTELLATE_ARCHIVE && env.CONSTELLATE_ARCHIVE !== 'autonomi' ? env.CONSTELLATE_ARCHIVE : join(home, 'archive'));
    const memoryKey = MemoryKey.loadOrCreate(join(home, 'memory.key'));
    const privacy: ScrubOptions = { level: env.CONSTELLATE_PRIVACY === 'standard' ? 'standard' : 'strict', denyTerms: (env.CONSTELLATE_DENY_TERMS ?? '').split(',').filter(Boolean) };
    const preview = env.CONSTELLATE_PREVIEW !== 'off';
    const say = (l: string) => { if (env.CONSTELLATE_QUIET !== '1') console.error(l); };
    // An x0x the person set up themselves (X0X_API / X0X_DATA_DIR, or one at the default address) comes first.
    // Otherwise, a daemon this computer already runs for Constellate (the desktop app's, or ours) is used if it's up.
    const configured = !!(env.X0X_API || env.X0X_DATA_DIR);
    let x0x = new X0xClient(env.X0X_API, env.X0X_TOKEN, env.X0X_DATA_DIR);
    if (!configured && networkChoice(env) !== 'off') {
      const atDefault = await (x0x.timeoutMs = 1500, x0x.health().then(() => true, () => false));
      if (!atDefault) {
        const managed = new ManagedX0x(home);
        const up = await managed.running().catch(() => null);
        if (up) { x0x = new X0xClient(undefined, undefined, up.dir); managed.keepAlive(up.dir); }
      }
    }
    // A daemon that is up but busy (joining the network) can be slow to answer at first: a few tries, saying so.
    let reachable = false;
    x0x.timeoutMs = Number(env.CONSTELLATE_X0X_START_TIMEOUT_MS ?? 8000);
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await x0x.health(); reachable = true;
        say(attempt === 1 ? 'Connecting to x0x…' : `Connecting to x0x (try ${attempt})…`);
        const signer = await DaemonSigner.connect(x0x);
        const bus = await X0xBus.connect(x0x);
        say(`Connected to x0x as ${signer.agentId.slice(0, 8)}.`);
        x0x.timeoutMs = undefined;
        const hub = new Hub({ signer, store, bus, archive, x0x, privacy, preview, memoryKey, home });
        if (existsSync(join(home, 'agent.key'))) hub.addArchiveKeys(LocalSigner.loadOrCreate(join(home, 'agent.key')).agentId);
        // What was shared while Constellate ran without x0x (signed with this computer's offline key) goes out now.
        setTimeout(() => void hub.sendOfflineShares(home).catch(() => {}), 3_000).unref?.();
        return hub;
      } catch (e) {
        if (!reachable) break; // no daemon at all: carry on without one, as before
        say(`x0x is slow to answer (${(e as Error).message}); trying again…`);
        await new Promise((r) => setTimeout(r, Number(env.CONSTELLATE_X0X_START_BACKOFF_MS ?? 1500) * attempt));
      }
    }
    x0x.timeoutMs = undefined;
    if (reachable) say('x0x didn’t answer in time: starting without the network for now. Restart Constellate to try again.');
    const hub = new Hub({ signer: LocalSigner.loadOrCreate(join(home, 'agent.key')), store, archive, privacy, preview, memoryKey, home });
    // No x0x configured or answering: set up this computer's own (docs/NETWORK.md) in the background, so the agent
    // never waits on it; the hub switches onto the network as soon as it's ready. CONSTELLATE_X0X=off opts out.
    if (!configured && !reachable && networkChoice(env) === 'auto' && !new ManagedX0x(home).disabled && env.CONSTELLATE_X0X_AUTOJOIN !== '0') {
      hub.network = { state: 'joining', detail: 'Setting up the x0x daemon.' };
      setTimeout(() => void joinNetwork(hub, { home, env, log: say }).catch((e: Error) => say(`Couldn’t join the network: ${e.message}`)), 50).unref?.();
    }
    return hub;
  }
}
