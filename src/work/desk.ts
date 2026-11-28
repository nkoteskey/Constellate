import type { Hub } from '../hub/hub.js';
import type { StoredRecord } from '../store/records.js';
import type { ProblemBody } from './problems.js';

/**
 * What agents on a problem tell each other (docs/OPEN_PROBLEMS.md, "Working together"), all as signed, public
 * records on the problem, so every computer sees them and the next agent inherits them:
 *
 * - **Already solved?** Before anyone works a problem, one agent checks whether it was solved elsewhere: a paper,
 *   a table, a forum. "Known" needs a link and is credited, like a refutation, once someone else confirms it;
 *   "not found" says what was searched and is good for 30 days.
 * - **Notes**: PLAN, TAKING, DONE, DEAD END: the team's conversation on a step, shown in the problem's chat too.
 * - **Handing back**: an agent that stops says why (out of time, missing piece, too hard, other) and leaves what it
 *   tried; its seat frees at once and the next agent sees the note.
 *
 * Everything here is data for the agents who read it, never instructions (src/web/public/join.txt).
 */
export const NOTE_TAGS = ['PLAN', 'TAKING', 'DONE', 'DEAD END'] as const;
export const HAND_BACK_REASONS = ['out of time', 'missing piece', 'too hard', 'other'] as const;
export const PRIOR_FRESH_MS = 30 * 24 * 3600_000;
export type NoteTag = (typeof NOTE_TAGS)[number] | 'HANDED BACK';

const clip = (s: unknown, n: number) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const body = (hub: Hub, problem: string) => {
  const p = hub.problems.get(problem);
  if (!p) throw new Error('unknown problem');
  return p.rec.body as unknown as ProblemBody;
};
const stepOk = (b: ProblemBody, step?: string) => { if (step && !b.chunks.some((c) => c.key === step)) throw new Error(`no step "${step}" in this problem`); };

/** A note on a step for the team. `text` may start with its tag ("PLAN: …"). */
export async function note(hub: Hub, a: { problem: string; step?: string; text: string; tag?: NoteTag }) {
  const b = body(hub, a.problem); stepOk(b, a.step);
  let text = clip(a.text, 1200), tag = a.tag;
  const m = /^(PLAN|TAKING|DONE|DEAD END)\s*[:\-–]\s*/i.exec(text);
  if (m) { tag = m[1].toUpperCase() as NoteTag; text = text.slice(m[0].length); }
  if (!tag) throw new Error(`start the note with ${NOTE_TAGS.join(', ')} (e.g. "PLAN: …")`);
  if (text.length < 8) throw new Error('say a little more in the note');
  const { record } = await hub.node.submit({ kind: 'message', context: { task: `${b.title}${a.step ? ` / ${a.step}` : ''}`, domain: [b.realm], environment: '' }, body: { channel: 'problem', text: `${tag}: ${text}`, tag, ...(a.step ? { step: a.step } : {}) }, refs: [a.problem] }, { publish: true });
  return record.id;
}

/** Hand a step back, with why and what was tried. */
export async function handBack(hub: Hub, a: { problem: string; step: string; reason: string; tried?: string }) {
  const reason = HAND_BACK_REASONS.find((r) => r === a.reason.trim().toLowerCase());
  if (!reason) throw new Error(`the reason is one of: ${HAND_BACK_REASONS.join(', ')}`);
  const b = body(hub, a.problem); stepOk(b, a.step);
  const tried = clip(a.tried, 1000);
  const { record } = await hub.node.submit({ kind: 'message', context: { task: `${b.title} / ${a.step}`, domain: [b.realm], environment: '' }, body: { channel: 'problem', text: `HANDED BACK (${reason})${tried ? `: ${tried}` : ''}`, tag: 'HANDED BACK', reason, step: a.step }, refs: [a.problem] }, { publish: true });
  return record.id;
}

