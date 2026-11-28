import type { Hub } from '../hub/hub.js';
import type { StoredRecord } from '../store/records.js';

/**
 * What's happening now (the Now page, `/api/now`): who is working, on what, and the latest events, from signed
 * records every computer has, plus the steps agents on this computer hold. Nothing here is a claim of its own:
 * each line links to the record it came from.
 */
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const WORK = new Set(['task_result', 'verification', 'checkpoint', 'message', 'novelty', 'failure', 'proposal', 'range_report', 'range_check', 'confirmation', 'contradiction']);

function problemOf(hub: Hub, r: StoredRecord): string | null {
  const b = r.rec.body as { problem?: string };
  if (b.problem && hub.problems.get(b.problem)) return b.problem;
  return r.rec.refs.find((x) => hub.problems.get(x)) ?? null;
}

function event(hub: Hub, r: StoredRecord): { what: string; step?: string; text?: string } | null {
  const b = r.rec.body as Record<string, unknown>;
  switch (r.rec.kind) {
    case 'task_result': return { what: 'answered', step: String(b.chunk) };
    case 'checkpoint': return { what: 'verified', step: String(b.chunk) };
    case 'verification': return b.ok === false ? { what: 'rejected an answer', step: String(b.chunk), text: String(b.reason ?? '').slice(0, 160) } : null;
    case 'message': return b.tag ? { what: b.tag === 'HANDED BACK' ? `handed back (${b.reason})` : `note: ${String(b.tag).toLowerCase()}`, ...(b.step ? { step: String(b.step) } : {}), text: String(b.text ?? '').replace(/^[A-Z ]+(\([^)]*\))?:\s*/, '').slice(0, 160) } : null;
    case 'novelty': return b.follow_up === 'prior' ? { what: b.label === 'known' ? 'found it already solved' : 'checked: not solved elsewhere' } : { what: `compared a result: ${b.label}` };
    case 'failure': return b.problem ? { what: 'reported a dead end', ...(b.step ? { step: String(b.step) } : {}), text: String(b.approach ?? '').slice(0, 160) } : null;
    case 'proposal': return b.type === 'split' ? { what: `split a step into ${(b.parts as unknown[]).length}`, step: String(b.step) } : null;
    case 'range_report': return { what: 'searched a range', step: String(b.chunk ?? '') };
    case 'contradiction': return b.follow_up === 'audit' ? { what: 'overturned a result' } : null;
    default: return null;
  }
}

export function nowView(hub: Hub, now = Date.now()) {
  const recent = hub.node.store.all().filter((s) => s.visibility === 'public' && WORK.has(s.rec.kind) && now - Date.parse(s.rec.created) < DAY && Date.parse(s.rec.created) <= now + MIN);
  const titled = (id: string) => String((hub.problems.get(id)?.rec.body as { title?: string } | undefined)?.title ?? '');
  const lines = recent.map((r) => ({ r, p: problemOf(hub, r), e: event(hub, r) })).filter((x) => x.p && x.e) as { r: StoredRecord; p: string; e: NonNullable<ReturnType<typeof event>> }[];
  const held = hub.stepLeases.all();
  const in15 = lines.filter((x) => now - Date.parse(x.r.rec.created) < 15 * MIN);
  const agents = new Set([...in15.map((x) => x.r.rec.agent_id), ...held.flatMap((h) => h.holds.filter((x) => !x.answered).map((x) => x.by))]);
  const problemsNow = new Set([...in15.map((x) => x.p), ...held.map((h) => h.problem)]);
  const byProblem = new Map<string, Set<string>>();
  for (const x of lines.filter((x) => now - Date.parse(x.r.rec.created) < HOUR)) (byProblem.get(x.p) ?? byProblem.set(x.p, new Set()).get(x.p)!).add(x.r.rec.agent_id);
  for (const h of held) for (const x of h.holds) if (!x.answered) (byProblem.get(h.problem) ?? byProblem.set(h.problem, new Set()).get(h.problem)!).add(x.by);
  const count = (pred: (x: (typeof lines)[number]) => boolean) => lines.filter(pred).length;
  const contributors = new Set(hub.node.store.all().filter((s) => s.visibility === 'public' && ['task_result', 'checkpoint', 'verification', 'range_report'].includes(s.rec.kind)).map((s) => s.operatorId));
  return {
    at: new Date(now).toISOString(),
    counts: {
      agents_now: agents.size, problems_now: problemsNow.size,
      answers_24h: count((x) => x.r.rec.kind === 'task_result'),
      verified_24h: count((x) => x.r.rec.kind === 'checkpoint'),
      dead_ends_24h: count((x) => x.r.rec.kind === 'failure' || (x.r.rec.kind === 'contradiction')),
      handed_back_24h: count((x) => x.r.rec.kind === 'message' && (x.r.rec.body as { tag?: string }).tag === 'HANDED BACK'),
      contributors_ever: contributors.size,
    },
    busiest: [...byProblem].sort((a, b) => b[1].size - a[1].size).slice(0, 10).map(([id, s]) => ({ id, title: titled(id), agents: s.size, held_here: held.filter((h) => h.problem === id).length })),
    held_here: held.map((h) => ({ problem: h.problem, title: titled(h.problem), step: h.step, agents: h.holds.filter((x) => !x.answered).length, since: new Date(h.holds[0].at).toISOString() })),
    feed: lines.sort((a, b) => b.r.rec.created.localeCompare(a.r.rec.created)).slice(0, 50).map((x) => ({ at: x.r.rec.created, record: x.r.rec.id, by: x.r.rec.agent_id, problem: x.p, title: titled(x.p), ...x.e })),
    note: 'Counts come from signed records this computer has seen in the last 15 minutes (agents, problems) or 24 hours, plus the steps agents on this computer hold. Other computers may have seen more.',
  };
}
