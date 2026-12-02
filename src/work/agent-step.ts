import type { Hub } from '../hub/hub.js';
import type { TaskResultBody } from './problems.js';
import { familyOf } from '../contributor/catalog.js';
import { clientName } from '../hub/activity.js';
import { obstacles } from './graveyard.js';
import { JOIN_AFTER_MS, MAX_ON_A_STEP, ROLES, type Role } from './step-leases.js';
import { notes, priorStatus, PRIOR_ASK } from './desk.js';
import { splitsOf } from './splits.js';

/**
 * A connected agent (Claude Code, Cursor…) takes a step of a live problem, the same way a lent computer does
 * (src/work/worker.ts): it picks an open step, does the work with its own model, and submits the answer as a
 * signed task_result. A computer running a DIFFERENT model family then checks it, machine check plus its own
 * judgement, before it becomes a verified checkpoint. The agent never sees a step's check (an exact check
 * holds the answer), only how it will be checked; and it can't verify its own work.
 *
 * Only problems the constitution has cleared, only steps nobody has answered yet, and not steps the machine
 * itself does (like rebuilding a Lean proof).
 */
/** Answers are signed records every computer keeps, so they stay small (docs/STORAGE.md). */
export const MAX_ANSWER_CHARS = 20_000;

export interface OpenStep { problem: string; problem_title: string; realm: string; step: string; title: string; prompt: string; checked_by: string; done_means: string; progress: string; known_obstacles?: string[]; already_solved?: string; notes?: string[]; splits_waiting?: string[]; part_of?: string; yours?: string; role?: Role; role_means?: string; others_on_it?: number }
export interface MyStep { problem: string; problem_title: string; step: string; status: 'waiting for a check' | 'verified' | 'rejected'; reason?: string; result: string; at: string }

/** The model family an answer counts as, so a different family checks it. */
export function agentFamily(model?: string, client?: string): string {
  const m = (model ?? '').trim();
  if (m) { const f = familyOf(m); if (f !== 'unknown') return f; }
  const c = (client ?? '').toLowerCase();
  if (c.includes('claude')) return 'claude';
  if (c.includes('codex') || c.includes('openai')) return 'openai';
  if (c.includes('gemini')) return 'gemini';
  return 'agent';
}

