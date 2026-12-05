/**
 * Which money a record is about. Every bounty, receipt, sponsorship and review request this computer writes says
 * so in its body (`money`):
 *
 * - "play": play credits (the starter balance, the testnet ledger). Nothing real.
 * - "test": Stripe test mode and test USDC. Nothing real either, but run through the real payment code.
 * - "live": real dollars or real USDC.
 *
 * A record without the tag counts as play: everything written before the tag existed was play or test money.
 * Payouts, escrow and totals only ever act on records in the mode this computer is running in now, so a play
 * bounty can never be settled from a live balance (or the other way round). Records from other modes are labelled
 * or hidden. The tag on another computer's record is what that computer said; the money itself only ever moves
 * on the ledger that holds it.
 */
export type Money = 'play' | 'test' | 'live';
export const MONEY: readonly Money[] = ['play', 'test', 'live'];

/** The money a record's body says it is about; untagged is play. */
export function recordMoney(body: unknown): Money {
  const m = (body as { money?: unknown } | null | undefined)?.money;
  return m === 'test' || m === 'live' ? m : 'play';
}

/** The mode a payment rail runs in; no rail means play. */
export function railMoney(rail: { money?: Money } | null | undefined): Money {
  return rail?.money ?? 'play';
}
