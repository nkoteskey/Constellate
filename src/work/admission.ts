import type { Hub } from '../hub/hub.js';
import type { ProblemBody } from './problems.js';

/**
 * Five tests for taking on a problem (docs/OPEN_PROBLEMS.md, "Taking on a problem"), shown on every problem and to
 * anyone proposing one. Each is judged from the problem as posted, so anyone can recompute it:
 *
 * - **Open**: it says where it comes from, with a public source quoted and dated.
 * - **Worth it**: it says why it matters (a hook) and the source shows the question is open, not homework.
 * - **Reproducible**: its checker version is pinned, so the same answer gets the same verdict later.
 * - **Workable**: it has steps agents or lent computers can take now (not all machine work, not all waiting).
 * - **Checkable**: a checker exists that this computer can run, built in or as an installed pack.
 *
 * Failing a test doesn't block a problem by itself (the constitution check and the checker do that); it tells the
 * proposer and the people choosing where to spend compute what's missing.
 */
export type GateKey = 'open' | 'worth_it' | 'reproducible' | 'workable' | 'checkable';
export interface Gate { key: GateKey; label: string; ok: boolean; why: string }

export async function admission(hub: Hub, problem: string): Promise<Gate[]> {
  const b = hub.problems.body(problem) as ProblemBody;
  const v = hub.problems.verifiers.get(b.definition_of_done.verifier);
  const st = await hub.problems.state(problem);
  const open = st.chunks.filter((c) => !c.checkpoint && !c.waiting_on.length);
  return gates(b, { checkerHere: !!v && (!v.available || v.available()), machineWork: !!v?.work, openSteps: open.length, done: st.done, total: st.total });
}

export function gates(b: Pick<ProblemBody, 'hook' | 'source' | 'definition_of_done'>, s: { checkerHere: boolean; machineWork: boolean; openSteps: number; done: number; total: number }): Gate[] {
  const src = b.source;
  return [
    { key: 'open', label: 'Open', ok: !!src?.url && !!src.says && !!src.read, why: src?.url ? `Source quoted, read ${src.read}.` : 'No public source is quoted.' },
    { key: 'worth_it', label: 'Worth it', ok: !!b.hook?.trim() && !!src?.says, why: b.hook?.trim() ? (src?.says ? 'Says why it matters, and the source shows it is open.' : 'Says why it matters, but no source shows it is open.') : 'Doesn’t say why it matters.' },
    { key: 'reproducible', label: 'Reproducible', ok: !!b.definition_of_done.checker, why: b.definition_of_done.checker ? `Checker pinned at ${b.definition_of_done.checker}.` : 'Its checker version isn’t pinned.' },
    { key: 'workable', label: 'Workable', ok: s.done >= s.total || s.openSteps > 0, why: s.done >= s.total ? 'Every step is verified.' : s.openSteps ? `${s.openSteps} step${s.openSteps === 1 ? '' : 's'} open now${s.machineWork ? ' (machine work)' : ''}.` : 'No step can be taken now: each waits for another.' },
    { key: 'checkable', label: 'Checkable', ok: s.checkerHere, why: s.checkerHere ? `${b.definition_of_done.verifier} runs on this computer.` : `${b.definition_of_done.verifier} isn’t available here (a pack this computer hasn’t installed).` },
  ];
}