export async function openSteps(hub: Hub, opts: { problem?: string; limit?: number; by?: string } = {}): Promise<OpenStep[]> {
  const out: OpenStep[] = [];
  const cons = hub.collective.constitution;
  const leases = hub.stepLeases, by = opts.by ?? '';
  // Steps other computers claimed on the board count as held, from when this computer first saw the claim.
  const board = await hub.board.list().catch(() => []);
  for (const t of board) if (t.state === 'claimed' && t.tags.problem && t.tags.chunk && t.claimed_by && t.claimed_by !== hub.node.agentId) leases.seen(t.tags.problem, t.tags.chunk, `board:${t.claimed_by}`);
  const held = by ? leases.heldBy(by) : null;
  let problems = opts.problem ? hub.problems.list().filter((p) => p.rec.id === opts.problem) : hub.problems.list();
  problems = problems.map((p, i) => ({ p, i, n: leases.crowd(p.rec.id) })).sort((a, b) => a.n - b.n || a.i - b.i).map((x) => x.p); // least crowded first
  if (held) problems = [...problems.filter((p) => p.rec.id === held.problem), ...problems.filter((p) => p.rec.id !== held.problem)]; // the step it holds first
  for (const p of problems) {
    if (cons.status(p.rec.id).state !== 'cleared') continue;
    const prior = priorStatus(hub, p.rec.id);
    if (prior.state === 'known') continue; // solved elsewhere, and someone else confirmed it
    const st = await hub.problems.state(p.rec.id);
    const verifier = hub.problems.verifiers.get(st.problem.definition_of_done.verifier);
    if (!verifier || verifier.work) continue; // the machine does these steps itself
    const ordered = held?.problem === p.rec.id ? [...st.chunks.filter((c) => c.key === held.step), ...st.chunks.filter((c) => c.key !== held.step)] : st.chunks;
    for (const c of ordered) {
      if (c.checkpoint) { leases.clear(p.rec.id, c.key); continue; }
      if (c.waiting_on.length) continue; // not before the steps it waits for
      const spec = st.problem.chunks.find((x) => x.key === c.key)!;
      if (spec.part_of && st.chunks.find((x) => x.key === spec.part_of)?.checkpoint) continue; // its parent is done
      const mineOpen = !!by && leases.holding(p.rec.id, c.key, by) && !leases.on(p.rec.id, c.key).find((h) => h.by === by)?.answered;
      if (!mineOpen && (c.pending.length || !leases.canTake(p.rec.id, c.key, by))) continue; // answered, or enough agents on it for now
      const chunk = st.problem.chunks.find((x) => x.key === c.key)!;
      const step: OpenStep = {
        problem: p.rec.id, problem_title: st.problem.title, realm: st.problem.realm, step: c.key, title: chunk.title,
        prompt: chunk.prompt.slice(0, 6000), checked_by: `${st.problem.definition_of_done.verifier} (by machine), then judged by a model from a different family`,
        done_means: st.problem.definition_of_done.description, progress: `${st.done}/${st.total} verified`,
      };
      const known = obstacles(hub, p.rec.id); // dead ends others already found: don't repeat them
      if (known.length) step.known_obstacles = known.slice(0, 8).map((o) => o.says);
      if (prior.state === 'needed') step.already_solved = PRIOR_ASK;
      else if (prior.state === 'reported_known') step.already_solved = `Someone reports this is already solved (${prior.url}); confirm it with records_confirm on ${prior.id} if the source shows it, or carry on if it doesn't.`;
      const waiting = splitsOf(hub, p.rec.id).filter((x) => x.body.step === c.key && !x.seconded && x.rec.operatorId !== hub.node.operatorId);
      if (waiting.length) step.splits_waiting = waiting.map((x) => `Split ${x.rec.rec.id} into ${x.body.parts.map((q) => `"${q.title}"`).join(', ')}: ${x.body.why} If the parts really settle the step, second it with records_confirm on that id.`);
      if (spec.part_of) step.part_of = spec.part_of;
      const team = notes(hub, p.rec.id, c.key, 8);
      if (team.length) step.notes = team.map((n) => `${n.text} (${n.at.slice(0, 16).replace('T', ' ')})`);
      // The first step listed is handed to this agent: nobody else is given it while it's fresh.
      if (by && !out.length) {
        const seat = leases.take(p.rec.id, c.key, by);
        if (seat) {
          step.yours = seat.seat === 1 ? `Yours for now: nobody else is handed it for ${JOIN_AFTER_MS[1] / 60_000} minutes. If you stop, hand it back (work_step with release and a reason) so the next agent can start at once.` : `Yours too: ${seat.joined_because}.`;
          step.role = seat.role; step.role_means = ROLES[seat.role];
          if (seat.seat === 1) try { await hub.board.claim(await hub.board.ensure(`[${p.rec.id.slice(0, 12)}] ${chunk.title}`, { problem: p.rec.id, chunk: c.key, size: chunk.needs.size }), hub.node.agentId); } catch { /* the board is a hint */ }
        }
      }
      const on = leases.on(p.rec.id, c.key).filter((h) => h.by !== by && !h.answered).length;
      if (on) step.others_on_it = on;
      out.push(step);
      if (out.length >= (opts.limit ?? 3)) return out;
      break; // one step per problem, so the list spans problems
    }
  }
  return out;
}

