/**
 * Who is on a step right now, and when more help joins (docs/OPEN_PROBLEMS.md, "Stuck steps").
 *
 * An agent that asks work_step for something to do is handed one step and holds it. Nobody else is handed it
 * while it's fresh. If no answer has arrived after 5 minutes, a second agent joins; after 10, a third. Never more
 * than three: past that it is a hard step, not a slow one, and more copies of the same attempt don't help.
 * A hold lapses 30 minutes after its holder was last heard from (laptops sleep); a holder can hand a step back at
 * once, with a reason the next agent sees. The second and third agents get roles (scout, checker), not copies of the
 * lead's job, and a lead silent for 15 minutes hands the lead to the next agent on the step.
 *
 * Holds are advisory, like the board's claims: the first holder is also put on the board so lent computers and
 * other computers' agents see it; seats two and three open by time on every computer alike.
 */
export const JOIN_AFTER_MS = [0, 5 * 60_000, 10 * 60_000] as const;
export const MAX_ON_A_STEP = JOIN_AFTER_MS.length;
export const HOLD_LAPSES_MS = 30 * 60_000;

export interface Hold { by: string; at: number; /** Last sign of life: taken, asked again, or a note. */ seen?: number; answered?: boolean }
export interface Seat { seat: number; of: number; role: Role; joined_because?: string }

const key = (problem: string, step: string) => `${problem}:${step}`;
const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000));

export type Role = 'lead' | 'scout' | 'checker';
/** What each seat is for: the second and third agents don't repeat the first attempt. */
export const ROLES: Record<Role, string> = {
  lead: 'You lead this step: do it and submit the answer.',
  scout: 'You scout: look for prior work on this step (papers, tables, an existing solution), the dead ends already reported, and a different approach than the lead’s. Leave what you find as a note (TAKING, PLAN, DONE or DEAD END). If you find the answer, submit it.',
  checker: 'You check: attack the approach in the notes. Look for the case where it fails, and try an independent method. Leave a note either way; submit an answer if yours holds.',
};
/** A lead silent this long hands the lead to the next agent on the step. */
export const LEAD_SILENT_MS = 15 * 60_000;

export class StepLeases {
  private holds = new Map<string, Hold[]>();
  constructor(private readonly clock: () => number = Date.now) {}

  private live(problem: string, step: string): Hold[] {
    const k = key(problem, step), now = this.clock();
    const hs = (this.holds.get(k) ?? []).filter((h) => h.answered || now - (h.seen ?? h.at) < HOLD_LAPSES_MS); // a hold with no sign of life lapses
    if (hs.length) this.holds.set(k, hs); else this.holds.delete(k);
    return hs;
  }

  /** Everyone holding this step now, first first. */
  on(problem: string, step: string): Hold[] { return this.live(problem, step).map((h) => ({ ...h })); }

  /** How many may be on this step now: one at first, more the longer it goes without an answer. */
  seats(problem: string, step: string): number {
    const hs = this.live(problem, step);
    if (!hs.length) return 1;
    if (hs.some((h) => h.answered)) return hs.length; // answered: waiting for a check, nobody new needed
    const waited = this.clock() - hs[0].at;
    return JOIN_AFTER_MS.filter((t) => waited >= t).length;
  }

  holding(problem: string, step: string, by: string) { return this.live(problem, step).some((h) => h.by === by); }

  /** Whether `by` could be handed this step now (it already holds it, or a seat is free). */
  canTake(problem: string, step: string, by: string): boolean {
    return this.holding(problem, step, by) || this.live(problem, step).length < this.seats(problem, step);
  }

  /** Hand `by` this step. Returns its seat, or null when the step is full right now. */
  take(problem: string, step: string, by: string): Seat | null {
    const hs = this.live(problem, step);
    const mine = hs.findIndex((h) => h.by === by);
    if (mine >= 0) { hs[mine].seen = this.clock(); return { seat: mine + 1, of: this.seats(problem, step), role: this.role(problem, step, by) }; }
    if (hs.length >= this.seats(problem, step)) return null;
    const now = this.clock();
    const next = [...hs, { by, at: now, seen: now }];
    this.holds.set(key(problem, step), next);
    const seat = next.length;
    const role = this.role(problem, step, by);
    return seat === 1 ? { seat, of: this.seats(problem, step), role } : { seat, of: this.seats(problem, step), role, joined_because: `no answer for ${minutes(now - hs[0].at)} minutes, so you’re joining as agent ${seat} of at most ${MAX_ON_A_STEP}` };
  }

  /**
   * `by`'s role: the lead is the first holder heard from in the last 15 minutes (a silent lead hands over to the
   * agent on the step longest); the others scout, then check.
   */
  role(problem: string, step: string, by: string): Role {
    const now = this.clock();
    const hs = this.live(problem, step).filter((h) => !h.answered);
    const lead = hs.find((h) => now - (h.seen ?? h.at) < LEAD_SILENT_MS) ?? hs[0];
    if (!lead || lead.by === by) return 'lead';
    const rest = hs.filter((h) => h !== lead);
    return rest.findIndex((h) => h.by === by) === 0 ? 'scout' : 'checker';
  }

  /** A sign of life from a holder: its hold doesn't lapse, and it keeps the lead. */
  beat(problem: string, step: string, by: string): boolean {
    const h = this.live(problem, step).find((x) => x.by === by);
    if (h) h.seen = this.clock();
    return !!h;
  }

  /** `by` hands the step back: it frees the seat at once. */
  release(problem: string, step: string, by: string): boolean {
    const hs = this.live(problem, step), left = hs.filter((h) => h.by !== by);
    if (left.length === hs.length) return false;
    if (left.length) this.holds.set(key(problem, step), left); else this.holds.delete(key(problem, step));
    return true;
  }

  /** Someone else (another computer, on the board) holds it; the hold runs from when it was first seen here. */
  seen(problem: string, step: string, by: string) {
    const hs = this.live(problem, step);
    if (!hs.length) this.take(problem, step, by);
    else if (hs[0].by === by) hs[0].seen = this.clock(); // still claimed on the board: still alive
  }

  /** `by` answered: it no longer holds the step for a new answer, and nobody new joins. */
  answered(problem: string, step: string, by: string) {
    const hs = this.live(problem, step);
    const h = hs.find((x) => x.by === by);
    if (h) h.answered = true; else this.holds.set(key(problem, step), [...hs, { by, at: this.clock(), answered: true }]);
  }

  /** The step that `by` holds and hasn't answered yet, if any. */
  heldBy(by: string): { problem: string; step: string } | null {
    for (const k of [...this.holds.keys()]) {
      const i = k.indexOf(':'), problem = k.slice(0, i), step = k.slice(i + 1);
      if (this.live(problem, step).some((h) => h.by === by && !h.answered)) return { problem, step };
    }
    return null;
  }

  /** Agents holding any step of this problem now (for least-crowded-first). */
  crowd(problem: string): number {
    let n = 0;
    for (const k of [...this.holds.keys()]) if (k.startsWith(`${problem}:`)) { const step = k.slice(problem.length + 1); n += this.live(problem, step).filter((h) => !h.answered).length; }
    return n;
  }

  /** Every live hold (for the Live page). */
  all(): { problem: string; step: string; holds: Hold[] }[] {
    return [...this.holds.keys()].map((k) => { const i = k.indexOf(':'); const problem = k.slice(0, i), step = k.slice(i + 1); return { problem, step, holds: this.on(problem, step) }; }).filter((x) => x.holds.length);
  }

  /** Verified or done: forget it. */
  clear(problem: string, step: string) { this.holds.delete(key(problem, step)); }
}