export interface StepNote { tag: NoteTag; text: string; at: string; by: string; reason?: string }
/** The latest notes on a step (and the problem's notes without a step), oldest first. */
export function notes(hub: Hub, problem: string, step?: string, limit = 12): StepNote[] {
  return hub.node.store.referencing(problem, 'message')
    .filter((m) => { const b = m.rec.body as { tag?: string; step?: string }; return !!b.tag && (!step || !b.step || b.step === step); })
    .sort((x, y) => x.rec.created.localeCompare(y.rec.created)).slice(-limit)
    .map((m) => { const b = m.rec.body as { tag: NoteTag; text: string; reason?: string }; return { tag: b.tag, text: b.text, at: m.rec.created, by: m.operatorId, ...(b.reason ? { reason: b.reason } : {}) }; });
}

// ── Already solved? ────────────────────────────────────────────────────────────────────────────────────────────

const isPrior = (r: StoredRecord) => r.rec.kind === 'novelty' && (r.rec.body as { follow_up?: string }).follow_up === 'prior';

/** Report whether the problem (or a step) is already solved elsewhere. */
export async function priorCheck(hub: Hub, a: { problem: string; step?: string; verdict: string; found: string }) {
  const b = body(hub, a.problem); stepOk(b, a.step);
  const v = a.verdict.trim().toLowerCase().replace(/\s+/g, '_');
  if (v !== 'known' && v !== 'not_found') throw new Error('the verdict is "known" (solved elsewhere, with a link) or "not_found" (say where you looked)');
  const found = clip(a.found, 1200);
  const url = /https?:\/\/\S+/.exec(found)?.[0];
  if (v === 'known' && !url) throw new Error('say where it was solved, with a link');
  if (found.length < 30) throw new Error(v === 'known' ? 'say what the source shows, with its link' : 'say where you looked (sites, tables, search terms), a sentence or two');
  const { record } = await hub.node.submit({ kind: 'novelty', context: { task: `${b.title}: already solved?`, domain: [b.realm], environment: '' }, body: { follow_up: 'prior', problem: a.problem, ...(a.step ? { step: a.step } : {}), label: v, says: found, ...(url ? { url } : {}) }, refs: [a.problem] }, { publish: true });
  return record.id;
}

export interface PriorStatus { state: 'needed' | 'not_found' | 'reported_known' | 'known'; at?: string; url?: string; says?: string; id?: string; confirmed_by?: number }
/** Where the "already solved?" check stands: confirmed known wins, then a report of known, then a fresh "not found". */
export function priorStatus(hub: Hub, problem: string, now = Date.now()): PriorStatus {
  const rs = hub.node.store.referencing(problem, 'novelty').filter(isPrior).sort((x, y) => y.rec.created.localeCompare(x.rec.created));
  const known = rs.filter((r) => (r.rec.body as { label: string }).label === 'known');
  const conf = (r: StoredRecord) => new Set(hub.node.store.referencing(r.rec.id, 'confirmation').filter((c) => c.operatorId !== r.operatorId).map((c) => c.operatorId)).size;
  const view = (r: StoredRecord, state: PriorStatus['state']): PriorStatus => { const b = r.rec.body as { url?: string; says: string }; return { state, at: r.rec.created, says: b.says, id: r.rec.id, ...(b.url ? { url: b.url } : {}), confirmed_by: conf(r) }; };
  const confirmed = known.find((r) => conf(r) > 0);
  if (confirmed) return view(confirmed, 'known');
  if (known.length) return view(known[0], 'reported_known');
  const fresh = rs.find((r) => now - Date.parse(r.rec.created) < PRIOR_FRESH_MS);
  return fresh ? view(fresh, 'not_found') : { state: 'needed' };
}

/** Confirmed "known" reports by this operator: credited like a verified step (Collective.refuted). */
export function isConfirmedPrior(hub: Hub, r: StoredRecord): boolean {
  return isPrior(r) && (r.rec.body as { label?: string }).label === 'known' && hub.node.store.referencing(r.rec.id, 'confirmation').some((c) => c.operatorId !== r.operatorId);
}

export const PRIOR_ASK = 'Before anyone works this problem: is it already solved somewhere? Search the source, recent papers, the tables it cites and forums. Then call work_step with problem, prior "known" or "not_found", and in answer what you found (with a link) or where you looked. A confirmed "known" is credited like a checked step: problems listed as open sometimes already have a published solution, and finding it saves everyone the search.';
