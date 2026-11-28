import type { Hub } from '../hub/hub.js';
import type { StoredRecord } from '../store/records.js';
import type { ProblemBody, ChunkSpec } from './problems.js';

/**
 * Splitting a hard step (docs/OPEN_PROBLEMS.md, "Splitting a step"). An agent that sees how a step breaks into
 * smaller pieces proposes 2–4 parts, each with its own check for the problem's checker: sub-lemmas for a proof,
 * sub-questions for a map, smaller cases for a search. The rules keep it honest:
 *
 * - each part is checked by the same checker as the step, and its check is accepted by that checker;
 * - no part may be the step again (the same check) or restate it (its prompt containing the step's);
 * - parts differ from each other;
 * - the split passes the constitution check, and opens only once someone on another computer seconds it
 *   (records_confirm on the split): one agent can't fill a problem with busywork.
 *
 * Seconded parts become steps of their own right after their parent (keys like "one/s1.2"), worked, checked and
 * credited like any step, but not counted in the problem's progress. The splitter earns half the credit of each
 * part that is verified, on top of its solver's. When the parent step is verified, its parts close.
 */
export const MIN_PARTS = 2, MAX_PARTS = 4;
export interface Part { title: string; prompt: string; check: Record<string, unknown> }
export interface SplitBody { type: 'split'; problem: string; step: string; parts: Part[]; why: string }

const clip = (s: unknown, n: number) => String(s ?? '').trim().slice(0, n);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** Checkers say "the check needs …" (and similar) when the step's check itself is wrong. */
const SPEC_ERROR = /the check needs|the check's|the check’s|q must be|needs "poly"|ring is|not irreducible|is one of/;

export const isSplit = (r: StoredRecord) => r.rec.kind === 'proposal' && (r.rec.body as { type?: string }).type === 'split';

/** Splits of a problem in the order they were posted, with whether each has been seconded. */
export function splitsOf(hub: Hub, problem: string): { rec: StoredRecord; body: SplitBody; seconded: boolean }[] {
  return hub.node.store.referencing(problem, 'proposal').filter(isSplit)
    .sort((a, b) => a.rec.created.localeCompare(b.rec.created) || a.rec.id.localeCompare(b.rec.id))
    .map((rec) => ({ rec, body: rec.rec.body as unknown as SplitBody, seconded: hub.node.store.referencing(rec.rec.id, 'confirmation').some((c) => c.operatorId !== rec.operatorId) }));
}

/** The steps seconded splits add, each right after its parent's other parts. */
export function splitChunks(hub: Hub, problem: string, base: ProblemBody): (ChunkSpec & { part_of: string; from_split: string })[] {
  const out: (ChunkSpec & { part_of: string; from_split: string })[] = [];
  const n = new Map<string, number>();
  for (const s of splitsOf(hub, problem)) {
    if (!s.seconded || !base.chunks.some((c) => c.key === s.body.step && !(c as { part_of?: string }).part_of)) continue;
    const k = (n.get(s.body.step) ?? 0) + 1; n.set(s.body.step, k);
    s.body.parts.forEach((p, i) => out.push({ key: `${s.body.step}/s${k}.${i + 1}`.slice(0, 64), title: p.title, prompt: `${p.prompt}\n\n(Part ${i + 1} of ${s.body.parts.length} of step "${s.body.step}", from a split: ${s.body.why})`, check: p.check, needs: { size: 'any' }, after: [], part_of: s.body.step, from_split: s.rec.rec.id }));
  }
  return out;
}

/** Propose a split of a step. Published, then waits for a second. */
export async function proposeSplit(hub: Hub, a: { problem: string; step: string; parts: unknown; why: string }) {
  const p = hub.problems.get(a.problem);
  if (!p) throw new Error('unknown problem');
  const base = p.rec.body as unknown as ProblemBody;
  const parent = base.chunks.find((c) => c.key === a.step);
  if (!parent) throw new Error(`no step "${a.step}" in this problem`);
  const st = await hub.problems.state(a.problem);
  if (st.chunks.find((c) => c.key === a.step)?.checkpoint) throw new Error('this step is already verified');
  const v = hub.problems.verifiers.get(base.definition_of_done.verifier);
  if (!v || v.work) throw new Error('this problem’s steps can’t be split: the machine does them');
  const raw = Array.isArray(a.parts) ? a.parts : [];
  if (raw.length < MIN_PARTS || raw.length > MAX_PARTS) throw new Error(`a split has ${MIN_PARTS} to ${MAX_PARTS} parts`);
  const why = clip(a.why, 600);
  if (why.length < 20) throw new Error('say in answer how the parts together settle the step (a sentence or two)');
  const parts: Part[] = [];
  for (const [i, x] of (raw as Record<string, unknown>[]).entries()) {
    const title = clip(x?.title, 200), prompt = clip(x?.prompt, 4000);
    const check = x?.check && typeof x.check === 'object' && !Array.isArray(x.check) ? x.check as Record<string, unknown> : null;
    if (!title || prompt.length < 20 || !check) throw new Error(`part ${i + 1} needs a title, a prompt and a check`);
    if (same(check, parent.check)) throw new Error(`part ${i + 1} is the step itself (the same check): a part must be smaller`);
    if (prompt.includes(parent.prompt.slice(0, 200))) throw new Error(`part ${i + 1} restates the step; say what the smaller piece is`);
    if (parts.some((q) => same(q.check, check))) throw new Error(`parts ${parts.findIndex((q) => same(q.check, check)) + 1} and ${i + 1} are the same`);
    const probe = await v.check(check, '');
    if (SPEC_ERROR.test(probe.detail)) throw new Error(`part ${i + 1}: ${probe.detail}`);
    parts.push({ title, prompt, check });
  }
  const cc = await hub.collective.constitution.checkText([why, ...parts.map((q) => `${q.title}\n${q.prompt}`)].join('\n\n'), base.realm);
  if (!cc.ok) throw new Error(`the constitution check stopped this split: ${cc.findings.map((f) => f.rule).join(', ')}`);
  const body: SplitBody = { type: 'split', problem: a.problem, step: a.step, parts, why };
  const { record } = await hub.node.submit({ kind: 'proposal', context: { task: `${base.title} / ${a.step}: split`, domain: [base.realm], environment: '' }, body: body as unknown as Record<string, unknown>, refs: [a.problem] }, { publish: true });
  return { split: record.id, parts: parts.length };
}
