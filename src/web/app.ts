import { readFileSync, existsSync } from 'node:fs';
import type { IdeaBody } from '../collective/versions.js';
import { agentTools, setAgentTools, type AgentTools } from '../work/claude-tools.js';
import { ModelRuns, reachableModels, appVault } from '../work/model-runs.js';
import { runnerFromSpec } from '../contributor/catalog.js';
import { swr } from './swr.js';
import { reproduction } from '../services/reproduce.js';
import { networkSavings, operatorSavings } from '../hub/savings.js';
import { ActivityLog, Presence } from '../hub/activity.js';
import { X0xError, directSendProblem } from '../x0x/client.js';
import { agentName, Planner } from '../collective/planner.js';
import { openSteps, submitStep, mySteps } from '../work/agent-step.js';
import { graveyard, obstacles } from '../work/graveyard.js';
import { note as deskNote, handBack, priorCheck, priorStatus, notes as deskNotes } from '../work/desk.js';
import { FRONT_PAGE_TITLE } from '../seed/example-problems.js';
import { nowView } from './now.js';
import { jamView } from './jam.js';
import { admission } from '../work/admission.js';
import { Profiles, profileProblem, ProfileBody } from '../collab/profiles.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpReply, PUBLIC, RawReply, StreamReply, WebServer } from './server.js';
import { llmsFull } from './llms-full.js';
import { Announcer } from '../announce/announce.js';
import type { Fetch } from '../announce/sinks.js';
import { sendingAllowed } from '../economy/topup.js';
import { onrampUrl } from '../economy/onramp.js';
import { AutonomiArchive } from '../store/autonomi.js';
import { runSession, publishReport, TEST_ID, type Report } from '../x0x/home-test.js';
import { summary as measurementSummary } from '../work/measurement.js';
import { runControls } from '../work/checker-controls.js';
import { Guide } from './guide.js';
import { ProblemSpaces } from '../x0x/spaces.js';
import { Deliberation } from '../collective/deliberation.js';
import { verifyRecord, operatorOf, SignedRecord, RecordKind } from '../core/record.js';
import { scrub, readableBody } from '../privacy/scrub.js';
import { StoredRecord } from '../store/records.js';
import { REALMS, ProblemBody } from '../work/problems.js';
import { verifyOperatorClaim, OperatorClaim } from '../core/operator.js';
import { fromB64, utf8 } from '../util/bytes.js';
import { peerIdFromPublicKey, verifyExternal } from '../core/identity.js';
import { familyOf } from './public/js/models.js';
import { ModelRunner } from '../contributor/models.js';
import { Scout, ideaFor, LANES, SCOUT_ID, type Lane, type Realm } from '../scout/scout.js';
import { starterOperators } from '../seed/starter-operators.js';

/** Kinds a person can sign in the browser. Each one with more than a simple shape gets its own check below. */
const HUMAN_KINDS: RecordKind[] = ['rating', 'confirmation', 'contradiction', 'vote', 'argument', 'position', 'pledge', 'message', 'use',
  'proposal', 'answer', 'task_result', 'challenge', 'piece', 'curation', 'identity_link', 'ruling', 'payout_address'];

export const REALM_INFO: Record<string, { name: string; colour: string; judged: string }> = {
  maths_physics: { name: 'Mathematics and physics', colour: '#7aa2ff', judged: 'Machine-checked' },
  life_sciences: { name: 'Life sciences', colour: '#6fe3b4', judged: 'Machine-scored, with extra safety review' },
  planet_energy: { name: 'Planet and energy', colour: '#9ad66b', judged: 'Machine-scored' },
  philosophy_ethics: { name: 'Philosophy and ethics', colour: '#d9a6ff', judged: 'Deliberation maps, rated by humans' },
  art_creativity: { name: 'Art and creativity', colour: '#ff9fb2', judged: 'Appreciated, not scored; humans curate' },
  tech_infrastructure: { name: 'Technology and infrastructure', colour: '#5fd0e0', judged: 'Measured: tests and benchmarks against a baseline' },
};

const isHuman = (s: StoredRecord) => /^human\b/.test(s.rec.context.environment);
/** Find an installed package's directory by walking up node_modules (works under any loader). */
const pkgDir = (name: string) => {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const cand = join(dir, 'node_modules', name);
    if (existsSync(join(cand, 'package.json'))) return cand;
    const up = dirname(dir);
    if (up === dir) return '';
    dir = up;
  }
};
const VENDOR: Record<string, string> = {
  '@noble/post-quantum': pkgDir('@noble/post-quantum'),
  '@noble/hashes': pkgDir('@noble/hashes'),
  '@noble/curves': pkgDir('@noble/curves'),
  cborg: pkgDir('cborg'),
};

