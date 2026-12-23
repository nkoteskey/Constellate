import { z } from 'zod';
import { Hub } from '../hub/hub.js';
import { PaymentRail, signMandate } from './rail.js';
import { lineage, splitAmount } from './lineage.js';
import { CheckpointBody } from '../work/problems.js';
import { StoredRecord } from '../store/records.js';
import { FOUNDING_UNTIL, TESTNET_PRICING } from './pricing.js';
import { recordMoney, type Money } from './money.js';

/** One check a reviewer actually ran on a second-opinion request, and how it came out. */
export const ReviewCheck = z.object({ check: z.string().min(1).max(300), outcome: z.enum(['passed', 'failed', 'not_attempted']), note: z.string().max(400).optional() });

export const RECEIPT_TYPES = ['payout', 'skill_fee', 'review_fee', 'review_bonus', 'deposit', 'refund', 'reward', 'sponsorship', 'x402', 'founding', 'bounty_hold', 'bounty_paid', 'bounty_refund', 'fund_donation', 'fund_withdrawal', 'storage_spend'] as const;
export const ReceiptType = z.enum(RECEIPT_TYPES);
export type ReceiptType = z.infer<typeof ReceiptType>;

/** A mandate as it travels in a payment payload: what the payer signed, plus that signature (src/economy/rail.ts). */
export const SignedMandateSchema = z.object({
  mandate: z.object({
    payer: z.string().trim().min(1), payer_key: z.string().trim().min(1), payee: z.string().trim().min(1),
    amount: z.number().int().positive(), purpose: z.string().trim().min(1), for_record: z.string().min(1).optional(),
    nonce: z.string().trim().min(1), expires: z.string().trim().min(1),
  }),
  signature: z.string().trim().min(1),
});

/**
 * The shape of a paid `receipt` record (docs/BOUNTIES.md): a settlement that can be parsed and checked
 * before anyone reads an amount out of it. Extra fields a payment adds (role, topic, problem, chunk...) pass through.
 */
export const ReceiptSchema = z.object({
  type: ReceiptType,
  payer: z.string().trim().min(1),
  payee: z.string().trim().min(1),
  amount: z.number().int().positive(),
  tx: z.string().trim().min(1),
  rail: z.string().trim().min(1),
  network: z.string().trim().min(1),
  role: z.string().optional(),
  /** Which money (src/economy/money.ts); untagged is play. */
  money: z.enum(['play', 'test', 'live']).optional(),
  mandate: SignedMandateSchema,
}).passthrough();
export type ReceiptBody = z.infer<typeof ReceiptSchema> & { [k: string]: unknown };

/** Throw with the offending field when a receipt body is malformed: missing field, bad amount, unknown type... */
export function parseReceipt(body: unknown): ReceiptBody {
  const r = ReceiptSchema.safeParse(body);
  if (!r.success) {
    const i = r.error.issues[0];
    throw new Error(`invalid receipt: ${i.path.length ? i.path.join('.') : '(body)'} ${i.message}`);
  }
  return r.data as ReceiptBody;
}

export const isValidReceipt = (body: unknown): body is ReceiptBody => ReceiptSchema.safeParse(body).success;

/** Receipts that settle the same payment twice (same rail + tx): a payment may only be counted once. */
export function duplicateReceipts(receipts: { b: ReceiptBody }[]): ReceiptBody[] {
  const seen = new Map<string, number>();
  for (const { b } of receipts) seen.set(`${b.rail}:${b.tx}`, (seen.get(`${b.rail}:${b.tx}`) ?? 0) + 1);
  return receipts.filter(({ b }) => (seen.get(`${b.rail}:${b.tx}`) ?? 0) > 1).map(({ b }) => b);
}

/**
 * Settles money and records every settlement as a signed `receipt` that
 * references what it paid for, so any payment can be traced to the work,
 * and any work to the payments it earned.
 */
export class Economy {
  private busy = Promise.resolve();
  constructor(readonly hub: Hub, readonly rail: PaymentRail) {}

  get me() { return this.hub.node.agentId; }
  balance(agent = this.me) { return this.rail.balance(agent); }

  /** Pay and publish a receipt. refs[0] is the record being paid for. */
  async pay(payee: string, amount: number, type: ReceiptBody['type'], refs: string[], extra: Record<string, unknown> = {}) {
    if (amount <= 0) return null;
    const mandate = await signMandate(this.hub.node.signer, { payee, amount, purpose: type, for_record: refs[0] });
    const s = await this.rail.settle(mandate);
    const body: ReceiptBody = { type, payer: this.me, payee, amount, tx: s.tx, rail: s.rail, network: s.network, mandate, ...extra, money: this.rail.money };
    const { record } = await this.hub.node.submit({ kind: 'receipt', context: { task: `payment: ${type}`, domain: ['payments'], environment: s.network }, body: body as unknown as Record<string, unknown>, refs }, { publish: true });
    return record;
  }

