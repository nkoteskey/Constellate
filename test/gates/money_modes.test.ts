import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Hub } from '../../src/hub/hub.js';
import { LocalSigner } from '../../src/core/identity.js';
import { TestnetLedger } from '../../src/economy/rail.js';
import { CreditLedger } from '../../src/economy/credits.js';
import { ESCROW } from '../../src/economy/bounties.js';
import { recordMoney } from '../../src/economy/money.js';

/**
 * Which money a record is about (src/economy/money.ts): play, test or live. Untagged counts as play. Every
 * payout, escrow and total acts only on records in the mode this computer runs in now, so play money can
 * never be settled from a live balance, and the bounty watcher leaves other modes alone.
 */
const $ = (n: number) => n * 1_000_000;
const mk = () => new Hub({ signer: LocalSigner.generate(), preview: false });
const dir = () => mkdtempSync(join(tmpdir(), 'money-'));
const answer = async (h: Hub, req: string, text: string) => {
  const { record } = await h.node.submit({ kind: 'answer', context: { task: 'bounty', domain: ['test'], environment: 'model x' }, body: { question: 'q', answer: text, proof: { type: 'citation', detail: 'test' } }, refs: [req] }, { publish: true });
  return record.id;
};
// Money that somehow sits at an escrow key on a ledger (a deposit can't target one directly).
const stray = (l: CreditLedger, key: string, amount: number) => (l as unknown as { balances: Map<string, number> }).balances.set(key, amount);
const bodies = (h: Hub, type: string) => h.node.store.ofKind('receipt').map((s) => s.rec.body as Record<string, unknown>).filter((b) => b.type === type);

describe('money modes: play, test and live never mix', () => {
  it('each rail says its mode, and what it writes carries the tag', async () => {
    expect(new TestnetLedger().money).toBe('play');
    expect(new CreditLedger(null, { play: true }).money).toBe('play');
    expect(new CreditLedger(null).money).toBe('test');
    expect(new CreditLedger(null, { live: true }).money).toBe('live');
    expect(recordMoney({})).toBe('play');
    expect(recordMoney({ money: 'bogus' })).toBe('play');
    expect(recordMoney(null)).toBe('play');

    const asker = mk(), helper = mk();
    const ledger = new CreditLedger(join(dir(), 'credits-test.jsonl'));
    asker.attachRail(ledger);
    ledger.deposit(asker.node.agentId, $(10), 'stripe-test-1', 'stripe');
    const b = await asker.bounties.post({ question: 'Why does the arm64 build fail?', amount: $(2), domain: ['ci'] });
    expect(b.money).toBe('test');
    expect((asker.node.store.get(b.id)!.rec.body as { money?: string }).money).toBe('test');
    helper.node.ingest(asker.node.store.get(b.id)!.rec);
    const a = await answer(helper, b.id, 'missing libc headers');
    asker.node.ingest(helper.node.store.get(a)!.rec);
    await asker.bounties.award(b.id, a);
    expect(bodies(asker, 'bounty_hold')[0].money).toBe('test');
    expect(bodies(asker, 'bounty_paid')[0].money).toBe('test');
    // A help request with a bounty made through collab is tagged with the current mode too.
    const record = await asker.collab.askForHelp({ question: 'q2', needs: 'any', verifier: 'exact', check: { expected: '1' }, bounty: 5 }, asker.board, ['ci']);
    expect((record.body as { money?: string }).money).toBe('test');
  });

  it('a play bounty is never settled from a live ledger, even with money sitting at its escrow key; the watcher leaves it alone', async () => {
    const asker = mk(), helper = mk();
    const play = new CreditLedger(join(dir(), 'credits-play.jsonl'), { play: true });
    asker.attachRail(play);
    play.deposit(asker.node.agentId, $(5), 'play-starter', 'play');
    const b = await asker.bounties.post({ question: 'play question', amount: $(3), domain: ['ci'] });
    expect(b.money).toBe('play');
    helper.node.ingest(asker.node.store.get(b.id)!.rec);
    const a = await answer(helper, b.id, 'play answer');

    // The owner turns live money on. Somehow the live ledger also holds money under the play bounty's escrow key.
    const live = new CreditLedger(join(dir(), 'credits.jsonl'), { live: true });
    live.deposit(asker.node.agentId, $(10), 'stripe-live-1', 'stripe');
    stray(live, ESCROW(b.id), $(3));
    asker.attachRail(live);
    expect(asker.bounties.money).toBe('live');
    const stop = asker.bounties.watch(60_000);
    asker.node.ingest(helper.node.store.get(a)!.rec); // an answer arriving wakes the watcher
    await asker.bounties.idle();
    await expect(asker.bounties.award(b.id, a)).rejects.toThrow(/play money.*live money/);
    expect(await asker.bounties.settle(Date.now() + 30 * 86_400_000)).toBe(0); // not even a refund after the deadline
    await asker.bounties.idle();
    stop();
    expect(live.balance(ESCROW(b.id))).toBe($(3));
    expect(live.balance(helper.node.agentId)).toBe(0);
    expect(bodies(asker, 'bounty_paid')).toEqual([]);
    expect(bodies(asker, 'bounty_refund')).toEqual([]);

    // Live lists only live bounties; the play one shows only when every mode is asked for, labelled.
    expect(asker.bounties.list({ state: 'all' })).toEqual([]);
    expect(asker.bounties.list({ state: 'all', money: 'all' }).map((v) => [v.id, v.money])).toEqual([[b.id, 'play']]);
  });

  it('an untagged bounty (written before the tag existed) counts as play: a test-mode computer leaves it alone', async () => {
    const asker = mk(), helper = mk();
    const test = new CreditLedger(join(dir(), 'credits-test.jsonl'));
    asker.attachRail(test);
    const { record } = await asker.node.submit({ kind: 'help_request', context: { task: 'old', domain: ['ci'], environment: '' }, body: { question: 'old', needs: 'any', verifier: '', check: {}, bounty: $(1), expires: new Date(Date.now() - 1000).toISOString(), accept: 'asker' }, refs: [] }, { publish: true });
    stray(test, ESCROW(record.id), $(1));
    helper.node.ingest(record);
    await answer(helper, record.id, 'late');
    expect(await asker.bounties.settle()).toBe(0);
    expect(test.balance(ESCROW(record.id))).toBe($(1));
    expect(asker.bounties.list({ state: 'all' })).toEqual([]);
    expect(asker.bounties.list({ state: 'all', money: 'play' })).toHaveLength(1);
  });

  it('receipts, sponsorships and earnings count only the current mode', async () => {
    const h = mk(), other = mk();
    const play = new TestnetLedger();
    h.attachRail(play);
    play.faucet(h.node.agentId, $(5));
    await h.economy!.pay(other.node.agentId, $(1), 'payout', []);
    expect(h.economy!.receipts({ type: 'payout' })).toHaveLength(1);
    const live = new CreditLedger(null, { live: true });
    h.attachRail(live);
    expect(h.economy!.receipts({ type: 'payout' })).toHaveLength(0); // play earnings aren't live earnings
    expect(h.economy!.receipts({ type: 'payout' }, { money: 'all' })).toHaveLength(1);
    expect(h.economy!.receipts({ type: 'payout' }, { money: 'play' })[0].b.money).toBe('play');
  });
});