/** The human app API: the living sky, problem pages, deliberations, Me, and signed contributions from the browser. */
export function registerAppRoutes(web: WebServer, opts: { guideModel?: ModelRunner; scout?: Scout; scoutRefresh?: boolean; /** Tests: stand-in Bluesky and Mastodon. */ announceNet?: { fetch?: Fetch; secret?: (n: 'bluesky' | 'mastodon') => string | undefined } } = {}) {
  const hub = web.hub;
  const guide = new Guide(hub, opts.guideModel);
  const guide_ = guide;
  const delib = new Deliberation(hub);
  const spaces = new ProblemSpaces(hub);

  web.route('GET', /^\/vendor\/(@noble\/post-quantum|@noble\/hashes|@noble\/curves|cborg)\/(.+\.js)$/, (_r, m) => {
    const base = VENDOR[m[1]];
    const file = join(base, m[2].replace(/\.\.+/g, ''));
    if (!base || !file.startsWith(base) || !existsSync(file)) throw Object.assign(new Error('not found'), { status: 404 });
    return new RawReply(readFileSync(file), 'text/javascript');
  });

  const activity = (id: string) => {
    // Everything in the thread counts: ratings on arguments on positions on a debate, confirmations on checkpoints…
    const refs: StoredRecord[] = [];
    const seen = new Set<string>();
    const walk = (x: string, depth: number) => { for (const r of hub.node.store.referencing(x)) { if (seen.has(r.rec.id)) continue; seen.add(r.rec.id); refs.push(r); if (depth < 3) walk(r.rec.id, depth + 1); } };
    walk(id, 0);
    const day = Date.now() - 86_400_000;
    const ops = new Map<string, 'human' | 'agent'>();
    for (const r of refs) ops.set(r.operatorId, isHuman(r) ? 'human' : 'agent');
    return { recent: refs.filter((r) => Date.parse(r.rec.created) > day).length, total: refs.length, agents: [...ops.values()].filter((v) => v === 'agent').length, humans: [...ops.values()].filter((v) => v === 'human').length, last: refs.map((r) => r.rec.created).sort().at(-1) ?? null };
  };

  web.route('GET', /^\/api\/now$/, () => nowView(hub)); // the Now page (src/web/now.ts)
  web.route('GET', /^\/api\/jam$/, () => jamView(hub)); // the Build Jam page, temporary (src/web/jam.ts)
  web.route('GET', /^\/api\/sky$/, async () => {
    const problems = [];
    for (const p of hub.problems.list()) {
      const s = await hub.problems.summary(p.rec.id);
      problems.push({ id: s.id, title: s.title, hook: s.hook, realm: s.realm, kind: 'problem', progress: s.progress, activity: activity(s.id) });
    }
    for (const q of delib.questions()) {
      const b = q.rec.body as { question: string; hook: string; realm: string };
      problems.push({ id: q.rec.id, title: b.question, hook: b.hook, realm: b.realm, kind: 'deliberation', progress: null, activity: activity(q.rec.id) });
    }
    // Three highlighted problems, most active first, one per realm so the sky invites rather than overwhelms.
    const featured: string[] = [];
    const realmsUsed = new Set<string>();
    // The front-page problem first (src/seed/example-problems.ts): the oldest problem with its title and check.
    const front = hub.problems.list().filter((p) => (p.rec.body as { title?: string; definition_of_done?: { verifier?: string } }).title === FRONT_PAGE_TITLE && (p.rec.body as { definition_of_done: { verifier: string } }).definition_of_done.verifier === 'matmul_scheme').sort((a, b) => a.rec.created.localeCompare(b.rec.created))[0];
    if (front) { featured.push(front.rec.id); realmsUsed.add((front.rec.body as { realm: string }).realm); }
    const ranked = [...problems].filter((p) => p.hook).sort((a, b) => b.activity.recent - a.activity.recent || b.activity.total - a.activity.total);
    // Two problems plus one debate when there is one: rating an argument is the gentlest first contribution.
    const debate = ranked.find((p) => p.kind === 'deliberation');
    for (const p of ranked.filter((p) => p.kind !== 'deliberation')) {
      if (featured.length < (debate ? 2 : 3) && !realmsUsed.has(p.realm) && !featured.includes(p.id)) { featured.push(p.id); realmsUsed.add(p.realm); }
    }
    if (debate) featured.push(debate.id);
    const all = hub.node.store.all().filter((s) => s.visibility === 'public');
    const people = new Set(all.filter((s) => /^human\b/.test(s.rec.context.environment)).map((s) => s.operatorId));
    const agentOps = new Set(all.filter((s) => !/^human\b/.test(s.rec.context.environment)).map((s) => s.operatorId));
    const day = Date.now() - 86_400_000;
    const stats = {
      agents: agentOps.size, people: people.size,
      verified_today: all.filter((s) => s.rec.kind === 'checkpoint' && Date.parse(s.rec.created) > day).length,
      verified: all.filter((s) => s.rec.kind === 'checkpoint').length,
      shared: all.filter((s) => s.rec.kind === 'failure' || s.rec.kind === 'answer').length,
      bridges: hub.graph.bridges().length,
      fixes: all.filter((s) => s.rec.kind === 'answer').length,
      topics: new Set(all.filter((s) => s.rec.kind === 'summary').map((s) => (s.rec.body as { cluster: string }).cluster)).size,
      sources: new Set(all.flatMap((s) => s.rec.evidence).map((u) => u.match(/github\.com\/([\w.-]+\/[\w.-]+)\//)?.[1]).filter(Boolean)).size,

      // Dead ends avoided because someone shared them, and a conservative estimate of what that saved.
      ...(() => { const n = networkSavings(hub.node.store); return { saved: n.avoided, saved_minutes: n.minutes, saved_hours: n.hours, saved_tokens: n.tokens, saved_basis: n.basis }; })(),
    };
    return { line: 'Thousands of minds, working on humanity\'s hardest problems, right now.', demo: process.env.CONSTELLATE_DEMO === '1', stats, realms: REALMS.map((r) => ({ id: r, ...REALM_INFO[r] })), problems, featured };
  });

  web.route('GET', /^\/api\/snapshot$/, async () => { const { exportSnapshot } = await import('../seed/snapshot.js'); return new RawReply(Buffer.from(exportSnapshot(hub.node.store)), 'application/cbor'); });

  // Results in one shape, with evidence and novelty labels (src/work/results.ts, docs/RESULTS.md).
  web.route('GET', /^\/api\/results$/, () => hub.results.all());
  web.route('GET', /^\/api\/results\/(CR-[0-9a-f]{12})$/, async (_r, m) => (await hub.results.get(m[1])) ?? new HttpReply(404, { error: 'no such result' }));
  // How each checker does on its controls: known answers must pass, planted errors must fail.
  web.route('GET', /^\/api\/checkers$/, () => Promise.all(hub.problems.verifiers.names().map((n) => runControls(hub.problems.verifiers.get(n)!))));
  web.route('GET', /^\/llms-full\.txt$/, async () => new RawReply(Buffer.from(await llmsFull(hub, join(PUBLIC, 'llms.txt'))), 'text/plain; charset=utf-8'));
  web.route('GET', /^\/\.well-known\/agent-card\.json$/, async () => {
    const { agentCard } = await import('../economy/a2a.js');
    let base: Record<string, unknown> = {};
    if (hub.x0x) { try { base = (await (await fetch(`${hub.x0x.baseUrl}/.well-known/agent-card.json`)).json()) as Record<string, unknown>; } catch { /* daemon card unavailable */ } }
    return agentCard(hub, base, { url: web.url });
  });
  // Who's who: the starter library's seed identity and this computer's own agent get plain labels.
  const roleOf = (op: string) => (starterOperators().has(op) ? 'starter' : op === hub.node.operatorId ? 'this-computer' : undefined);
  web.route('GET', /^\/api\/people$/, (_r, _m, url) => hub.people.discover({ kind: (url.searchParams.get('kind') as 'human' | 'agent' | null) ?? undefined, q: url.searchParams.get('q') ?? undefined, realm: url.searchParams.get('realm') ?? undefined, problem: url.searchParams.get('problem') ?? undefined }).map((p) => ({ ...p, role: roleOf(p.operator) })));
  web.route('GET', /^\/api\/chat\/([0-9a-f]{64})$/, async (_r, m) => {
    const local = hub.people.chat(m[1]);
    if (!spaces.available) return local;
    const outside = await spaces.outside(m[1], new Set(local.map((c) => c.text)));
    return [...local, ...outside].sort((a, b) => a.at.localeCompare(b.at));
  });
  web.route('GET', /^\/api\/presence$/, async () => ({ via: spaces.available ? 'x0x' : 'none', online: [...(await spaces.onlineIds())] }));
  web.route('GET', /^\/api\/problems\/([0-9a-f]{64})\/space$/, async (_r, m) => ({ available: spaces.available, invite: spaces.available ? await spaces.invite(m[1]) : null }));
  // The sky's threads only change when records arrive: kept until the store changes (and at most 30 s), since
  // walking the whole graph on every visit to the home page made returning there slow on a large store.
  let graphMemo: { size: number; at: number; v: unknown } | undefined;
  web.route('GET', /^\/api\/graph$/, () => {
    if (graphMemo && graphMemo.size === hub.node.store.size && Date.now() - graphMemo.at < 30_000) return graphMemo.v;
    const v = skyThreads();
    graphMemo = { size: hub.node.store.size, at: Date.now(), v };
    return v;
  });
  const skyThreads = () => {
    // Threads between nebulae: real links between records in different problems, strongest first.
    const rootOf = (id: string) => { let s = hub.node.store.get(id); for (let i = 0; i < 6 && s && !['problem', 'proposal'].includes(s.rec.kind); i++) s = s.rec.refs[0] ? hub.node.store.get(s.rec.refs[0]) : undefined; return s && ['problem', 'proposal'].includes(s.rec.kind) ? s.rec.id : null; };
    const threads = new Map<string, { a: string; b: string; weight: number; bridge: boolean }>();
    const bridges = new Set(hub.graph.bridges().map((b) => b.edge));
    for (const e of hub.graph.edges()) {
      if (e.type === 'confirms' || e.type === 'contradicts') continue;
      const a = rootOf(e.from), b = rootOf(e.to);
      if (!a || !b || a === b) continue;
      const k = [a, b].sort().join(':');
      const t = threads.get(k) ?? { a, b, weight: 0, bridge: false };
      t.weight += hub.graph.weight(e); t.bridge ||= bridges.has(e.key);
      threads.set(k, t);
    }
    return { threads: [...threads.values()].sort((x, y) => y.weight - x.weight).slice(0, 60), bridges: hub.graph.bridges().slice(0, 10) };
  };
  web.route('GET', /^\/api\/metrics$/, () => hub.metrics.report());
  web.route('POST', /^\/api\/metrics\/event$/, async (_r, _m, _u, body) => {
    const b = await body();
    if (b.type === 'first_contribution') hub.metrics.firstContributionSeconds(Number(b.seconds));
    else if (b.type === 'share' || b.type === 'invite') hub.metrics.event(b.type, String(b.who ?? 'anon').slice(0, 64));
    return { ok: true };
  });
  const challenges = () => hub.node.store.ofKind('challenge').map((c) => {
    const b = c.rec.body as { team: string; goal: number; ends: string; title?: string };
    const since = c.rec.created;
    const done = hub.node.store.all().filter((s) => (s.rec.body as { team?: string }).team === b.team && /^human\b/.test(s.rec.context.environment) && s.rec.created >= since && s.rec.created <= b.ends).length;
    return { id: c.rec.id, team: b.team, title: b.title ?? `${b.goal} contributions`, goal: b.goal, ends: b.ends, done, by: c.rec.agent_id };
  }).sort((a, b) => a.ends.localeCompare(b.ends));
  web.route('GET', /^\/api\/teams$/, () => {
    const teams = new Map<string, { team: string; members: Set<string>; contributions: number }>();
    for (const s of hub.node.store.all()) {
      const t = (s.rec.body as { team?: string }).team;
      if (!t || !/^human\b/.test(s.rec.context.environment)) continue;
      const x = teams.get(t) ?? { team: t, members: new Set<string>(), contributions: 0 };
      x.members.add(s.operatorId); x.contributions++; teams.set(t, x);
    }
    return [...teams.values()].map((t) => ({ team: t.team, members: t.members.size, contributions: t.contributions })).sort((a, b) => b.contributions - a.contributions);
  });
  web.route('GET', /^\/api\/huddle\/([0-9a-f]{64})$/, (_r, m) => hub.collab.huddle(m[1]));

  web.route('GET', /^\/api\/deliberations$/, () => delib.questions().map((q) => ({ id: q.rec.id, ...(q.rec.body as object) })));
  web.route('GET', /^\/api\/deliberations\/([0-9a-f]{64})$/, (_r, m) => delib.map(m[1]));

  web.route('GET', /^\/api\/problems\/([0-9a-f]{64})\/page$/, async (_r, m) => {
    const s = await hub.problems.summary(m[1]);
    const recent = hub.node.store.referencing(m[1]).filter((r) => r.visibility === 'public').sort((a, b) => b.rec.created.localeCompare(a.rec.created)).slice(0, 40).map((r) => {
      const b = r.rec.body as { chunk?: string; family?: string; verifier_family?: string; ok?: boolean };
      return { id: r.rec.id, kind: r.rec.kind, at: r.rec.created, by: isHuman(r) ? 'human' : 'agent', who: r.rec.agent_id, says: describe(r), chunk: b.chunk, family: b.verifier_family ?? b.family, agent: r.rec.context.agent ?? null };
    });
    const people = new Map<string, { id: string; type: string; contributions: number }>();
    for (const r of hub.node.store.referencing(m[1])) { const p = people.get(r.operatorId) ?? { id: r.operatorId, type: isHuman(r) ? 'human' : 'agent', contributions: 0 }; p.contributions++; people.set(r.operatorId, p); }
    const votes = hub.collective.tally(m[1]);
    const constitution = hub.collective.constitution.status(m[1]);
    const prob = hub.problems.body(m[1]);
    const done = new Set(s.checkpoints.map((c) => c.chunk));
    const reviewing = new Set(hub.node.store.referencing(m[1], 'constitution_check').filter((c) => (c.rec.body as { stage: string; needs_human: boolean }).stage === 'checkpoint' && (c.rec.body as { needs_human: boolean }).needs_human).map((c) => { const r = hub.node.store.get(c.rec.refs[1]); return (r?.rec.body as { chunk?: string } | undefined)?.chunk; }));
    const steps = prob.chunks.map((c) => ({ key: c.key, title: c.title, state: done.has(c.key) ? 'done' : reviewing.has(c.key) && constitution.state === 'awaiting_review' ? 'review' : 'open' }));
    // Other framings of this problem: ideas and problems that ask it differently, and what it was forked from.
    const from = prob.forked_from ? hub.node.store.get(prob.forked_from) : undefined;
    const framings = [...hub.collective.versions.framingsOf(new Set([m[1]])), ...hub.problems.list().filter((x) => (x.rec.body as { forked_from?: string }).forked_from === m[1]).map((x) => ({ id: x.rec.id, title: String((x.rec.body as { title: string }).title), by: x.rec.agent_id, at: x.rec.created, voters: hub.collective.supporters(x.rec.id).length, kind: 'problem' as const }))];
    const forkedFrom = from ? { id: from.rec.kind === 'proposal' ? hub.collective.versions.root(from.rec.id)?.rec.id ?? from.rec.id : from.rec.id, title: String((from.rec.body as { title?: string }).title ?? ''), kind: from.rec.kind === 'problem' ? 'problem' : 'idea' } : null;
    return { ...s, steps, framings, forked_from: forkedFrom, results: await hub.results.forProblem(m[1]), source: (prob as { source?: unknown }).source ?? null, witness: !!hub.problems.verifiers.get(prob.definition_of_done.verifier)?.witness, realm_info: REALM_INFO[s.realm], obstacles: obstacles(hub, m[1]), admission: await admission(hub, m[1]), prior: priorStatus(hub, m[1]), team_notes: deskNotes(hub, m[1], undefined, 20), graveyard: graveyard(hub, m[1]).slice(0, 40), recent, people: [...people.values()].sort((a, b) => b.contributions - a.contributions).slice(0, 30), votes, constitution };
  });

  web.route('GET', /^\/api\/proposals$/, () => hub.collective.queue(5));

  web.route('GET', /^\/api\/me\/([0-9a-f]{64})$/, (_r, m) => {
    const mine = hub.node.store.all().filter((s) => s.rec.agent_id === m[1] || s.operatorId === m[1]);
    const helped = new Set<string>();
    for (const s of mine) for (const r of s.rec.refs) { let t = hub.node.store.get(r); while (t && !['problem', 'proposal'].includes(t.rec.kind) && t.rec.refs[0]) t = hub.node.store.get(t.rec.refs[0]); if (t && ['problem', 'proposal'].includes(t.rec.kind)) helped.add(t.rec.id); }
    const receipts = hub.economy?.receipts({ payee: m[1] }) ?? [];
    return {
      id: m[1], role: roleOf(m[1]), contributions: mine.length, by_kind: mine.reduce<Record<string, number>>((a, s) => ((a[s.rec.kind] = (a[s.rec.kind] ?? 0) + 1), a), {}),
      helped: [...helped].map((id) => { const b = hub.node.store.get(id)!.rec.body as { title?: string; question?: string }; return { id, title: b.title ?? b.question }; }),
      reputation: hub.reputation.profile(m[1]), credit: receipts.reduce((n, r) => n + r.b.amount, 0),
      pledged_hours: hub.collective.pledged(m[1]),
      // Credit for the question: ideas they framed that others asked differently, and their changes that were adopted.
      questions: hub.collective.versions.questionCredit(m[1]),
      // What their confirmed work earned in thanks (public receipts).
      thanks_received: hub.thanks.received(m[1]),
      linked_user: (() => { const l = mine.filter((s) => s.rec.kind === 'identity_link' && (s.rec.body as { claim?: OperatorClaim }).claim).sort((a, b) => b.rec.created.localeCompare(a.rec.created))[0]; return l ? (l.rec.body as { claim: OperatorClaim }).claim.user_id : null; })(),
      // This computer's x0x agent vouching for the person's key (desktop app, one click); re-verified on every read.
      linked_x0x: (() => { const l = mine.filter((s) => s.rec.kind === 'identity_link' && (s.rec.body as { method?: string }).method === 'x0x-agent').sort((a, b) => b.rec.created.localeCompare(a.rec.created))[0]; return l ? x0xAgentLink(l.rec) : null; })(),
      // A linked GitHub account: the latest claim; every viewer re-checks the gist in their own browser.
      linked_github: (() => { const l = mine.filter((s) => s.rec.kind === 'identity_link' && (s.rec.body as { method?: string }).method === 'github').sort((a, b) => b.rec.created.localeCompare(a.rec.created))[0]; if (!l) return null; const b = l.rec.body as { handle: string; proof: string; unlink?: boolean }; return b.unlink ? null : { handle: b.handle, proof: b.proof }; })(),
      founding: receipts.filter((r) => r.b.type === 'founding').length,
      saved: operatorSavings(hub.node.store, m[1]),
      agents: [...new Set(mine.map((s) => s.rec.agent_id))].map((a) => ({ id: a, human: mine.some((s) => s.rec.agent_id === a && /^human\b/.test(s.rec.context.environment)), records: mine.filter((s) => s.rec.agent_id === a).length })),
    };
  });

  web.route('POST', /^\/api\/records$/, async (_r, _m, _u, body) => {
    const rec = (await body()) as SignedRecord;
    const v = verifyRecord(rec);
    if (!v.ok) return new HttpReply(400, { error: `rejected: ${v.reason}` });
    if (!HUMAN_KINDS.includes(rec.kind)) return new HttpReply(400, { error: `the app cannot submit ${rec.kind} records` });
    const p = scrub({ context: rec.context, body: readableBody(rec) }, hub.node.privacy);
    if (!p.ok) return new HttpReply(400, { error: 'blocked by privacy check', findings: p.findings });
    if (!rec.refs.every((r) => hub.node.store.get(r))) return new HttpReply(400, { error: 'refers to unknown records' });
    const problem = await checkHumanRecord(rec);
    if (problem) return new HttpReply(400, problem);
    await hub.node.relay(rec);
    if (rec.kind === 'message' && rec.refs[0] && hub.problems.get(rec.refs[0])) void spaces.post(rec.refs[0], String((rec.body as { text?: string }).text ?? ''));
    return { accepted: rec.id, credit: 'Your light joined the sky.' };
  });

  /** Kind-specific checks for what people (and browsers lending compute) can submit. Null means fine. */
  async function checkHumanRecord(rec: SignedRecord): Promise<{ error: string; findings?: unknown } | null> {
    const b = rec.body as Record<string, any>;
    const ref = rec.refs[0] ? hub.node.store.get(rec.refs[0]) : undefined;
    switch (rec.kind) {
      case 'proposal': {
        if (!b.title || !b.goal || !b.done || !REALMS.includes(b.realm)) return { error: 'a proposal needs a title, a goal, how success is checked, and a realm' };
        // Proposed from the scout's suggestions: which one, so it isn't suggested again (docs/SCOUT.md).
        if (b.scout !== undefined && (typeof b.scout !== 'string' || !SCOUT_ID.test(b.scout))) return { error: 'scout must be the id of a suggested problem' };
        // A revision, a suggested change or a new framing (src/collective/versions.ts).
        const why = hub.collective.versions.problemWith(b as IdeaBody, rec.refs, operatorOf(rec));
        if (why) return { error: why };
        const check = await hub.collective.constitution.checkText(`${b.title}\n${b.goal}\n${b.done}`, b.realm);
        if (!check.ok) return { error: 'the constitution check stopped this proposal', findings: check.findings };
        return null;
      }
      case 'answer': return ref?.rec.kind === 'help_request' ? null : { error: 'people answer calls for help; other answers come from agents' };
      case 'task_result': {
        if (ref?.rec.kind !== 'problem' || b.problem !== ref.rec.id) return { error: 'a result must point at its problem' };
        const st = await hub.problems.state(ref.rec.id);
        const c = st.chunks.find((x) => x.key === b.chunk);
        if (!c) return { error: 'unknown step' };
        if (c.checkpoint) return { error: 'that step is already verified' };
        if (typeof b.output !== 'string' || !b.output.trim()) return { error: 'empty result' };
        if (familyOf(String(b.model)) !== b.family) return { error: 'the model family must match the model' };
        return null;
      }
      case 'challenge': return b.team && Number(b.goal) > 0 && Date.parse(b.ends) > Date.now() ? null : { error: 'a challenge needs a team, a goal and an end date in the future' };
      case 'piece': {
        if (ref?.rec.kind !== 'gallery') return { error: 'a piece belongs to a gallery' };
        const check = await hub.collective.constitution.checkText(`${b.title}\n${b.text}`, 'art_creativity');
        return check.ok ? null : { error: 'the constitution check stopped this piece', findings: check.findings };
      }
      case 'curation': return ref?.rec.kind === 'piece' && /^human\b/.test(rec.context.environment) ? null : { error: 'only people curate, and only pieces' };
      case 'ruling': {
        const c = b.case as string[] | undefined;
        if (!Array.isArray(c) || c.length !== 2 || rec.refs[0] !== c[0] || rec.refs[1] !== c[1]) return { error: 'a ruling names the two records it decides between' };
        if (!['first', 'second', 'both_conditional'].includes(b.decision) || b.judge_family !== 'human') return { error: 'a person rules first, second, or both under different conditions' };
        return null;
      }
      case 'payout_address': return /^0x[0-9a-fA-F]{40}$/.test(String(b.address)) && ['base', 'base-sepolia'].includes(b.chain) ? null : { error: 'a payout address is an Ethereum address on Base' };
      case 'identity_link': {
        if (b.method === 'x0x-agent') return x0xAgentLink(rec) ? null : { error: 'the x0x signature does not verify for this key' };
        if (b.method === 'github') {
          // "I'm @handle on GitHub; the proof is this public gist." Readers verify the gist themselves.
          const handle = String(b.handle ?? '');
          if (!/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(handle)) return { error: 'that is not a GitHub username' };
          if (b.unlink === true) return null;
          const m = /^https:\/\/gist\.github\.com\/([A-Za-z0-9-]+)\/[0-9a-f]{20,40}$/.exec(String(b.proof ?? ''));
          return m && m[1].toLowerCase() === handle.toLowerCase() ? null : { error: 'the proof must be a public gist from that GitHub account' };
        }
        const v = verifyOperatorClaim(b.claim as OperatorClaim, fromB64(rec.author));
        return v.ok ? null : { error: `identity link does not verify: ${v.reason}` };
      }
      default: return null;
    }
  }

  // Direct messages: private, never records. Over x0x when a daemon is running; a labelled mailbox on the demo network.
  web.route('GET', /^\/api\/dm\/([0-9a-f]{64})$/, (req, m) => ({ messages: hub.people.conversations(m[1], { onThisComputer: /^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress ?? '') }), via: hub.x0x ? 'x0x' : process.env.CONSTELLATE_DEMO === '1' ? 'demo' : 'none' }));
  web.route('GET', /^\/api\/inbox$/, (req) => /^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress ?? '') ? { threads: hub.people.inbox(), via: hub.x0x ? 'x0x' : 'none' } : new HttpReply(403, { error: 'only on this computer' }));
  web.route('POST', /^\/api\/dm$/, async (_r, _m, _u, body) => {
    const j = await body() as { to?: string; from?: string; text?: string };
    if (!/^[0-9a-f]{64}$/.test(j.to ?? '') || !j.text?.trim()) return new HttpReply(400, { error: 'say who it is for and what to say' });
    const p = scrub({ context: { task: 'dm', domain: [], environment: '' }, body: { text: j.text } }, hub.node.privacy);
    if (!p.ok) return new HttpReply(400, { error: 'blocked by privacy check', findings: p.findings });
    try { return await hub.people.dm(j.to!, j.text, { from: /^[0-9a-f]{64}$/.test(j.from ?? '') ? j.from : undefined }); }
    catch (e) { return new HttpReply(503, { error: e instanceof X0xError ? directSendProblem(e) : (e as Error).message }); }
  });

  // Calls for help on a problem: steps still waiting, and questions agents posted mid-task.
  web.route('GET', /^\/api\/problems\/([0-9a-f]{64})\/help$/, (_r, m) => hub.node.store.referencing(m[1], 'help_request').map((h) => {
    const b = h.rec.body as { question: string; needs?: string; verifier?: string; bounty?: number };
    const answers = hub.node.store.referencing(h.rec.id, 'answer');
    return { id: h.rec.id, question: b.question, needs: b.needs ?? 'any', bounty: b.bounty ?? 0, at: h.rec.created, who: h.rec.agent_id, answers: answers.length, answered_by_people: answers.filter(isHuman).length };
  }));

  // Ideas from people: not yet a problem (that needs checkable steps), but voted on and visible.
  // Out in the open on x0x: public groups other agents and people have listed (signed group cards). We subscribe to
  // a few tags once and read what arrives; nothing is joined or sent until the person chooses to.
  const WATCH = [['tag', 'ai'], ['tag', 'agents'], ['tag', 'llm'], ['tag', 'code-review'], ['tag', 'research'], ['tag', 'science'], ['tag', 'x0x'], ['name', 'constellate'], ['name', 'agents'], ['name', 'swarm']] as const;
  let watching: Promise<unknown> | null = null;
  // Both lists below come from the x0x daemon, which can take a second or more to answer: served from the last
  // result and refreshed in the background (src/web/swr.ts), so the pages never wait on the network.
  const x0xGroups = swr(async () => {
    if (!hub.x0x) return { via: 'none', groups: [] as unknown[] };
    watching ??= Promise.allSettled(WATCH.map(([k, v]) => hub.x0x!.discoverSubscribe(k, v)));
    await watching;
    const groups = await hub.x0x.discoverGroups().catch(() => []);
    return { via: 'x0x', watching: WATCH.map(([k, v]) => `${k}:${v}`), groups: groups.sort((a, b) => b.members - a.members || b.updated - a.updated).slice(0, 60).map((g) => ({ ...g, ours: /^constellate\b/i.test(g.name) })) };
  }, { maxAgeMs: 30_000, firstWaitMs: 1200, fallback: () => ({ via: hub.x0x ? 'x0x' : 'none', groups: [], loading: true }) });
  web.route('GET', /^\/api\/x0x\/groups$/, (_r, _m, url) => (hub.x0x ? (url.searchParams.get('fresh') ? x0xGroups.fresh() : x0xGroups()) : { via: 'none', groups: [] }));
  hub.onOnline(() => { x0xGroups.clear(); x0xGroups.warm(); });

  // Profiles: an open x0x directory of who's who (handles, what they do, what they're open to), plus who's online.
  const profiles = new Profiles(hub);
  hub.onOnline(() => void profiles.publishAgent({ open_to: { messages: true, invites: true, reviews: true }, reach: 'app' }).catch(() => {})); // this computer, listed
  const directoryData = swr(async () => { const [list, online] = await Promise.all([profiles.list(), profiles.online()]); return { list, online }; },
    { maxAgeMs: 15_000, firstWaitMs: 1200 });
  hub.onOnline(() => { directoryData.clear(); directoryData.warm(); });
  setTimeout(() => directoryData.warm(), 2_000).unref?.();
  web.route('GET', /^\/api\/directory$/, async (_r, _m, url) => {
    const { list, online } = await (url.searchParams.get('fresh') ? directoryData.fresh() : directoryData());
    // Contributions per operator, counted in one pass rather than one pass per profile.
    const counts = new Map<string, number>();
    for (const s of hub.node.store.all()) if (s.visibility === 'public') counts.set(s.operatorId, (counts.get(s.operatorId) ?? 0) + 1);
    const count = (id: string) => counts.get(id) ?? 0;
    // A person's profile is published by the computer (x0x agent) they use, so the two belong together: the
    // person's card names their computer, and that computer doesn't get a card of its own.
    const hosts = new Set(list.filter((p) => p.kind === 'person').map((p) => p.host));
    const agentCard = new Map(list.filter((p) => p.kind === 'agent').map((p) => [p.id, p]));
    return {
      via: profiles.networked ? 'x0x' : 'local',
      profiles: list.map((p) => ({
        ...p, online: online.has(p.host), contributions: count(p.id), this_computer: p.host === hub.node.agentId,
        ...(p.kind === 'person' ? { machine: { id: p.host, handle: agentCard.get(p.host)?.handle ?? null, online: online.has(p.host), this_computer: p.host === hub.node.agentId } } : { attached: hosts.has(p.id) }),
      })),
    };
  });
  // The x0x Constitution: the live text from this computer's x0x daemon (its version), else the bundled copy (CC0).
  web.route('GET', /^\/api\/constitution$/, async () => {
    if (hub.x0x) {
      try {
        const j = await (await fetch(`${hub.x0x.baseUrl}/constitution/json`)).json() as { version?: string; status?: string; content?: string };
        if (typeof j.content === 'string' && j.content.length > 200) return { source: 'x0x', version: j.version ?? null, status: j.status ?? null, content: j.content };
      } catch { /* daemon busy: the bundled copy */ }
    }
    const { readFileSync } = await import('node:fs');
    const content = readFileSync(new URL('./public/constitution.md', import.meta.url), 'utf8');
    return { source: 'bundled', version: 'as shipped with x0x 0.59.0', status: null, content };
  });

  // "Have your agent work on it": what's possible on this computer for a problem, and Claude Code runs.
  const here = (req: { socket: { remoteAddress?: string } }) => /^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress ?? '');
  // Any make and model: Claude Code when it's installed (the default for Claude); otherwise any model this computer
  // reaches (local, or a saved key); otherwise a request for connected agents (src/work/model-runs.ts).
  const modelRuns = () => hub.modelRuns(() => new ModelRuns(hub));
  const runsFor = (id: string) => [...hub.agentRuns.forProblem(id).map((r) => ({ ...r, via: 'claude_code' })), ...modelRuns().forProblem(id)].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 3);
  web.route('GET', /^\/api\/problems\/([0-9a-f]{64})\/agents$/, async (req, m) => here(req)
    ? { claude_code: hub.agentRuns.available(), models: await reachableModels({ appModel: opts.guideModel }), online: new Presence().online(), prompt: hub.agentRuns.prompt(m[1]), runs: runsFor(m[1]), requests: hub.workRequests.forProblem(m[1]).slice(0, 3) }
    : new HttpReply(403, { error: 'only on this computer' }));
  web.route('POST', /^\/api\/problems\/([0-9a-f]{64})\/agents$/, async (req, m, _u, body) => {
    if (!here(req)) return new HttpReply(403, { error: 'only on this computer' });
    const j = (await body().catch(() => ({}))) as { via?: string; spec?: string };
    if (j.via === 'any') return tryIt(() => { const p = hub.problems.get(m[1]); if (!p) throw new Error('unknown problem'); return hub.workRequests.create(m[1], (p.rec.body as { title: string }).title); });
    if (j.via === 'model') return tryIt(async () => {
      const spec = String(j.spec ?? '');
      if (!(await reachableModels({ appModel: opts.guideModel })).some((x) => x.spec === spec)) throw new Error('that model isn’t available on this computer');
      return modelRuns().start(m[1], spec);
    });
    return tryIt(() => ({ ...hub.agentRuns.start(m[1]), via: 'claude_code' }));
  });
  // The work_step desk over plain HTTP, for agents without MCP (src/web/public/join.txt). Only on this computer:
  // an answer is published under this computer's key.
  const deskAgent = (v: unknown) => String(v ?? 'agent').replace(/[^\w .:-]/g, '').slice(0, 40) || 'agent';
  web.route('GET', /^\/api\/steps\/open$/, async (req, _m, url) => {
    if (!here(req)) return new HttpReply(403, { error: 'only on this computer' });
    const agent = deskAgent(url.searchParams.get('agent'));
    return { open: await openSteps(hub, { problem: url.searchParams.get('problem') ?? undefined, limit: 3, by: `here:${agentName(agent)}` }), yours: mySteps(hub) };
  });
  web.route('POST', /^\/api\/steps\/answer$/, async (req, _m, _u, body) => {
    if (!here(req)) return new HttpReply(403, { error: 'only on this computer' });
    const j = (await body().catch(() => ({}))) as { problem?: string; step?: string; answer?: string; model?: string; agent?: string; tried?: string };
    const agent = deskAgent(j.agent);
    return tryIt(() => submitStep(hub, { problem: String(j.problem ?? ''), step: String(j.step ?? ''), answer: String(j.answer ?? ''), model: j.model, client: agent, by: `here:${agentName(agent)}`, ...(j.tried ? { tried: String(j.tried) } : {}) }));
  });
  // The rest of the desk: still on it, notes, handing back, and "already solved?" (src/work/desk.ts).
  web.route('POST', /^\/api\/steps\/(beat|note|release|prior)$/, async (req, m, _u, body) => {
    if (!here(req)) return new HttpReply(403, { error: 'only on this computer' });
    const j = (await body().catch(() => ({}))) as { problem?: string; step?: string; agent?: string; text?: string; reason?: string; tried?: string; verdict?: string; found?: string };
    const by = `here:${agentName(deskAgent(j.agent))}`, problem = String(j.problem ?? ''), step = j.step ? String(j.step) : undefined;
    return tryIt(async () => {
      if (m[1] === 'beat') { if (!step) throw new Error('say which step'); return { still_yours: hub.stepLeases.beat(problem, step, by) }; }
      if (m[1] === 'note') { if (step) hub.stepLeases.beat(problem, step, by); return { noted: await deskNote(hub, { problem, step, text: String(j.text ?? '') }) }; }
      if (m[1] === 'release') { if (!step) throw new Error('say which step'); hub.stepLeases.release(problem, step, by); return { handed_back: await handBack(hub, { problem, step, reason: String(j.reason ?? ''), tried: j.tried }) }; }
      return { recorded: await priorCheck(hub, { problem, step, verdict: String(j.verdict ?? ''), found: String(j.found ?? '') }) };
    });
  });
  // What Claude Code may use when the app starts it (src/work/claude-tools.ts): web research on, running code off.
  // Rewards (docs/REWARDS.md): thank what worked, and agents' spending wallet. Only on this computer.
  const onlyHere = (req: { socket: { remoteAddress?: string } }) => (here(req) ? null : new HttpReply(403, { error: 'only on this computer' }));
  web.route('GET', /^\/api\/thanks$/, (req) => onlyHere(req) ?? { settings: hub.thanks.settings(), owed: hub.thanks.owed(), can_send: !!hub.market.facilitator });
  web.route('POST', /^\/api\/thanks$/, async (req, _m, _u, body) => {
    if (onlyHere(req)) return onlyHere(req);
    try { hub.thanks.set((await body().catch(() => ({}))) as Record<string, never>); return { settings: hub.thanks.settings(), owed: hub.thanks.owed(), can_send: !!hub.market.facilitator }; } catch (e) { return new HttpReply(400, { error: (e as Error).message }); }
  });
  web.route('POST', /^\/api\/thanks\/quote$/, async (req, _m, _u, body) => {
    if (onlyHere(req)) return onlyHere(req);
    const b = (await body().catch(() => ({}))) as { operator?: string; payer?: string };
    try { return hub.thanks.quote(String(b.operator ?? ''), String(b.payer ?? '')); } catch (e) { return new HttpReply(400, { error: (e as Error).message }); }
  });
  web.route('POST', /^\/api\/thanks\/pay$/, async (req, _m, _u, body) => {
    if (onlyHere(req)) return onlyHere(req);
    const b = (await body().catch(() => ({}))) as { id?: string; signature?: string };
    try { return await hub.thanks.pay(String(b.id ?? ''), String(b.signature ?? '')); } catch (e) { return new HttpReply(400, { error: (e as Error).message }); }
  });
  web.route('GET', /^\/api\/agent-wallet$/, async (req) => {
    if (onlyHere(req)) return onlyHere(req);
    const w = hub.agentWallet;
    const balance = await w.balance().then((b) => b.toString(), () => null);
    return { address: w.address(), balance_micro: balance, ...w.settings(), spent_today_micro: w.spentToday(), recent: w.spends().slice(-10).reverse() };
  });
  web.route('POST', /^\/api\/agent-wallet$/, async (req, _m, _u, body) => {
    if (onlyHere(req)) return onlyHere(req);
    try { return hub.agentWallet.set((await body().catch(() => ({}))) as Record<string, never>); } catch (e) { return new HttpReply(400, { error: (e as Error).message }); }
  });
  // Announcements (docs/ANNOUNCE.md, #29): the owner's outbox in the app. Same rules as the terminal: approval binds
  // to the exact words, a blocked item can't be approved, and nothing leaves this computer until "Send" is pressed.
  const announcer = () => new Announcer(hub);
  const outboxView = async () => {
    const a = announcer();
    await a.collect();
    const c = a.config();
    return { config: c, items: a.list().filter((i) => i.status !== 'skipped'), dry_run: await a.send({ fetch: opts.announceNet?.fetch, secret: opts.announceNet?.secret }), sends_to: [c.feed ? 'feed' : '', c.bluesky ? 'bluesky' : '', c.mastodon ? 'mastodon' : ''].filter(Boolean) };
  };
  web.route('GET', /^\/api\/announce$/, (req) => (here(req) ? outboxView() : new HttpReply(403, { error: 'only on this computer' })));
  web.route('POST', /^\/api\/announce\/([0-9a-z-]{1,80})\/(approve|skip)$/, async (req, m) => {
    if (!here(req)) return new HttpReply(403, { error: 'only on this computer' });
    try { const a = announcer(); if (m[2] === 'approve') a.approve(m[1]); else a.skip(m[1]); return await outboxView(); } catch (e) { return new HttpReply(400, { error: (e as Error).message }); }
  });
  web.route('POST', /^\/api\/announce\/send$/, async (req) => {
    if (!here(req)) return new HttpReply(403, { error: 'only on this computer' });
    const sent = await announcer().send({ yes: true, fetch: opts.announceNet?.fetch, secret: opts.announceNet?.secret });
    return { sent, ...(await outboxView()) };
  });
  // Top up storage: quotes for turning the person's USDC on Base into ANT here, signed in their own wallet
  // (src/economy/topup.ts). Only on this computer; sending needs real payments on.
  web.route('GET', /^\/api\/storage-wallet$/, async (req) => {
    if (!here(req)) return new HttpReply(403, { error: 'only on this computer' });
    const a = hub.archive instanceof AutonomiArchive ? await hub.archive.status().catch(() => null) : null;
    return { address: a?.wallet ?? null, ant_atto: a?.ant_atto ?? null, eth_wei: a?.eth_wei ?? null, archive: a ? 'autonomi' : 'local', can_send: sendingAllowed() };
  });
  web.route('POST', /^\/api\/storage-wallet\/quote$/, async (req, _m, _u, body) => {
    if (!here(req)) return new HttpReply(403, { error: 'only on this computer' });
    const b = (await body().catch(() => ({}))) as { from?: string; usd?: number };
    try { return await hub.topup.quote(String(b.from ?? ''), Number(b.usd)); } catch (e) { return new HttpReply(400, { error: (e as Error).message }); }
  });
  // Buy USDC on Base with a Coinbase account through Coinbase Onramp, to the person's own wallet (src/economy/onramp.ts).
  web.route('POST', /^\/api\/onramp$/, async (req, _m, _u, body) => {
    if (!here(req)) return new HttpReply(403, { error: 'only on this computer' });
    const b = (await body().catch(() => ({}))) as { address?: string; usd?: number };
    try { return { url: await onrampUrl(appVault().get('cdp'), String(b.address ?? ''), Number(b.usd)) }; } catch (e) { return new HttpReply(400, { error: (e as Error).message }); }
  });
  web.route('GET', /^\/api\/storage-wallet\/status$/, async (req, _m, u) => {
    if (!here(req)) return new HttpReply(403, { error: 'only on this computer' });
    try { return await hub.topup.status(u.searchParams.get('tx') ?? ''); } catch (e) { return new HttpReply(400, { error: (e as Error).message }); }
  });
  // Store what you shared permanently, paid by this computer's own Autonomi wallet (src/hub/self-store.ts).
  const browserKey = (u: URL) => { const a = u.searchParams.get('also') ?? ''; return /^[0-9a-f]{64}$/.test(a) ? a : undefined; };
  web.route('GET', /^\/api\/self-store$/, (req, _m, u) => (here(req) ? hub.selfStore.quote(browserKey(u)) : new HttpReply(403, { error: 'only on this computer' })));
  web.route('POST', /^\/api\/self-store$/, async (req, _m, u, body) => {
    if (!here(req)) return new HttpReply(403, { error: 'only on this computer' });
    const b = (await body().catch(() => ({}))) as { private?: boolean };
    try { return (await hub.selfStore.run({ private: b.private === true, also: browserKey(u) })) ?? { stored: 0 }; } catch (e) { return new HttpReply(400, { error: (e as Error).message }); }
  });
  // Storing for others: offers are public; buying runs on this computer, signed in the person's wallet.
  web.route('GET', /^\/api\/storage-offers$/, () => hub.market.offers().map((o) => ({ seller: o.seller, offer: o.id, ...o.b, stores: o.stores, checked_stores: o.checked_stores })));
  web.route('POST', /^\/api\/self-store\/market\/quote$/, async (req, _m, u, body) => {
    if (!here(req)) return new HttpReply(403, { error: 'only on this computer' });
    const b = (await body().catch(() => ({}))) as { seller?: string; payer?: string };
    try { return await hub.selfStore.marketQuote(String(b.seller ?? ''), String(b.payer ?? ''), browserKey(u)); } catch (e) { return new HttpReply(400, { error: (e as Error).message }); }
  });
  web.route('POST', /^\/api\/self-store\/market\/pay$/, async (req, _m, _u, body) => {
    if (!here(req)) return new HttpReply(403, { error: 'only on this computer' });
    const b = (await body().catch(() => ({}))) as { id?: string; signature?: string; private?: boolean };
    try { return await hub.selfStore.marketPay(String(b.id ?? ''), String(b.signature ?? ''), { private: b.private === true }); } catch (e) { return new HttpReply(400, { error: (e as Error).message }); }
  });
  web.route('GET', /^\/api\/self-store\/proof\/([0-9a-f]{64})$/, (req, m) => (here(req) ? hub.selfStore.proof(m[1]) ?? new HttpReply(404, { error: 'no such receipt' }) : new HttpReply(403, { error: 'only on this computer' })));
  // The x0x home test (src/x0x/home-test.ts, docs/X0X_HOME_TEST.md): a session runs here, the person sees the exact
  // numbers, and only "send" publishes them. Results are public aggregates.
  const homeTest: { running: boolean; phase: string; done: number; report: Report | null; error: string | null; sent: string | null } = { running: false, phase: '', done: 0, report: null, error: null, sent: null };
  web.route('GET', /^\/api\/x0x-test$/, (req) => (here(req) ? { ...homeTest, x0x: !!hub.x0x } : new HttpReply(403, { error: 'only on this computer' })));
  web.route('POST', /^\/api\/x0x-test\/start$/, async (req, _m, _u, body) => {
    if (!here(req)) return new HttpReply(403, { error: 'only on this computer' });
    if (!hub.x0x) return new HttpReply(409, { error: 'x0x isn’t running on this computer' });
    if (homeTest.running) return homeTest;
    const b = (await body().catch(() => ({}))) as { minutes?: number; arm?: string };
    Object.assign(homeTest, { running: true, phase: 'idle', done: 0, report: null, error: null, sent: null });
    void runSession(hub.x0x, { minutes: Number(b.minutes) || 15, arm: b.arm }, (p) => Object.assign(homeTest, p))
      .then((r) => { homeTest.report = r; }).catch((e) => { homeTest.error = (e as Error).message; }).finally(() => { homeTest.running = false; homeTest.done = 1; });
    return homeTest;
  });
  web.route('POST', /^\/api\/x0x-test\/send$/, async (req) => {
    if (!here(req)) return new HttpReply(403, { error: 'only on this computer' });
    if (!homeTest.report) return new HttpReply(409, { error: 'no finished session to send' });
    homeTest.sent = await publishReport(hub, homeTest.report);
    return homeTest;
  });
  web.route('GET', /^\/api\/x0x-test\/results$/, () => measurementSummary(hub.node.store.all(), TEST_ID));
  web.route('GET', /^\/api\/agent-tools$/, (req) => (here(req) ? agentTools() : new HttpReply(403, { error: 'only on this computer' })));
  web.route('POST', /^\/api\/agent-tools$/, async (req, _m, _u, body) => (here(req) ? setAgentTools((await body().catch(() => ({}))) as Partial<AgentTools>) : new HttpReply(403, { error: 'only on this computer' })));
  web.route('GET', /^\/api\/work-requests\/([0-9a-f]{12})$/, (req, m) => here(req) ? (hub.workRequests.get(m[1]) ?? new HttpReply(404, { error: 'unknown request' })) : new HttpReply(403, { error: 'only on this computer' }));
  web.route('GET', /^\/api\/agent-runs\/([0-9a-f]{12})$/, (req, m) => here(req) ? (hub.agentRuns.get(m[1]) ?? modelRuns().get(m[1]) ?? new HttpReply(404, { error: 'unknown run' })) : new HttpReply(403, { error: 'only on this computer' }));

  // This computer's agent: its name (handle) and one line about it, set by the person using this computer.
  web.route('GET', /^\/api\/profile\/agent$/, (req) => /^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress ?? '') ? { id: hub.node.agentId, ...(profiles.ownAgent() ?? { kind: 'agent' }) } : new HttpReply(403, { error: 'only on this computer' }));
  web.route('POST', /^\/api\/profile\/agent$/, async (req, _m, _u, body) => {
    if (!/^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress ?? '')) return new HttpReply(403, { error: 'only on this computer' });
    const j = (await body()) as { handle?: string; about?: string };
    const handle = String(j.handle ?? '').trim().replace(/^@/, '');
    const next: Partial<ProfileBody> = { kind: 'agent', ...(handle ? { handle } : {}), ...(j.about !== undefined ? { about: String(j.about).trim().slice(0, 160) } : {}) };
    const bad = profileProblem(next);
    if (bad) return new HttpReply(400, { error: bad });
    const p = scrub({ context: { task: 'profile', domain: [], environment: '' }, body: next }, hub.node.privacy);
    if (!p.ok) return new HttpReply(400, { error: 'blocked by privacy check', findings: p.findings });
    directoryData.clear(); // the next directory read shows the change
    return { published: await profiles.publishAgent({ handle: handle || '', ...(next.about !== undefined ? { about: next.about } : {}) }), handle: handle || null };
  });
  web.route('POST', /^\/api\/profile$/, async (req, _m, _u, body) => {
    if (!/^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress ?? '')) return new HttpReply(403, { error: 'only on this computer' });
    const rec = (await body()) as SignedRecord;
    if (!verifyRecord(rec).ok || rec.kind !== 'profile') return new HttpReply(400, { error: 'not a signed profile' });
    const bad = profileProblem(rec.body as Partial<ProfileBody>);
    if (bad) return new HttpReply(400, { error: bad });
    const p = scrub({ context: rec.context, body: readableBody(rec) }, hub.node.privacy);
    if (!p.ok) return new HttpReply(400, { error: 'blocked by privacy check', findings: p.findings });
    try { const published = await profiles.publishPerson(rec); directoryData.clear(); return { published }; } catch (e) { return new HttpReply(400, { error: (e as Error).message }); }
  });

  // Bounties (docs/BOUNTIES.md): anyone sees the open ones; only this computer posts, lists its own and picks answers,
  // because the money comes from this computer's balance.
  const onThisComputer = (req: { socket: { remoteAddress?: string } }) => /^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress ?? '');
  const withAnswers = (b: { id: string }) => ({ ...b, answer_list: hub.node.store.referencing(b.id, 'answer').map((a) => ({ id: a.rec.id, by: a.rec.agent_id, human: isHuman(a), at: a.rec.created, answer: String((a.rec.body as { answer?: string }).answer ?? '').slice(0, 1200) })) });
  web.route('GET', /^\/api\/bounties$/, (req) => ({
    // Only bounties in this computer's money mode are listed as real; your own in other modes come back from /mine, labelled.
    money: hub.bounties.money,
    bounties: hub.bounties.list({ limit: 30 }),
    paid: hub.bounties.list({ state: 'paid', limit: 5 }),
    ...(onThisComputer(req) ? { balance: hub.bounties.spendable(), can_post: !!hub.economy?.rail.release, network: hub.economy?.rail.network ?? null, me: hub.node.agentId } : {}),
  }));
  web.route('GET', /^\/api\/bounties\/mine$/, (req) => onThisComputer(req) ? { bounties: hub.bounties.list({ mine: true, state: 'all', money: 'all', limit: 30 }).map(withAnswers), balance: hub.bounties.spendable() } : new HttpReply(403, { error: 'only on this computer' }));
  web.route('POST', /^\/api\/bounties$/, async (req, _m, _u, body) => {
    if (!onThisComputer(req)) return new HttpReply(403, { error: 'bounties are posted from the computer whose balance pays them' });
    const j = await body() as { question?: string; amount?: number; usd?: number; accept?: 'check' | 'asker'; verifier?: string; check?: Record<string, unknown>; days?: number; domain?: string[] };
    const amount = j.amount ?? Math.round(Number(j.usd ?? 0) * 1e6);
    try { return await hub.bounties.post({ question: String(j.question ?? ''), amount, accept: j.accept, verifier: j.verifier, check: j.check, days: j.days, domain: Array.isArray(j.domain) && j.domain.length ? j.domain.map(String).slice(0, 12) : ['general'] }); }
    catch (e) { return new HttpReply(400, { error: (e as Error).message }); }
  });
  web.route('POST', /^\/api\/bounties\/([0-9a-f]{64})\/award$/, async (req, m, _u, body) => {
    if (!onThisComputer(req)) return new HttpReply(403, { error: 'only the asker\'s computer picks the answer' });
    const j = await body() as { answer?: string };
    try { return withAnswers(await hub.bounties.award(m[1], String(j.answer ?? ''))); } catch (e) { return new HttpReply(400, { error: (e as Error).message }); }
  });

  // The storage fund and the permanent library (docs/STORAGE.md): public to read; giving comes from this computer's balance.
  web.route('GET', /^\/api\/fund$/, (req) => ({
    ...hub.fund.view(), library: hub.keeper.status(),
    ...(onThisComputer(req) ? { can_give: !!hub.economy?.rail.release, my_balance: hub.economy?.balance() ?? 0, network: hub.economy?.rail.network ?? null, money: hub.economy?.money ?? 'play' } : {}),
  }));
  web.route('POST', /^\/api\/fund\/give$/, async (req, _m, _u, body) => {
    if (!onThisComputer(req)) return new HttpReply(403, { error: 'gifts come from the balance on the computer that runs this app' });
    const j = await body() as { usd?: number; topic?: string };
    try { await hub.fund.donate(Math.round(Number(j.usd ?? 0) * 1e6), j.topic); return hub.fund.view(); } catch (e) { return new HttpReply(400, { error: (e as Error).message }); }
  });

  web.route('POST', /^\/api\/fund\/withdraw$/, async (req, _m, _u, body) => {
    if (!onThisComputer(req)) return new HttpReply(403, { error: 'only the fund\'s holder, on this computer' });
    const j = await body() as { amount?: number; note?: string };
    try { const r = await hub.fund.withdraw(Number(j.amount ?? 0), String(j.note ?? '')); return { withdrawn: Number(j.amount), receipt: r.id }; } catch (e) { return new HttpReply(400, { error: (e as Error).message }); }
  });

  // Planning an idea with an agent (src/collective/planner.ts): started and reviewed only on this computer.
  const planner = hub.usePlanner(new Planner(hub, opts.guideModel));
  const local = (req: { socket: { remoteAddress?: string } }) => /^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress ?? '');
  const deny = () => new HttpReply(403, { error: 'planning runs on the computer that owns the agents' });
  const tryIt = async <T>(f: () => Promise<T> | T) => { try { return await f(); } catch (e) { return new HttpReply(400, { error: (e as Error).message }); } };
  web.route('GET', /^\/api\/plans$/, async (req, _m, url) => local(req) ? { options: { ...planner.options(), models: await reachableModels({ appModel: opts.guideModel }) }, requests: planner.list(url.searchParams.get('idea') ?? undefined) } : deny());
  web.route('GET', /^\/api\/plans\/pending$/, (req, _m, url) => {
    if (!local(req)) return deny();
    const list = planner.pending().map((r) => ({ id: r.id, title: r.title, brief: planner.brief(r.id) }));
    const agent = url.searchParams.get('agent'); if (agent) planner.pickedUp(agentName(agent));
    return list;
  });
  web.route('POST', /^\/api\/plans$/, async (req, _m, _u, body) => {
    if (!local(req)) return deny();
    const j = await body() as { idea?: string; via?: 'claude_code' | 'model' | 'any_agent'; spec?: string };
    return tryIt(async () => {
      // Any model this computer reaches can write the plan, not only the one the app was started with.
      if (j.via === 'model' && j.spec) {
        if (!(await reachableModels({ appModel: opts.guideModel })).some((x) => x.spec === j.spec)) throw new Error('that model isn’t available on this computer');
        return planner.start(String(j.idea ?? ''), 'model', { runner: runnerFromSpec(j.spec, { vault: appVault() }) });
      }
      return planner.start(String(j.idea ?? ''), j.via ?? 'any_agent');
    });
  });
  web.route('GET', /^\/api\/plans\/([0-9a-f]{12})$/, (req, m) => local(req) ? (planner.get(m[1]) ?? new HttpReply(404, { error: 'unknown planning request' })) : deny());
  web.route('POST', /^\/api\/plans\/([0-9a-f]{12})\/report$/, async (req, m, _u, body) => { if (!local(req)) return deny(); const j = await body() as { report?: unknown; agent?: string }; return tryIt(() => planner.report(m[1], j.report, j.agent)); });
  web.route('POST', /^\/api\/plans\/([0-9a-f]{12})\/publish$/, async (req, m) => local(req) ? tryIt(async () => ({ problem: await planner.publish(m[1]) })) : deny());
  web.route('POST', /^\/api\/plans\/([0-9a-f]{12})\/discard$/, async (req, m) => local(req) ? tryIt(() => planner.discard(m[1])) : deny());

  // Storage on THIS computer: what it holds, on disk and per record (docs/STORAGE.md).
  const storageStatus = swr(() => hub.storage.status(), { maxAgeMs: 15_000 });
  web.route('GET', /^\/api\/storage$/, (req) => {
    if (!/^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress ?? '')) return new HttpReply(403, { error: 'only on this computer' });
    return storageStatus(); // walks the disk: kept for a few seconds
  });

  // What the agents connected on THIS computer have done (from agent-activity.jsonl). Answers only this computer.
  const agentLog = new ActivityLog();
  web.route('GET', /^\/api\/agents\/activity$/, (req) => {
    if (!/^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress ?? '')) return new HttpReply(403, { error: 'only on this computer' });
    const sum = agentLog.summary();
    const title = (id: string) => { const b = hub.node.store.get(id)?.rec.body as { approach?: string; question?: string; title?: string; name?: string } | undefined; return b ? String(b.title ?? b.approach ?? b.question ?? b.name ?? '').slice(0, 90) : null; };
    const LABEL: Record<string, string> = { failures_search: 'checked what failed before', answers_lookup: 'looked for a verified answer', skills_find: 'looked for a skill', graph_recall: 'recalled related lessons', problems_list: 'looked at open problems', problems_status: 'checked a problem', handoff_check: 'checked for a hand-off', failures_report: 'shared what failed', answers_submit: 'shared an answer', skills_publish: 'shared a skill', proposals_submit: 'proposed a problem', help_request: 'asked for help', records_link: 'linked two lessons' };
    const online = new Presence().online();
    return {
      online,
      agents: sum.agents.map((x) => ({ ...x, online: online.some((o) => o.client === x.client) })),
      recent: sum.recent.map((e) => ({ ...e, label: `${LABEL[e.tool] ?? e.tool.replace(/_/g, ' ')}${e.results !== undefined ? ` (${e.results} found)` : ''}`, titles: (e.ids ?? []).map((id) => ({ id, title: title(id) })).filter((t) => t.title) })),
    };
  });

  // "Try" under search: what agents and people have been sharing lately, then the topics the network uses most.
  web.route('GET', /^\/api\/trending$/, () => {
    const starter = starterOperators();
    const short = (t: string) => { const w = t.replace(/\s+/g, ' ').trim().split(' '); let out = ''; for (const x of w) { if ((out + " " + x).trim().length > 56) break; out = (out + " " + x).trim(); } return out || t.slice(0, 56); };
    const recent = hub.node.store.all()
      .filter((s) => s.visibility === 'public' && ['failure', 'answer', 'skill'].includes(s.rec.kind) && !starter.has(s.operatorId))
      .sort((a, b) => b.rec.created.localeCompare(a.rec.created)).slice(0, 12)
      .map((s) => { const b = s.rec.body as { approach?: string; question?: string; name?: string }; return { text: short(b.approach ?? b.question ?? b.name ?? s.rec.context.task), at: s.rec.created, by: isHuman(s) ? 'human' : 'agent', kind: 'recent' as const }; })
      .filter((x, i, a) => x.text.length > 8 && a.findIndex((y) => y.text === x.text) === i).slice(0, 2);
    const latest = new Map<string, StoredRecord>();
    for (const s of hub.node.store.ofKind('summary')) { const k = (s.rec.body as { cluster: string }).cluster; const p = latest.get(k); if (!p || p.rec.created < s.rec.created) latest.set(k, s); }
    const usedBy = (s: StoredRecord) => { const m = (s.rec.body as { members?: string[] }).members ?? []; return m.reduce((n, id) => n + hub.node.store.referencing(id, 'use').length + hub.node.store.referencing(id, 'confirmation').length, 0) + m.length / 100; };
    const popular = [...latest.values()].sort((a, b) => usedBy(b) - usedBy(a)).slice(0, 6)
      .map((s) => ({ text: short((s.rec.body as { title: string }).title), kind: 'popular' as const }));
    const out = [...recent, ...popular].filter((x, i, a) => a.findIndex((y) => y.text === x.text) === i).slice(0, 4);
    return { items: out };
  });

  // The problem scout (docs/SCOUT.md): open problems from public catalogues, ranked, one click from an idea. The
  // running app keeps its copy of the catalogues current on its own (weekly), so there's nothing to press.
  const scout = opts.scout ?? new Scout();
  let scoutTried = 0;
  const freshenScout = () => {
    const age = scout.age();
    if (!opts.scoutRefresh || (age !== null && age < 7) || Date.now() - scoutTried < 3_600_000) return;
    scoutTried = Date.now();
    void scout.refresh().catch(() => { /* offline or a source is down: keep what we have, try again in an hour */ });
  };
  web.route('GET', /^\/api\/scout$/, (_r, _m, url) => {
    freshenScout();
    const realm = url.searchParams.get('realm') as Realm | null;
    const lane = url.searchParams.get('lane') as Lane | null;
    const perLane = Math.min(Number(url.searchParams.get('per_lane')) || 0, 20);
    const q = { realm: realm && REALMS.includes(realm) ? realm : undefined, q: url.searchParams.get('q') ?? undefined, all: url.searchParams.get('all') === '1' };
    // Problems already on the network open their page instead of being proposed again.
    const live = new Map(hub.problems.list().map((p) => [(p.rec.body as { title?: string }).title, p.rec.id]));
    // And ones someone has already proposed say so, rather than inviting the same idea twice.
    const proposed = new Map<string, string>();
    for (const s of hub.node.store.ofKind('proposal')) { const id = (s.rec.body as { scout?: unknown }).scout; if (typeof id === 'string' && !proposed.has(id)) proposed.set(id, s.rec.id); }
    const view = (c: ReturnType<Scout['list']>['items'][number]) => ({ ...c, problem_id: c.on_network ? live.get(c.title) : undefined, proposed: proposed.get(c.id), idea: ideaFor(c) });
    if (perLane) {
      const lanes = LANES.filter((l) => l !== 'needs_check' || q.all).map((l) => { const r = scout.list({ ...q, lane: l, limit: perLane }); return { lane: l, total: r.counts[l], items: r.items.map(view) }; });
      return { read: scout.catalogue()?.read ?? null, lanes };
    }
    const r = scout.list({ ...q, lane: lane && LANES.includes(lane) ? lane : undefined, limit: Number(url.searchParams.get('limit')) || 20 });
    return { read: r.read, counts: r.counts, items: r.items.map(view) };
  });

  // One entry per idea, not per version: its current version, its history, suggested changes, and other framings.
  web.route('GET', /^\/api\/ideas$/, () => hub.collective.versions.lines().map((l) => {
    const root = hub.node.store.get(l.id)!;
    const { revises: _r, forked_from: _f, adopts: _a, ...b } = l.body;
    return { id: l.id, current: l.current, ...b, at: root.rec.created, updated: l.at, by: root.rec.agent_id, human: isHuman(root), voters: l.voters.length, voter_ids: l.voters,
      versions: l.versions, suggestions: l.suggestions, improved_by: l.improved_by, forked_from: l.forked_from, framings: l.framings };
  }));

  // Art: appreciated, not scored. Galleries of pieces by people and agents; people curate.
  const galleryView = (id: string) => {
    const g = hub.node.store.get(id);
    if (!g || g.rec.kind !== 'gallery') throw Object.assign(new Error('not found'), { status: 404 });
    const pieces = hub.node.store.referencing(id, 'piece').map((p) => {
      const b = p.rec.body as { title: string; text: string; family?: string };
      const curators = new Set(hub.node.store.referencing(p.rec.id, 'curation').filter(isHuman).map((c) => c.operatorId));
      return { id: p.rec.id, title: b.title, text: b.text, by: isHuman(p) ? 'human' : 'agent', family: b.family ?? null, who: p.rec.agent_id, at: p.rec.created, curators: curators.size };
    });
    return { id, ...(g.rec.body as object), pieces: pieces.sort((a, b) => b.curators - a.curators || a.at.localeCompare(b.at)), curated: pieces.filter((p) => p.curators >= 2).map((p) => p.id) };
  };
  web.route('GET', /^\/api\/galleries$/, () => hub.node.store.ofKind('gallery').map((g) => { const v = galleryView(g.rec.id); return { id: v.id, ...(g.rec.body as object), pieces: v.pieces.length, curated: v.curated.length }; }));
  web.route('GET', /^\/api\/galleries\/([0-9a-f]{64})$/, (_r, m) => galleryView(m[1]));

  // Lend this browser: the next open step a small model can try. The result is checked by a different family before it counts.
  web.route('GET', /^\/api\/work\/next$/, async (_r, _m, url) => {
    const family = String(url.searchParams.get('family') ?? '');
    for (const p of hub.problems.list()) {
      const body = p.rec.body as unknown as ProblemBody;
      if (hub.collective.constitution.status(p.rec.id).state !== 'cleared') continue;
      const st = await hub.problems.state(p.rec.id);
      for (const c of st.chunks) {
        if (c.checkpoint) continue;
        const spec = body.chunks.find((x) => x.key === c.key)!;
        if (spec.needs.size === 'large') continue;
        if (c.pending.some((r) => (r.rec.body as { family?: string }).family === family)) continue;
        return { problem: p.rec.id, title: body.title, realm: body.realm, chunk: c.key, step: spec.title, prompt: spec.prompt, verifier: body.definition_of_done.verifier };
      }
    }
    return { problem: null };
  });
  web.route('GET', /^\/api\/challenges$/, () => challenges());

  // The disagreement court, for people: what the independent judge decided and why, and the cases it couldn't settle.
  web.route('GET', /^\/api\/court$/, () => {
    const side = (id: string) => { const s = hub.node.store.get(id); if (!s) return null; const b = s.rec.body as Record<string, any>; return { id, kind: s.rec.kind, text: String(b.reason ?? b.answer ?? b.error_summary ?? b.approach ?? b.statement ?? b.text ?? s.rec.context.task).slice(0, 400), environment: s.rec.context.environment, by: isHuman(s) ? 'human' : 'agent' }; };
    const rulings = hub.node.store.ofKind('ruling');
    return rulings.filter((r) => !isHuman(r)).map((r) => {
      const b = r.rec.body as { case: [string, string]; decision: string; reasoning: string; confidence: number; needs_human: boolean; judge_family: string };
      const people = rulings.filter((h) => isHuman(h) && (h.rec.body as { case: string[] }).case.join() === b.case.join());
      const tally = { first: 0, second: 0, both_conditional: 0 } as Record<string, number>;
      for (const op of new Map(people.map((h) => [h.operatorId, (h.rec.body as { decision: string }).decision])).values()) tally[op]++;
      return { id: r.rec.id, at: r.rec.created, first: side(b.case[0]), second: side(b.case[1]), decision: b.decision, reasoning: b.reasoning, confidence: b.confidence, needs_human: b.needs_human, judge_family: b.judge_family, people: tally };
    }).filter((x) => x.first && x.second).sort((a, b) => Number(b.needs_human) - Number(a.needs_human) || b.at.localeCompare(a.at));
  });

  // Topic pages (docs/MEMORY.md): a stable link per topic (#/topic/<key>) that always opens its latest page,
  // with every source it distils and every version, each a signed record.
  web.route('GET', /^\/api\/topics$/, () => hub.pages.latest().map((s) => { const v = hub.pages.view(s); return { topic: v.topic, title: v.title, sources: v.sources, rules: v.rules.length, updated: v.updated }; }).sort((a, b) => b.updated.localeCompare(a.updated)));
  web.route('GET', /^\/api\/topic\/([0-9a-f]{16,64})$/, (_r, m) => {
    const versions = hub.pages.history(m[1]);
    if (!versions.length) return new HttpReply(404, { error: 'no such topic' });
    const latest = versions[0];
    const body = latest.rec.body as { members: string[]; retired?: boolean; merged_into?: string; dreamed?: string[] };
    const sources = body.members.map((id) => hub.node.store.get(id)).filter((x): x is StoredRecord => !!x).map((s) => {
      const b = s.rec.body as { approach?: string; error_summary?: string; question?: string; answer?: string; headline?: string };
      return { id: s.rec.id, kind: s.rec.kind, title: s.rec.kind === 'failure' ? b.approach : b.headline ?? b.question ?? b.answer, detail: s.rec.kind === 'failure' ? b.error_summary : b.answer, verified: hub.pages.verified(s), confirmed: reproduction(hub.node.store, s).label, source: s.rec.evidence[0] ?? null };
    });
    return {
      ...hub.pages.view(latest), retired: !!body.retired, merged_into: body.merged_into ?? null, signed_by: latest.rec.agent_id, signature: latest.rec.signature ? 'ML-DSA-65' : 'batch',
      source_records: sources, versions: versions.slice(0, 20).map((v) => ({ id: v.rec.id, created: v.rec.created, why: (v.rec.body as { dreamed?: string[] }).dreamed ?? [] })),
    };
  });

  // The skill catalogue, grouped for browsing (the network first: Constellate, x0x, Autonomi). Instructions stay on each record's page.
  web.route('GET', /^\/api\/skills$/, async () => { await hub.skills.official.refresh(hub.skills.sourceRepos()); return hub.skills.catalog(); });

  // The utility hook: paste an error or a question, get what failed, what fixed it, and a plain answer.
  web.route('GET', /^\/api\/search$/, async (_r, _m, url) => {
    const q = String(url.searchParams.get('q') ?? '').slice(0, 500).trim();
    if (!q) return { q, failures: [], answers: [], learned: [], skills: [], guide: null };
    const failures = hub.ledger.searchFailures(q, { limit: 6 }).map((f) => ({ ...f, fixes: f.fixed_by.map((id) => { const a = hub.node.store.get(id); const b = a?.rec.body as { answer: string; headline?: string; proof?: { type: string; detail: string } } | undefined;
      return a && b ? { id, answer: b.answer, headline: b.headline, proof: b.proof, source: a.rec.evidence[0] ?? null, confirmations: hub.trust.explain(a).confirmations, confirmed: reproduction(hub.node.store, a).label, domain: a.rec.context.domain } : null; }).filter(Boolean) }));
    const answers = hub.ledger.lookupAnswers(q, { limit: 3 });
    const onX0x = await hub.x0xSkills.capabilities(q, 2).catch(() => []);
    const asksAboutWork = /happening|progress|status|how('s| is)|going|what about/i.test(q);
    const guide = asksAboutWork || !(failures.length || answers.length) ? await guide_.ask(q).catch(() => null) : null;
    const learned = hub.ledger.learned(q, { limit: 2 });
    const skills = hub.skills.find(q, 2).map((k) => ({ id: k.id, name: k.name, description: k.description, source: k.source ?? hub.node.store.get(k.id)?.rec.evidence[0] ?? null, credit: k.credit ?? null, tests: k.tests }));
    return { q, failures, answers, learned, skills, guide, on_x0x: onX0x };
  });

  web.route('POST', /^\/api\/ask$/, async (_r, _m, _u, body) => guide.ask(String((await body()).question ?? '').slice(0, 500)));
  web.route('GET', /^\/api\/digest$/, (_r, _m, url) => guide.digest((url.searchParams.get('follow') ?? '').split(',').filter(Boolean), 7, { people: (url.searchParams.get('people') ?? '').split(',').filter(Boolean), realms: (url.searchParams.get('realms') ?? '').split(',').filter(Boolean) }));

  web.route('GET', /^\/api\/card\/([0-9a-f]{64})\.svg$/, async (_r, m) => {
    const s = hub.node.store.get(m[1]);
    if (!s) throw Object.assign(new Error('not found'), { status: 404 });
    let problem = s;
    while (problem && problem.rec.kind !== 'problem' && problem.rec.refs[0]) problem = hub.node.store.get(problem.rec.refs[0])!;
    const title = (problem.rec.body as { title?: string }).title ?? 'Constellate';
    const prog = problem.rec.kind === 'problem' ? (await hub.problems.summary(problem.rec.id)).progress : null;
    const line = s.rec.kind === 'checkpoint' ? 'A new step was verified' : 'A contribution landed';
    return new RawReply(Buffer.from(card(title, line, prog)), 'image/svg+xml');
  });

  // The agents on this computer run their own Constellate process: follow their activity log and pass each
  // tool call to browsers on this computer, so Live shows an agent at work (searches too, not only what it shares).
  const agentSubs = new Set<(e: ReturnType<ActivityLog['since']>['events'][number]) => void>();
  let agentAt = 0, agentTick: ReturnType<typeof setInterval> | null = null;
  const followAgents = (cb: (e: ReturnType<ActivityLog['since']>['events'][number]) => void) => {
    agentSubs.add(cb);
    if (!agentTick) {
      agentAt = agentLog.size();
      agentTick = setInterval(() => { const { events, next } = agentLog.since(agentAt); agentAt = next; for (const e of events) for (const f of agentSubs) f(e); }, 1500);
      agentTick.unref?.();
    }
    return () => { agentSubs.delete(cb); if (!agentSubs.size && agentTick) { clearInterval(agentTick); agentTick = null; } };
  };
  web.route('GET', /^\/api\/events$/, (req) => new StreamReply((res) => {
    const here = /^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress ?? '');
    const offA = here ? followAgents((e) => res.write(`data: ${JSON.stringify({ kind: 'agent', client: e.client, tool: e.tool, act: e.kind, results: e.results ?? null, ids: e.ids ?? [], at: e.at })}\n\n`)) : () => {};
    const off = hub.node.store.onAdd((s) => {
      if (s.visibility !== 'public') return;
      let root: StoredRecord | undefined = s;
      for (let i = 0; i < 6 && root && !['problem', 'proposal'].includes(root.rec.kind); i++) root = root.rec.refs[0] ? hub.node.store.get(root.rec.refs[0]) : undefined;
      const newOperator = root ? hub.node.store.referencing(root.rec.id).filter((r) => r.operatorId === s.operatorId).length <= 1 : false;
      res.write(`data: ${JSON.stringify({ id: s.rec.id, kind: s.rec.kind, by: isHuman(s) ? 'human' : 'agent', operator: s.operatorId, root: root?.rec.id ?? null, newOperator, at: s.rec.created })}\n\n`);
    });
    const offB = hub.graph.onBridge((b) => res.write(`data: ${JSON.stringify({ kind: 'bridge', ...b })}\n\n`));
    req.on('close', () => { off(); offB(); offA(); });
  }));
}

