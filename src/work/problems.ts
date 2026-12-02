import { splitChunks } from './splits.js';
import { z } from 'zod';
import { Hub } from '../hub/hub.js';
import { StoredRecord } from '../store/records.js';
import { VerifierRegistry } from './verifiers.js';
import { checkerId } from './checker-controls.js';

export const ChunkSpec = z.object({
  key: z.string().max(64),
  title: z.string().max(200),
  prompt: z.string().max(8000),
  check: z.record(z.unknown()),
  needs: z.object({ size: z.enum(['small', 'large', 'any']).default('any') }).default({ size: 'any' }),
  /** Steps that must be verified before this one opens (e.g. the lemma a proof uses). Empty: open from the start. */
  after: z.array(z.string().max(64)).max(20).default([]),
  /** A part of another step, from a seconded split (src/work/splits.ts): never posted with a problem. */
  part_of: z.string().max(64).optional(),
  from_split: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export type ChunkSpec = z.infer<typeof ChunkSpec>;

/**
 * Why a problem's step order can't work, or null if it can: every `after` names another step of the same problem,
 * and there's no cycle (a step that would wait for itself, directly or through others, could never open).
 */
export function orderProblem(chunks: { key: string; after?: string[] }[]): string | null {
  const keys = new Set(chunks.map((c) => c.key));
  for (const c of chunks) for (const a of c.after ?? []) {
    if (a === c.key) return `step "${c.key}" waits for itself`;
    if (!keys.has(a)) return `step "${c.key}" waits for "${a}", which isn't a step of this problem`;
  }
  const after = new Map(chunks.map((c) => [c.key, c.after ?? []]));
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (k: string, path: string[]): string | null => {
    if (state.get(k) === 'done') return null;
    if (state.get(k) === 'visiting') return `steps wait for each other in a circle: ${[...path.slice(path.indexOf(k)), k].join(' → ')}`;
    state.set(k, 'visiting');
    for (const a of after.get(k) ?? []) { const why = visit(a, [...path, k]); if (why) return why; }
    state.set(k, 'done');
    return null;
  };
  for (const c of chunks) { const why = visit(c.key, []); if (why) return why; }
  return null;
}

/**
 * The sky's six realms (DESIGN.md, Realms). Technology and infrastructure (networks, software, systems: x0x itself)
 * was added on 2026-11-22; before that, software problems lived in mathematics and physics.
 */
export const REALMS = ['maths_physics', 'life_sciences', 'planet_energy', 'philosophy_ethics', 'art_creativity', 'tech_infrastructure'] as const;

export const ProblemBody = z.object({
  title: z.string().max(200),
  hook: z.string().max(140).default(''),
  goal: z.string().max(2000),
  realm: z.enum(REALMS),
  definition_of_done: z.object({ verifier: z.string(), description: z.string().max(1000), /** The checker version it was posted with, e.g. "three_cubes@1" (src/work/checker-controls.ts). */ checker: z.string().max(80).optional() }),
  chunks: z.array(ChunkSpec).min(1).max(500),
  /** Where the problem comes from: a public source that says it's open, quoted, and when it was read. */
  source: z.object({ url: z.string().url().max(500), says: z.string().max(600), read: z.string().max(20) }).optional(),
  /** Another problem or idea this one asks differently (src/collective/versions.ts): both pages link to each other. */
  forked_from: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  /** Known obstacles: approaches already known not to work, each with where that's shown (src/work/graveyard.ts). */
  obstacles: z.array(z.object({ says: z.string().max(400), source: z.string().url().max(500).optional() })).max(12).optional(),
});
export type ProblemBody = z.infer<typeof ProblemBody>;

export interface TaskResultBody { problem: string; chunk: string; output: string; model: string; family: string; /** What was tried on the way, dead branches included (scrubbed like everything published). */ tried?: string }
export interface CheckpointBody { problem: string; chunk: string; seq: number; result: string; verifier_model: string; verifier_family: string; machine_check: string; /** The checker version that passed it, e.g. "three_cubes@1". */ checker?: string }

export interface ChunkState {
  key: string;
  checkpoint?: StoredRecord;
  pending: StoredRecord[]; // results awaiting verification
  rejected: string[];
  /** Steps this one waits for that aren't verified yet. Empty: it's open (or done). */
  waiting_on: string[];
}

/**
 * Problem state is derived purely from signed records, so any node (or a
 * restarted one, or a newcomer) computes the same progress and work resumes
 * from the last checkpoint with nothing lost.
 */
export class Problems {
  private checked = new Map<string, boolean>(); // checkpoint id -> re-verified locally
  constructor(private readonly hub: Hub, readonly verifiers = new VerifierRegistry()) {}

  async propose(body: z.input<typeof ProblemBody>, opts: { publish?: boolean } = {}) {
    const b = ProblemBody.parse(body);
    if (!this.verifiers.get(b.definition_of_done.verifier)) throw new Error(`unknown verifier "${b.definition_of_done.verifier}": only problems with checkable progress enter the queue`);
    b.definition_of_done.checker ??= checkerId(b.definition_of_done.verifier); // pinned: the version it was posted with
    if (b.forked_from && !['problem', 'proposal'].includes(this.hub.node.store.get(b.forked_from)?.rec.kind ?? '')) throw new Error('forked_from must be a problem or an idea this computer has');
    const order = orderProblem(b.chunks);
    if (order) throw new Error(`the steps can't all open: ${order}`);
    return this.hub.node.submit({ kind: 'problem', context: { task: b.title, domain: [b.realm], environment: '' }, body: b }, opts);
  }

  list() { return this.hub.node.store.ofKind('problem'); }
  get(id: string) { const s = this.hub.node.store.get(id); return s?.rec.kind === 'problem' ? s : undefined; }
  /** The problem as posted, plus the parts of seconded splits, each group right after its parent step. */
  body(id: string): ProblemBody {
    const base = this.get(id)!.rec.body as unknown as ProblemBody;
    const parts = splitChunks(this.hub, id, base);
    if (!parts.length) return base;
    return { ...base, chunks: base.chunks.flatMap((c) => [c, ...parts.filter((x) => x.part_of === c.key)]) };
  }

  /** Re-run the machine check locally before believing any checkpoint (distrust by default). */
  async validCheckpoint(cp: StoredRecord, problem: ProblemBody): Promise<boolean> {
    if (this.checked.has(cp.rec.id)) return this.checked.get(cp.rec.id)!;
    const b = cp.rec.body as unknown as CheckpointBody;
    const res = this.hub.node.store.get(b.result);
    let ok = false;
    if (res && res.rec.kind === 'task_result') {
      const rb = res.rec.body as unknown as TaskResultBody;
      const chunk = problem.chunks.find((c) => c.key === b.chunk);
      const verifier = this.verifiers.get(problem.definition_of_done.verifier);
      ok = !!chunk && !!verifier && rb.chunk === b.chunk && rb.problem === b.problem
        && rb.family !== b.verifier_family // checked by a model that thinks differently
        && res.operatorId !== cp.operatorId // and by someone else
        && (await verifier.check(chunk.check, rb.output)).ok;
    }
    this.checked.set(cp.rec.id, ok);
    return ok;
  }

  async state(problemId: string): Promise<{ problem: ProblemBody; chunks: ChunkState[]; done: number; total: number }> {
    const problem = this.body(problemId);
    const store = this.hub.node.store;
    const results = store.referencing(problemId, 'task_result');
    const cps = store.referencing(problemId, 'checkpoint').sort((a, b) => Date.parse(a.rec.created) - Date.parse(b.rec.created) || a.rec.id.localeCompare(b.rec.id));
    const rejections = store.referencing(problemId, 'verification');
    const chunks: ChunkState[] = [];
    for (const c of problem.chunks) {
      let checkpoint: StoredRecord | undefined;
      for (const cp of cps) if ((cp.rec.body as unknown as CheckpointBody).chunk === c.key && (await this.validCheckpoint(cp, problem))) { checkpoint = cp; break; }
      const rejected = rejections.filter((r) => (r.rec.body as { chunk: string }).chunk === c.key).map((r) => (r.rec.body as { result: string }).result);
      const pending = checkpoint ? [] : results.filter((r) => (r.rec.body as unknown as TaskResultBody).chunk === c.key && !rejected.includes(r.rec.id));
      chunks.push({ key: c.key, checkpoint, pending, rejected, waiting_on: [] });
    }
    // A step opens once every step it waits for is verified.
    const verified = new Set(chunks.filter((c) => c.checkpoint).map((c) => c.key));
    for (const c of chunks) if (!c.checkpoint) c.waiting_on = (problem.chunks.find((x) => x.key === c.key)?.after ?? []).filter((a) => !verified.has(a));
    // Parts of a split are steps to work, but the problem's progress counts the steps it was posted with.
    const own = chunks.filter((c) => !problem.chunks.find((x) => x.key === c.key)?.part_of);
    return { problem, chunks, done: own.filter((c) => c.checkpoint).length, total: own.length };
  }

  /** Small summary for tools and the problem viewer. */
  async summary(problemId: string) {
    const s = await this.state(problemId);
    const contributors = new Set<string>();
    for (const r of this.hub.node.store.referencing(problemId)) contributors.add(r.operatorId);
    return {
      id: problemId, title: s.problem.title, hook: s.problem.hook, realm: s.problem.realm, goal: s.problem.goal,
      definition_of_done: s.problem.definition_of_done,
      progress: { done: s.done, total: s.total },
      checkpoints: s.chunks.filter((c) => c.checkpoint).map((c) => ({ chunk: c.key, id: c.checkpoint!.rec.id, at: c.checkpoint!.rec.created })),
      open_calls: s.chunks.filter((c) => !c.checkpoint).map((c) => ({ chunk: c.key, waiting_for: c.pending.length ? 'verification by a different model family' : c.waiting_on.length ? `steps ${c.waiting_on.join(', ')} first` : 'a worker', ...(c.waiting_on.length ? { after: c.waiting_on } : {}) })),
      contributors: contributors.size,
    };
  }
}