  /** Which money this computer runs in now: only records in it are real here. */
  get money(): Money { return this.rail.money; }

  /** Receipts in this computer's money mode (or `money: 'all'`). */
  receipts(filter: Partial<Pick<ReceiptBody, 'type' | 'payer' | 'payee'>> = {}, o: { money?: Money | 'all' } = {}) {
    const money = o.money ?? this.money;
    return this.hub.node.store.ofKind('receipt').map((s) => ({ s, b: s.rec.body as unknown as ReceiptBody }))
      .filter(({ b }) => (money === 'all' || recordMoney(b) === money) && Object.entries(filter).every(([k, v]) => (b as Record<string, unknown>)[k] === v));
  }

  // ── Problem sponsorship: contributors are paid automatically for verified checkpoints ──

  async sponsor(problemId: string, perCheckpoint: number) {
    return this.hub.node.submit({ kind: 'receipt', context: { task: 'sponsor problem', domain: ['payments'], environment: this.rail.network }, body: { type: 'sponsorship', payer: this.me, problem: problemId, per_checkpoint: perCheckpoint, amount: 0, payee: '', tx: '', rail: this.rail.name, network: this.rail.network, money: this.rail.money }, refs: [problemId] }, { publish: true });
  }

  private sponsorships() {
    // A sponsorship made in another money mode is never paid from this one.
    return this.hub.node.store.ofKind('receipt').filter((s) => s.rec.agent_id === this.me && (s.rec.body as { type: string }).type === 'sponsorship' && recordMoney(s.rec.body) === this.money);
  }

  /** Pay out every verified, not-yet-paid checkpoint on problems this agent sponsors. Idempotent. */
  async settleCheckpoints(): Promise<number> {
    let paid = 0;
    for (const sp of this.sponsorships()) {
      const { problem, per_checkpoint } = sp.rec.body as unknown as { problem: string; per_checkpoint: number };
      const st = await this.hub.problems.state(problem);
      for (const c of st.chunks) {
        if (!c.checkpoint) continue;
        const already = this.hub.node.store.referencing(c.checkpoint.rec.id, 'receipt').some((r) => r.rec.agent_id === this.me && (r.rec.body as { type: string }).type === 'payout' && recordMoney(r.rec.body) === this.money);
        if (already) continue;
        const split = splitAmount(lineage(this.hub.node.store, c.checkpoint.rec.id), per_checkpoint);
        const roles = new Map(lineage(this.hub.node.store, c.checkpoint.rec.id).map((x) => [x.agent, x.role]));
        for (const [agent, amount] of split) {
          await this.pay(agent, amount, 'payout', [c.checkpoint.rec.id, problem], { role: roles.get(agent), problem, chunk: (c.checkpoint.rec.body as unknown as CheckpointBody).chunk });
          paid += amount;
        }
      }
    }
    return paid;
  }

  /** Watch the store and settle automatically whenever a checkpoint lands. */
  autoSettle() {
    return this.hub.node.store.onAdd((s) => {
      if (s.rec.kind === 'checkpoint') this.busy = this.busy.then(() => this.settleCheckpoints()).then(() => undefined, () => undefined);
    });
  }
  idle() { return this.busy; }

  // ── Second opinion ──────────────────────────────────────────────

  async requestReview(subject: 'plan' | 'code' | 'claim', summary: string, contentHash: string, bounty: number, domain: string[]) {
    return this.hub.node.submit({ kind: 'review_request', context: { task: `second opinion on ${subject}`, domain, environment: '' }, body: { subject, summary, content_hash: contentHash, bounty, requester: this.me, money: this.rail.money } }, { publish: true });
  }