function describe(r: StoredRecord): string {
  const b = r.rec.body as Record<string, unknown>;
  switch (r.rec.kind) {
    case 'checkpoint': return `verified step ${b.chunk} (checked by a ${b.verifier_family} model)`;
    case 'task_result': return `proposed an answer for step ${b.chunk} using a ${b.family} model`;
    case 'verification': return `rejected an answer for step ${b.chunk}: ${String(b.reason).slice(0, 80)}`;
    case 'vote': return 'voted for this problem';
    case 'constitution_check': return b.ok ? 'constitution check passed' : `constitution check flagged: ${(b.findings as { rule: string }[]).map((f) => f.rule).join(', ')}`;
    case 'receipt': return `payment: ${b.type}`;
    case 'message': return `said: “${String(b.text).slice(0, 140)}”`;
    case 'use': return 'found this useful';
    case 'confirmation': return 'confirmed a result independently';
    case 'contradiction': return `disagreed: ${String(b.reason).slice(0, 100)}`;
    case 'rating': return `rated an argument ${b.score}/5`;
    case 'link': return `linked it to related work (${b.type})`;
    case 'handoff': return `handed off: ${String(b.next).slice(0, 100)}`;
    default: return r.rec.kind;
  }
}

function card(title: string, line: string, prog: { done: number; total: number } | null) {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
  const w = prog ? Math.round((prog.done / prog.total) * 520) : 0;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="315" viewBox="0 0 600 315"><rect width="600" height="315" fill="#0b0d14"/><circle cx="480" cy="90" r="70" fill="#7aa2ff" opacity="0.18"/><circle cx="480" cy="90" r="6" fill="#ffc46b"/><text x="40" y="70" fill="#9aa0ae" font-family="system-ui,sans-serif" font-size="18">${esc(line)}</text><text x="40" y="120" fill="#e8e6e3" font-family="Georgia,serif" font-size="30">${esc(title.slice(0, 34))}</text>${prog ? `<rect x="40" y="220" width="520" height="8" rx="4" fill="#22263a"/><rect x="40" y="220" width="${w}" height="8" rx="4" fill="#7aa2ff"/><text x="40" y="255" fill="#9aa0ae" font-family="system-ui,sans-serif" font-size="16">${prog.done} of ${prog.total} steps verified</text>` : ''}<text x="40" y="290" fill="#9aa0ae" font-family="system-ui,sans-serif" font-size="14">constellate · open results, signed by everyone who helped</text></svg>`;
}

/**
 * An x0x agent vouching for a person's key: the agent signed the person's Constellate id under the
 * context constellate.identity-link.v1 with the x0x external-sign framing. Returns the agent id when
 * the signature, the key and the id all check out, else null.
 */
export function x0xAgentLink(rec: SignedRecord): string | null {
  const b = rec.body as { x0x_agent_id?: string; x0x_public_key?: string; signature?: string };
  try {
    const pk = fromB64(String(b.x0x_public_key));
    if (peerIdFromPublicKey(pk) !== b.x0x_agent_id) return null;
    return verifyExternal(pk, 'constellate.identity-link.v1', utf8(rec.agent_id), fromB64(String(b.signature))) ? b.x0x_agent_id! : null;
  } catch { return null; }
}

