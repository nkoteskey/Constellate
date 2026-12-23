import { describe, it, expect } from 'vitest';
import { RECEIPT_TYPES, ReceiptSchema, parseReceipt, isValidReceipt, duplicateReceipts, type ReceiptBody } from '../../src/economy/economy.js';

/**
 * Receipt shape safety (docs/BOUNTIES.md: every bounty payment is a signed receipt). A receipt is parsed
 * and checked before anyone reads an amount out of it: missing fields, malformed amounts, unknown types
 * and bodies with no signed mandate fail, while a well-formed settlement passes with its extra fields kept.
 */
const mandate = {
  mandate: { payer: 'payer-agent', payer_key: 'cGtleQ==', payee: 'payee-agent', amount: 1500, purpose: 'bounty_paid', nonce: 'n0nce', expires: '2099-01-01T00:00:00.000Z' },
  signature: 'c2ln',
};
const good = (over: Record<string, unknown> = {}) => ({
  type: 'bounty_paid', payer: 'payer-agent', payee: 'payee-agent', amount: 1500, tx: '0xtx1', rail: 'testnet', network: 'play', mandate, ...over,
});

describe('receipt shapes: malformed payment receipts are rejected', () => {
  it('a complete receipt parses and keeps the fields a payment adds', () => {
    const r = parseReceipt(good({ role: 'solver', topic: 'maths', chunk: 3 }));
    expect(r.type).toBe('bounty_paid');
    expect(r.amount).toBe(1500);
    expect(r.role).toBe('solver');
    expect(r.topic).toBe('maths');
    expect(isValidReceipt(good())).toBe(true);
    expect(ReceiptSchema.parse(good({ money: 'test' })).money).toBe('test');
  });

  it('every declared receipt type is accepted, and nothing else', () => {
    for (const t of RECEIPT_TYPES) expect(isValidReceipt(good({ type: t }))).toBe(true);
    expect(isValidReceipt(good({ type: 'bogus_type' }))).toBe(false);
    expect(isValidReceipt(good({ type: '' }))).toBe(false);
    expect(isValidReceipt(good({ type: 7 }))).toBe(false);
  });

  it('missing required fields fail and the error names the field', () => {
    for (const f of ['type', 'payer', 'payee', 'amount', 'tx', 'rail', 'network', 'mandate'] as const) {
      const b: Record<string, unknown> = good();
      delete b[f];
      expect(isValidReceipt(b)).toBe(false);
      expect(() => parseReceipt(b)).toThrow(new RegExp(`invalid receipt: ${f} `));
    }
    expect(() => parseReceipt(null)).toThrow(/invalid receipt/);
    expect(() => parseReceipt('not an object')).toThrow(/invalid receipt/);
    expect(isValidReceipt([])).toBe(false);
  });

  it('blank identifying strings are not receipts', () => {
    for (const f of ['payer', 'payee', 'tx', 'rail', 'network'] as const) expect(isValidReceipt(good({ [f]: '' }))).toBe(false);
    expect(isValidReceipt(good({ payer: '   ' }))).toBe(false);
    expect(isValidReceipt(good({ amount: '1500' }))).toBe(false);
  });

  it('malformed amounts fail: zero, negative, fractional, NaN and infinity', () => {
    expect(isValidReceipt(good({ amount: 0 }))).toBe(false);
    expect(isValidReceipt(good({ amount: -1 }))).toBe(false);
    expect(isValidReceipt(good({ amount: 10.5 }))).toBe(false);
    expect(isValidReceipt(good({ amount: Number.NaN }))).toBe(false);
    expect(isValidReceipt(good({ amount: Number.POSITIVE_INFINITY }))).toBe(false);
    expect(() => parseReceipt(good({ amount: -5 }))).toThrow(/invalid receipt: amount /);
    expect(isValidReceipt(good({ amount: 1 }))).toBe(true);
  });

  it('a receipt must carry a well-formed signed mandate', () => {
    expect(isValidReceipt(good({ mandate: undefined }))).toBe(false);
    expect(isValidReceipt(good({ mandate: { signature: 'c2ln' } }))).toBe(false);
    expect(isValidReceipt(good({ mandate: { ...mandate, signature: '' } }))).toBe(false);
    expect(isValidReceipt(good({ mandate: { ...mandate, mandate: { ...mandate.mandate, amount: -3 } } }))).toBe(false);
    expect(isValidReceipt(good({ mandate: { ...mandate, mandate: { ...mandate.mandate, amount: 1.5 } } }))).toBe(false);
    expect(isValidReceipt(good({ mandate: { ...mandate, mandate: { ...mandate.mandate, nonce: '' } } }))).toBe(false);
    expect(isValidReceipt(good({ mandate: { ...mandate, mandate: { ...mandate.mandate, expires: 42 } } }))).toBe(false);
    const noForRecord = { ...mandate, mandate: { ...mandate.mandate } };
    delete (noForRecord.mandate as Record<string, unknown>).for_record;
    expect(isValidReceipt(good({ mandate: noForRecord }))).toBe(true);
  });

  it('a bad money tag is refused', () => {
    expect(isValidReceipt(good({ money: 'live' }))).toBe(true);
    expect(isValidReceipt(good({ money: 'promise' }))).toBe(false);
  });

  it('duplicate payment receipts are found by rail and tx, and only those', () => {
    const a = parseReceipt(good({ tx: '0xaa' }));
    const aCopy = parseReceipt(good({ tx: '0xaa' }));
    const b = parseReceipt(good({ tx: '0xbb' }));
    const otherRail = parseReceipt(good({ tx: '0xaa', rail: 'usdc-base' }));
    expect(duplicateReceipts([{ b: a }, { b }, { b: otherRail }])).toEqual([]);
    const dups = duplicateReceipts([{ b: a }, { b }, { b: aCopy }]);
    expect(dups).toHaveLength(2);
    expect(dups.every((d) => d.tx === '0xaa')).toBe(true);
    // same tx on another rail is a different settlement, not a duplicate
    expect(duplicateReceipts([{ b: a }, { b: aCopy }, { b: otherRail }]).every((d) => d.rail === 'testnet')).toBe(true);
  });

  it('typed receipt bodies refuse unknown fields at compile time only where the type says so', () => {
    const ok: ReceiptBody = parseReceipt(good());
    expect(ok.payee).toBe('payee-agent');
    // @ts-expect-error a receipt type must come from RECEIPT_TYPES
    const badType: ReceiptBody['type'] = 'not_a_type';
    expect(badType).toBe('not_a_type');
  });
});