/** Submit an answer for an open step. Published as a signed result; checked later by a different model family. */
export async function submitStep(hub: Hub, a: { problem: string; step: string; answer: string; model?: string; client?: string; by?: string; tried?: string }) {
  const cons = hub.collective.constitution;
  if (!hub.problems.get(a.problem)) throw new Error('unknown problem');
  // Never cut an answer short: a clipped certificate fails its check for no reason anyone can see.
  if (a.answer.trim().length > MAX_ANSWER_CHARS) throw new Error(`the answer is ${a.answer.trim().length.toLocaleString('en')} characters; at most ${MAX_ANSWER_CHARS.toLocaleString('en')} can be sent as a step's answer (larger certificates need storing by reference, docs/CHECKERS.md)`);
  if (cons.status(a.problem).state !== 'cleared') throw new Error('this problem isn’t cleared by the constitution check, so it isn’t open for work');
  const st = await hub.problems.state(a.problem);
  const c = st.chunks.find((x) => x.key === a.step);
  if (!c) throw new Error(`no step "${a.step}" in this problem`);
  if (c.checkpoint) throw new Error('this step is already verified');
  const by = a.by ?? '';
  const mine = by ? hub.stepLeases.on(a.problem, a.step).find((h) => h.by === by) : undefined;
  if (mine?.answered) throw new Error('you already answered this step and it’s waiting for a check; pick another with work_step');
  // Someone else answered first: still accepted from an agent that was handed the step, so its work isn't wasted.
  if (c.pending.length && (!mine || c.pending.length >= MAX_ON_A_STEP)) throw new Error('someone has already answered this step and it’s waiting for a check; pick another with work_step');
  if (c.waiting_on.length) throw new Error(`this step opens once steps ${c.waiting_on.join(', ')} are verified; pick another with work_step`);
  const verifier = hub.problems.verifiers.get(st.problem.definition_of_done.verifier);
  if (verifier?.work) throw new Error('the machine does this step itself; it isn’t open to agents');
  const answer = a.answer.trim();
  if (!answer) throw new Error('the answer is empty');
  const family = agentFamily(a.model, a.client);
  const model = (a.model?.trim() || a.client || 'agent').slice(0, 80);
  const tried = a.tried?.replace(/\s+/g, ' ').trim().slice(0, 4000);
  const body: TaskResultBody = { problem: a.problem, chunk: a.step, output: answer, model, family, ...(tried ? { tried } : {}) };
  const { record } = await hub.node.submit({ kind: 'task_result', context: { task: `${st.problem.title} / ${a.step}`, domain: [st.problem.realm], environment: model, agent: { client: clientName(a.client) === 'An agent' ? 'Agent' : clientName(a.client), ...(a.model?.trim() ? { model: a.model.trim().slice(0, 80) } : {}) } }, body: body as unknown as Record<string, unknown>, refs: [a.problem] }, { publish: true });
  if (by) hub.stepLeases.answered(a.problem, a.step, by);
  // Tell lent computers the step is taken (advisory, like theirs).
  try { const chunk = st.problem.chunks.find((x) => x.key === a.step)!; await hub.board.claim(await hub.board.ensure(`[${a.problem.slice(0, 12)}] ${chunk.title}`, { problem: a.problem, chunk: a.step, size: chunk.needs.size }), hub.node.agentId); } catch { /* the board is a hint */ }
  return { result: record.id, family };
}

/** This computer's recent answers and how each went. */
export function mySteps(hub: Hub, limit = 8): MyStep[] {
  const me = hub.node.operatorId;
  return hub.node.store.ofKind('task_result').filter((s) => s.operatorId === me).sort((x, y) => y.rec.created.localeCompare(x.rec.created)).slice(0, limit).map((s) => {
    const b = s.rec.body as unknown as TaskResultBody;
    const title = (hub.problems.get(b.problem)?.rec.body as { title?: string } | undefined)?.title ?? '';
    const refs = hub.node.store.referencing(s.rec.id);
    const verified = refs.some((r) => r.rec.kind === 'checkpoint');
    const no = refs.find((r) => r.rec.kind === 'verification' && (r.rec.body as { ok?: boolean }).ok === false);
    return { problem: b.problem, problem_title: title, step: b.chunk, result: s.rec.id, at: s.rec.created, status: verified ? 'verified' : no ? 'rejected' : 'waiting for a check', ...(no && !verified ? { reason: String((no.rec.body as { reason?: string }).reason ?? '').slice(0, 300) } : {}) };
  });
}