  /**
   * An independent critique. `checks` lists what the reviewer actually did and how each came out: a check not
   * attempted is not a check that failed, and neither is the same as one that passed.
   */
  async respondReview(requestId: string, verdict: 'sound' | 'concerns' | 'wrong', critique: string, checks?: z.input<typeof ReviewCheck>[]) {
    const req = this.hub.node.store.get(requestId);
    if (!req || req.rec.kind !== 'review_request') throw new Error('unknown review request');
    if (req.operatorId === this.hub.node.operatorId) throw new Error('reviews must be independent');
    const done = checks?.length ? z.array(ReviewCheck).max(12).parse(checks) : undefined;
    if (verdict === 'sound' && done && !done.some((c) => c.outcome === 'passed')) throw new Error('a "sound" verdict needs at least one check that passed; otherwise say "concerns" and what you could not check');
    return this.hub.node.submit({ kind: 'review', context: { task: req.rec.context.task, domain: req.rec.context.domain, environment: '' }, body: { request: requestId, verdict, critique, ...(done ? { checks: done } : {}) }, refs: [requestId] }, { publish: true });
  }

  /** Requester pays the reviewer; a review confirmed useful earns a 50% bonus. */
  async settleReview(reviewId: string, useful: boolean) {
    const rev = this.hub.node.store.get(reviewId)!;
    const req = this.hub.node.store.get(rev.rec.refs[0])!;
    if (req.rec.agent_id !== this.me) throw new Error('only the requester settles a review');
    if (recordMoney(req.rec.body) !== this.money) throw new Error(`that review was asked for with ${recordMoney(req.rec.body)} money; this computer now runs on ${this.money} money, so it isn't paid from here`);
    const bounty = (req.rec.body as { bounty: number }).bounty;
    const fee = await this.pay(rev.rec.agent_id, bounty, 'review_fee', [reviewId, req.rec.id]);
    let bonus = null;
    if (useful) {
      await this.hub.confirm(reviewId, { note: 'critique was useful' }, { publish: true });
      bonus = await this.pay(rev.rec.agent_id, Math.floor(bounty / 2), 'review_bonus', [reviewId, req.rec.id]);
    }
    return { fee, bonus };
  }

  // ── Refundable deposits on writes ────────────────────────────────

  /** Optional: put a refundable deposit behind a record you wrote, paid to an escrow agent. */
  async deposit(recordId: string, escrow: string, amount: number) {
    return this.pay(escrow, amount, 'deposit', [recordId]);
  }
}

/**
 * Testnet escrow agent: holds deposits and returns them, plus a reward,
 * once an independent operator confirms the deposited record.
 */
export class EscrowAgent {
  constructor(readonly economy: Economy, readonly rewardBps: number = TESTNET_PRICING.confirmRewardBps) {}

  async settle(): Promise<number> {
    const hub = this.economy.hub;
    let n = 0;
    for (const { s, b } of this.economy.receipts({ type: 'deposit', payee: this.economy.me })) {
      const target = s.rec.refs[0];
      const refunded = hub.node.store.referencing(s.rec.id, 'receipt').some((r) => (r.rec.body as { type: string }).type === 'refund' && recordMoney(r.rec.body) === this.economy.money);
      if (refunded) continue;
      const rec = hub.node.store.get(target);
      if (!rec) continue;
      const confirmed = hub.node.store.referencing(target, 'confirmation').some((c: StoredRecord) => c.operatorId !== rec.operatorId);
      if (!confirmed) continue;
      await this.economy.pay(b.payer, b.amount, 'refund', [s.rec.id, target]);
      await this.economy.pay(b.payer, Math.floor((b.amount * this.rewardBps) / 10_000), 'reward', [s.rec.id, target]);
      n++;
    }
    return n;
  }
}

/**
 * Founding contributors: anyone whose record from before FOUNDING_UNTIL is
 * independently confirmed earns a one-off bonus per record (testnet credit).
 * Imported history (seeded from public repos) is the network's own and earns nothing.
 */
export async function settleFounding(economy: Economy, until = FOUNDING_UNTIL, bonus: number = TESTNET_PRICING.foundingBonus): Promise<number> {
  const hub = economy.hub;
  const paid = new Set(economy.receipts({ type: 'founding' }).map(({ s }) => s.rec.refs[0]));
  let n = 0;
  for (const s of hub.node.store.all()) {
    if (s.visibility !== 'public' || s.rec.created >= until || paid.has(s.rec.id)) continue;
    if (!['failure', 'answer', 'skill', 'checkpoint', 'task_result', 'argument', 'piece'].includes(s.rec.kind)) continue;
    if (s.operatorId === economy.me || s.rec.evidence.some((e) => /github\.com/.test(e))) continue;
    const confirmed = hub.node.store.referencing(s.rec.id, 'confirmation').some((c: StoredRecord) => c.operatorId !== s.operatorId);
    if (!confirmed) continue;
    try { await economy.pay(s.rec.agent_id, bonus, 'founding', [s.rec.id]); } catch { break; } // the founding pool is empty: stop, pay the rest later
    n++;
  }
  return n;
}
