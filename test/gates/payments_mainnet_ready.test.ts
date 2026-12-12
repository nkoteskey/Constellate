import { describe, it, expect, afterEach } from 'vitest';
import { createServer, Server } from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { CreditLedger } from '../../src/economy/credits.js';
import { fundingConfig, verifyStripeSignature, applyStripeEvent, stripeCheckout, claimUsdc, confirmPayout, claimMessage, NETWORKS } from '../../src/economy/funding.js';
import { addressFromPublicKey, personalSign, recoverSigner, TRANSFER_TOPIC } from '../../src/economy/evm.js';
import { AutonomiArchive, autonomiFromEnv, latestIndexAddress, STORAGE_MARGIN } from '../../src/store/autonomi.js';
import { signMandate } from '../../src/economy/rail.js';
import { LocalSigner } from '../../src/core/identity.js';
import { Hub } from '../../src/hub/hub.js';
import { RecordStore } from '../../src/store/records.js';
import { WebServer } from '../../src/web/server.js';
import { registerAppRoutes } from '../../src/web/app.js';
import { registerFundingRoutes } from '../../src/economy/funding-routes.js';

/**
 * Real money, ready but off. Everything here runs against stand-ins shaped
 * from the official docs (Stripe's API and webhook signing, Base JSON-RPC,
 * Autonomi's antd REST API): READY FOR TESTING with test keys, then live.
 */
const servers: Server[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.close(); });
const serve = async (handler: (method: string, path: string, body: any) => [number, unknown]) => {
  const s = createServer(async (req, res) => {
    const c: Buffer[] = []; for await (const x of req) c.push(x as Buffer);
    const body = c.length ? JSON.parse(Buffer.concat(c).toString()) : undefined;
    const [code, out] = handler(req.method!, req.url!, body);
    res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(out));
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
};
const vault = (m: Record<string, string>) => ({ get: (n: string) => m[n] });
const acct = 'a'.repeat(64);

describe('payments: off by default, real money only when the owner says so', () => {
  it('is off unless turned on; live needs explicit approval and a live key', () => {
    expect(fundingConfig({}, vault({}))).toBeNull();
    expect(() => fundingConfig({ CONSTELLATE_PAYMENTS: 'live' }, vault({}))).toThrow(/MAINNET_APPROVED/);
    expect(() => fundingConfig({ CONSTELLATE_PAYMENTS: 'live', CONSTELLATE_MAINNET_APPROVED: 'yes' }, vault({ stripe: 'sk_test_x' }))).toThrow(/sk_live_/);
    const t = fundingConfig({ CONSTELLATE_PAYMENTS: 'test', CONSTELLATE_USDC_DEPOSIT_ADDRESS: '0x' + '1'.repeat(40) }, vault({ stripe: 'sk_test_x', 'stripe-webhook': 'whsec_x' }))!;
    expect(t.usdc).toMatchObject({ chainId: 84532, token: NETWORKS.test.usdc });
    expect(t.stripe).toBeTruthy();
    const live = fundingConfig({ CONSTELLATE_PAYMENTS: 'live', CONSTELLATE_MAINNET_APPROVED: 'yes', CONSTELLATE_USDC_DEPOSIT_ADDRESS: '0x' + '1'.repeat(40) }, vault({}))!;
    expect(live.usdc).toMatchObject({ chainId: 8453, token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', minConfirmations: 5 });
  });

  it('the credit journal replays exactly and applies each payment once', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'credits-')), 'credits.jsonl');
    const l = new CreditLedger(path);
    expect(l.deposit(acct, 5_000_000, 'stripe:cs_1', 'stripe')).toBe(true);
    expect(l.deposit(acct, 5_000_000, 'stripe:cs_1', 'stripe')).toBe(false); // the same webhook twice
    const payer = LocalSigner.generate();
    l.deposit(payer.agentId, 1_000_000, 'stripe:cs_2', 'stripe');
    await l.settle(await signMandate(payer, { payee: acct, amount: 250_000, purpose: 'review_fee' }));
    const again = new CreditLedger(path);
    expect([again.balance(acct), again.balance(payer.agentId)]).toEqual([5_250_000, 750_000]);
  });
});

describe('Stripe: card top-ups', () => {
  it('verifies webhook signatures exactly as Stripe signs them', () => {
    const raw = '{"id":"evt_1"}', secret = 'whsec_test', t = 1_700_000_000;
    const v1 = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
    expect(verifyStripeSignature(`t=${t},v1=${v1}`, raw, secret, t + 10)).toBe(true);
    expect(verifyStripeSignature(`t=${t},v1=deadbeef,v1=${v1}`, raw, secret, t + 10)).toBe(true); // rolling secrets
    expect(verifyStripeSignature(`t=${t},v1=${v1}`, raw, 'whsec_other', t + 10)).toBe(false);
    expect(verifyStripeSignature(`t=${t},v1=${v1}`, raw + ' ', secret, t + 10)).toBe(false);
    expect(verifyStripeSignature(`t=${t},v1=${v1}`, raw, secret, t + 301)).toBe(false); // too old
  });

  it('creates a Checkout Session for the right account and credits it once paid', async () => {
    const real = globalThis.fetch; let sent: { url: string; auth: string; body: string } | null = null;
    globalThis.fetch = (async (url: string, init: RequestInit) => { sent = { url, auth: String((init.headers as Record<string, string>).authorization), body: String(init.body) }; return new Response(JSON.stringify({ id: 'cs_9', url: 'https://checkout.stripe.com/c/pay/cs_9' })); }) as typeof fetch;
    try {
      const r = await stripeCheckout({ secret: 'sk_test_abc', webhookSecret: 'w' }, { account: acct, amountCents: 2000, successUrl: 'http://x/ok', cancelUrl: 'http://x/no' });
      expect(r.url).toMatch(/checkout\.stripe\.com/);
      expect(sent!.url).toBe('https://api.stripe.com/v1/checkout/sessions');
      expect(sent!.auth).toBe(`Basic ${Buffer.from('sk_test_abc:').toString('base64')}`);
      const form = new URLSearchParams(sent!.body);
      expect(form.get('client_reference_id')).toBe(acct);
      expect(form.get('line_items[0][price_data][unit_amount]')).toBe('2000');
    } finally { globalThis.fetch = real; }
    await expect(stripeCheckout({ secret: 's', webhookSecret: 'w' }, { account: acct, amountCents: 50, successUrl: '', cancelUrl: '' })).rejects.toThrow(/between \$1/);
    const l = new CreditLedger(null);
    const ev = { type: 'checkout.session.completed', data: { object: { id: 'cs_9', payment_status: 'paid', currency: 'usd', amount_total: 2000, client_reference_id: acct } } };
    expect(applyStripeEvent(l, ev)).toEqual({ account: acct, amount: 20_000_000 });
    expect(applyStripeEvent(l, ev)).toBeNull();
    expect(applyStripeEvent(l, { ...ev, data: { object: { ...ev.data.object, id: 'cs_10', payment_status: 'unpaid' } } })).toBeNull();
    expect(l.balance(acct)).toBe(20_000_000);
  });

  it('the webhook route checks the raw body’s signature before crediting', async () => {
    const hub = new Hub({ signer: LocalSigner.generate(), preview: false });
    const web = new WebServer(hub); registerAppRoutes(web);
    const ledger = new CreditLedger(null);
    const cfg = fundingConfig({ CONSTELLATE_PAYMENTS: 'test' }, vault({ stripe: 'sk_test_x', 'stripe-webhook': 'whsec_hook' }))!;
    registerFundingRoutes(web, hub, { ledger, cfg }); await web.listen(0);
    try {
      const raw = JSON.stringify({ type: 'checkout.session.completed', data: { object: { id: 'cs_w', payment_status: 'paid', currency: 'usd', amount_total: 500, client_reference_id: acct } } });
      const t = Math.floor(Date.now() / 1000);
      const sig = createHmac('sha256', 'whsec_hook').update(`${t}.${raw}`).digest('hex');
      const bad = await fetch(`${web.url}/api/funds/stripe/webhook`, { method: 'POST', headers: { 'stripe-signature': `t=${t},v1=00` }, body: raw });
      expect(bad.status).toBe(400);
      const ok = await (await fetch(`${web.url}/api/funds/stripe/webhook`, { method: 'POST', headers: { 'stripe-signature': `t=${t},v1=${sig}` }, body: raw })).json();
      expect(ok.credited).toEqual({ account: acct, amount: 5_000_000 });
      expect((await (await fetch(`${web.url}/api/funds/config`)).json())).toMatchObject({ enabled: true, mode: 'test', stripe: true });
    } finally { await web.close(); }
  });
});

describe('USDC on Base from MetaMask', () => {
  const deposit = '0x' + 'd'.repeat(40);
  const sk = secp256k1.utils.randomSecretKey();
  const sender = addressFromPublicKey(secp256k1.getPublicKey(sk, false));
  const tx = '0x' + 'e'.repeat(64);
  const chain = (opts: { to?: string; amount?: bigint; head?: number }) => serve((_m, _p, b) => {
    if (b.method === 'eth_blockNumber') return [200, { jsonrpc: '2.0', id: 1, result: '0x' + (opts.head ?? 105).toString(16) }];
    const log = { address: NETWORKS.test.usdc, topics: [TRANSFER_TOPIC, '0x' + sender.slice(2).padStart(64, '0'), '0x' + (opts.to ?? deposit).slice(2).padStart(64, '0')], data: '0x' + (opts.amount ?? 5_000_000n).toString(16).padStart(64, '0') };
    return [200, { jsonrpc: '2.0', id: 1, result: { status: '0x1', blockNumber: '0x64', from: sender, to: NETWORKS.test.usdc, logs: [log] } }];
  });

  it('recovers MetaMask personal_sign signatures', () => {
    expect(recoverSigner('hello', personalSign('hello', sk))).toBe(sender);
  });

  it('credits a confirmed transfer once, only to the person who sent it', async () => {
    const rpc = await chain({});
    const cfg = { depositAddress: deposit, rpc, token: NETWORKS.test.usdc, chainId: 84532, network: 'Base Sepolia', explorer: '', minConfirmations: 3 };
    const l = new CreditLedger(null);
    const other = secp256k1.utils.randomSecretKey();
    await expect(claimUsdc(l, cfg, { account: acct, tx, signature: personalSign(claimMessage(acct, tx), other) })).rejects.toThrow(/wallet that sent/);
    expect(await claimUsdc(l, cfg, { account: acct, tx, signature: personalSign(claimMessage(acct, tx), sk) })).toMatchObject({ pending: false, amount: 5_000_000, from: sender });
    expect(l.balance(acct)).toBe(5_000_000);
    await expect(claimUsdc(l, cfg, { account: acct, tx, signature: personalSign(claimMessage(acct, tx), sk) })).rejects.toThrow(/already credited/);
  });

  it('waits for confirmations, and refuses transfers that went elsewhere', async () => {
    const l = new CreditLedger(null);
    const young = await chain({ head: 100 });
    expect(await claimUsdc(l, { depositAddress: deposit, rpc: young, token: NETWORKS.test.usdc, chainId: 84532, network: 'x', explorer: '', minConfirmations: 3 }, { account: acct, tx, signature: personalSign(claimMessage(acct, tx), sk) })).toEqual({ pending: true });
    const elsewhere = await chain({ to: '0x' + '9'.repeat(40) });
    await expect(claimUsdc(l, { depositAddress: deposit, rpc: elsewhere, token: NETWORKS.test.usdc, chainId: 84532, network: 'x', explorer: '', minConfirmations: 1 }, { account: acct, tx, signature: personalSign(claimMessage(acct, tx), sk) })).rejects.toThrow(/sent no USDC/);
  });

  it('records a payout only after the owner’s USDC transfer is confirmed in full', async () => {
    const payee = '0x' + '7'.repeat(40);
    const l = new CreditLedger(null); l.deposit(acct, 3_000_000, 'stripe:x', 'stripe');
    const short = await chain({ to: payee, amount: 1_000_000n });
    const cfg = (rpc: string) => ({ depositAddress: deposit, rpc, token: NETWORKS.test.usdc, chainId: 84532, network: 'x', explorer: '', minConfirmations: 1 });
    await expect(confirmPayout(l, cfg(short), { account: acct, to: payee, tx, amount: 3_000_000 })).rejects.toThrow(/less than/);
    const full = await chain({ to: payee, amount: 3_000_000n });
    expect(await confirmPayout(l, cfg(full), { account: acct, to: payee, tx, amount: 3_000_000 })).toEqual({ pending: false });
    expect(l.balance(acct)).toBe(0);
  });
});

/**
 * A stand-in for antd v0.11's REST API, shaped from its source (antd/src/rest/data.rs, antd/src/types.rs) and
 * checked against a real v0.11 daemon's free calls: payment_mode is a string ("auto" | "merkle" | "single"), a
 * number is refused 422 by the JSON extractor, an unknown string 400; a missing public address answers 400
 * "DataMap chunk not found"; /health carries network and evm_network; there are no pointer routes. The gas
 * estimates are what a real v0.11 daemon quoted for a 3-chunk upload (antd calls them a fixed heuristic), and
 * /v1/data/public reports no amounts paid, as in v0.11.
 */
const QUOTED_GAS = { single: 150_000_000_000_000n, merkle: 50_000_000_000_000n };
/** What is reserved and counted for that quote: half again as much (GAS_MARGIN), as antd v0.11 reports no gas paid. */
const RESERVED = { single: QUOTED_GAS.single * 3n / 2n, merkle: QUOTED_GAS.merkle * 3n / 2n };
/** The stand-in quotes 10 atto-ANT a byte; twice the quote is reserved and counted (STORAGE_MARGIN), as antd v0.11 reports no ANT paid. */
const ANT = (bytes: number) => String(bytes * 10 * 2);
const GAS = '1000000000000000000'; // 1 ETH: a gas cap that never binds unless a test says so
const antdStandIn = async (o: { health?: Record<string, unknown>; corrupt?: boolean } = {}) => {
  const chunks = new Map<string, string>(); const paid: string[] = []; const seen: unknown[] = [];
  const mode = (b: any): [number, unknown] | null => {
    seen.push(b?.payment_mode);
    if (b?.payment_mode !== undefined && typeof b.payment_mode !== 'string') return [422, { error: 'Failed to deserialize the JSON body into the target type: payment_mode: invalid type: integer, expected a string' }];
    if (b?.payment_mode !== undefined && !['auto', 'merkle', 'single'].includes(b.payment_mode)) return [400, { error: `Bad request: invalid payment_mode: "${b.payment_mode}". Use "auto", "merkle", or "single"`, code: 'BAD_REQUEST' }];
    return null;
  };
  const url = await serve((m, p, b) => {
    if (m === 'GET' && p === '/health') return [200, { status: 'ok', network: 'default', version: '0.11.0', evm_network: 'arbitrum-one', uptime_seconds: 1, ...o.health }];
    if (m === 'POST' && p === '/v1/data/cost') { const bad = mode(b); if (bad) return bad; const used = b.payment_mode === 'merkle' ? 'merkle' : 'single'; return [200, { cost: String(Buffer.from(b.data, 'base64').length * 10), file_size: Buffer.from(b.data, 'base64').length, chunk_count: 3, estimated_gas_cost_wei: String(QUOTED_GAS[used]), payment_mode: used }]; }
    if (m === 'POST' && p === '/v1/data/public') { const bad = mode(b); if (bad) return bad; const a = createHmac('sha256', 'k').update(b.data).digest('hex'); chunks.set(a, o.corrupt ? Buffer.from('something else').toString('base64') : b.data); paid.push('data'); return [200, { address: a, sha256: createHmac('sha256', 'h').update(b.data).digest('hex'), chunks_stored: 3, payment_mode_used: b.payment_mode === 'merkle' ? 'merkle' : 'single' }]; }
    const g = p.match(/^\/v1\/data\/public\/(.+)$/);
    if (m === 'GET' && g) { if (!/^[0-9a-f]{64}$/.test(g[1])) return [400, { error: 'Bad request: invalid address', code: 'BAD_REQUEST' }]; return chunks.has(g[1]) ? [200, { data: chunks.get(g[1]) }] : [400, { error: `Bad request: DataMap chunk not found at ${g[1]}`, code: 'BAD_REQUEST' }]; }
    return [404, { error: 'Not Found' }];
  });
  return { url, chunks, paid, seen };
};
const autonomiHub = (url: string, signer = LocalSigner.generate(), store?: RecordStore, cap = '100000', gasCap = GAS) => {
  const archive = new AutonomiArchive({ url, dailyCapAtto: cap, dailyGasCapWei: gasCap, flushEveryMs: 60_000 });
  return { hub: new Hub({ signer, store, archive, preview: false }), archive, signer };
};
const indexRecords = (store: RecordStore) => store.ofKind('receipt', { includePrivate: true }).filter((r) => (r.rec.body as any).type === 'archive_index');

describe('Autonomi mainnet archive (through antd v0.11)', () => {
  it('needs explicit approval and both daily caps (ANT and gas) before it will spend; no pointer key any more', () => {
    expect(autonomiFromEnv({})).toBeNull();
    expect(() => autonomiFromEnv({ CONSTELLATE_ARCHIVE: 'autonomi' })).toThrow(/MAINNET_APPROVED/);
    const on = { CONSTELLATE_ARCHIVE: 'autonomi', CONSTELLATE_MAINNET_APPROVED: 'yes' };
    expect(() => autonomiFromEnv(on)).toThrow(/DAILY_CAP_ATTO/);
    expect(() => autonomiFromEnv({ ...on, CONSTELLATE_AUTONOMI_DAILY_CAP_ATTO: '200000000000000000000' })).toThrow(/DAILY_GAS_CAP_WEI/);
    expect(() => autonomiFromEnv({ ...on, CONSTELLATE_AUTONOMI_DAILY_CAP_ATTO: '1000', CONSTELLATE_AUTONOMI_DAILY_GAS_CAP_WEI: '0.002' })).toThrow(/DAILY_GAS_CAP_WEI/);
    const caps = { ...on, CONSTELLATE_AUTONOMI_DAILY_CAP_ATTO: '200000000000000000000', CONSTELLATE_AUTONOMI_DAILY_GAS_CAP_WEI: '2000000000000000' };
    expect(autonomiFromEnv(caps)).toBeInstanceOf(AutonomiArchive);
    expect(() => autonomiFromEnv({ ...caps, CONSTELLATE_AUTONOMI_PAYMENT_MODE: '0' })).toThrow(/PAYMENT_MODE/);
    expect(autonomiFromEnv({ ...caps, CONSTELLATE_AUTONOMI_PAYMENT_MODE: 'merkle' })).toBeInstanceOf(AutonomiArchive);
  });

  it('counts gas against its own daily cap and refuses before paying, even with ANT to spare', async () => {
    const antd = await antdStandIn();
    // Room for two single-payment uploads' quoted gas, not three; the ANT cap is ample.
    const a = new AutonomiArchive({ url: antd.url, dailyCapAtto: '100000000', dailyGasCapWei: String(RESERVED.single * 2n) });
    await a.put(new Uint8Array(10));
    await a.put(new Uint8Array(11));
    expect((await a.status()).gas_spent_today_wei).toBe(String(RESERVED.single * 2n));
    await expect(a.put(new Uint8Array(12))).rejects.toThrow(/gas budget .* nothing was paid/);
    expect(antd.paid).toEqual(['data', 'data']);
    expect(await a.status()).toMatchObject({ gas_spent_today_wei: String(RESERVED.single * 2n), spent_today_atto: ANT(21), daily_gas_cap_wei: String(RESERVED.single * 2n) });
    // A new day starts both totals again.
    (a as any).day = '2000-01-01';
    await a.put(new Uint8Array(12));
    expect(await a.status()).toMatchObject({ gas_spent_today_wei: String(RESERVED.single), spent_today_atto: ANT(12) });
  });

  it('merkle, when chosen, is quoted, paid and counted in that mode', async () => {
    const antd = await antdStandIn();
    const a = new AutonomiArchive({ url: antd.url, dailyCapAtto: '100000', dailyGasCapWei: GAS, paymentMode: 'merkle' });
    await a.put(new Uint8Array(5));
    expect(antd.seen).toEqual(['merkle', 'merkle']);
    expect(await a.status()).toMatchObject({ gas_spent_today_wei: String(RESERVED.merkle), payment_mode: 'merkle' });
    expect(a.log[0].what).toMatch(/\(merkle\)$/);
  });

  it('counts what antd says it actually paid, when it says', async () => {
    const url = await serve((m, p, b) => {
      if (p === '/health') return [200, { network: 'default', evm_network: 'arbitrum-one' }];
      if (p === '/v1/data/cost') return [200, { cost: '100', chunk_count: 3, estimated_gas_cost_wei: '1000', payment_mode: 'single' }];
      if (p === '/v1/data/public') return [200, { address: 'a'.repeat(64), storage_cost_atto: '90', gas_cost_wei: '700' }];
      if (m === 'GET') return [200, { data: Buffer.from([1]).toString('base64') }];
      return [404, {}];
    });
    const a = new AutonomiArchive({ url, dailyCapAtto: '1000', dailyGasCapWei: '1500' });
    await a.put(new Uint8Array([1]));
    expect(await a.status()).toMatchObject({ spent_today_atto: '90', gas_spent_today_wei: '700' });
  });

  it('reserves twice the ANT quote: the first mainnet upload paid about 1.65 times its quote', async () => {
    expect(STORAGE_MARGIN).toEqual({ num: 2n, den: 1n });
    let posts = 0;
    const url = await serve((m, p) => {
      if (p === '/health') return [200, { network: 'default', evm_network: 'arbitrum-one' }];
      if (p === '/v1/data/cost') return [200, { cost: '100', chunk_count: 3, estimated_gas_cost_wei: '1000', payment_mode: 'single' }];
      if (p === '/v1/data/public') { posts++; return [200, { address: 'a'.repeat(64) }]; }
      if (m === 'GET') return [200, { data: Buffer.from([1]).toString('base64') }];
      return [404, {}];
    });
    // The bare quote (100) fits a cap of 150; with the margin (200) it doesn't, so nothing is paid.
    const tight = new AutonomiArchive({ url, dailyCapAtto: '150', dailyGasCapWei: GAS });
    expect(await tight.fits(new Uint8Array([1]))).toEqual({ ok: false, reason: 'today\'s storage budget would be exceeded' });
    await expect(tight.put(new Uint8Array([1]))).rejects.toThrow(/storage budget .* nothing was paid/);
    expect(posts).toBe(0);
    // Room for the margin: paid once, and 200 is counted.
    const roomy = new AutonomiArchive({ url, dailyCapAtto: '200', dailyGasCapWei: GAS });
    await roomy.put(new Uint8Array([1]));
    expect(posts).toBe(1);
    expect(await roomy.status()).toMatchObject({ spent_today_atto: '200' });
  });

  it('a flush refused by a cap keeps the index change for the next flush; nothing was paid', async () => {
    const antd = await antdStandIn();
    const store = new RecordStore();
    // Gas for exactly one upload today.
    const { archive } = autonomiHub(antd.url, LocalSigner.generate(), store, '100000', String(RESERVED.single));
    await archive.setPointer('constellate/manifest', 'b'.repeat(64));
    expect((archive as any).dirty).toBe(true);
    await archive.put(new Uint8Array(4)); // spends today's gas
    await expect(archive.flush()).rejects.toThrow(/nothing was paid/);
    expect(antd.paid).toEqual(['data']);
    expect((archive as any).dirty).toBe(true);
    (archive as any).day = '2000-01-01'; // tomorrow: the batched change goes out
    (archive as any).o.dailyGasCapWei = String(RESERVED.single * 4n);
    expect(await archive.flush()).toMatch(/^[0-9a-f]{64}$/);
    expect(indexRecords(store)).toHaveLength(1);
  });

  it('counts the quote before paying: uploads at once can\'t pass a cap together, and a failed upload stays counted', async () => {
    const antd = await antdStandIn();
    const a = new AutonomiArchive({ url: antd.url, dailyCapAtto: '100000000', dailyGasCapWei: String(RESERVED.single) });
    const both = await Promise.allSettled([a.put(new Uint8Array(10)), a.put(new Uint8Array(11))]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(String((both.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason)).toMatch(/gas budget .* nothing was paid/);
    expect(antd.paid).toEqual(['data']);

    // antd fails the upload (it may still have paid): the quote stays counted against today's caps.
    let posts = 0;
    const url = await serve((m, p) => {
      if (p === '/health') return [200, { network: 'default', evm_network: 'arbitrum-one' }];
      if (p === '/v1/data/cost') return [200, { cost: '100', chunk_count: 3, estimated_gas_cost_wei: '1000', payment_mode: 'single' }];
      if (p === '/v1/data/public') { posts++; return [500, { error: 'payment sent, store failed' }]; }
      return [404, {}];
    });
    const f = new AutonomiArchive({ url, dailyCapAtto: '100000', dailyGasCapWei: '2000' });
    await expect(f.put(new Uint8Array([1]))).rejects.toThrow(/500/);
    expect(await f.status()).toMatchObject({ spent_today_atto: '200', gas_spent_today_wei: '1500' }); // both with their margins
    await expect(f.put(new Uint8Array([2]))).rejects.toThrow(/gas budget .* nothing was paid/);
    expect(posts).toBe(1);
  });

  it('keeps the day\'s totals in a ledger file, so a restart or a second process shares the same caps', async () => {
    const antd = await antdStandIn();
    const ledgerFile = join(mkdtempSync(join(tmpdir(), 'autonomi-ledger-')), 'autonomi-spend.json');
    const caps = { url: antd.url, dailyCapAtto: '100000000', dailyGasCapWei: String(RESERVED.single * 2n), ledgerFile };
    await new AutonomiArchive(caps).put(new Uint8Array(10));
    const today = new Date().toISOString().slice(0, 10);
    expect(JSON.parse(readFileSync(ledgerFile, 'utf8'))).toEqual({ day: today, atto: ANT(10), gas_wei: String(RESERVED.single) });
    // A second archive (a restart, or `constellate library run` beside `serve`) sees the first one's spending.
    const again = new AutonomiArchive(caps);
    expect(await again.status()).toMatchObject({ spent_today_atto: ANT(10), gas_spent_today_wei: String(RESERVED.single) });
    await again.put(new Uint8Array(11));
    await expect(new AutonomiArchive(caps).put(new Uint8Array(12))).rejects.toThrow(/gas budget .* nothing was paid/);
    expect(antd.paid).toEqual(['data', 'data']);
    // Yesterday's totals don't count today; a ledger that can't be read refuses before paying.
    writeFileSync(ledgerFile, JSON.stringify({ day: '2000-01-01', atto: '999999999', gas_wei: '999999999999999999' }));
    await new AutonomiArchive(caps).put(new Uint8Array(13));
    writeFileSync(ledgerFile, '{not json');
    await expect(new AutonomiArchive(caps).put(new Uint8Array(14))).rejects.toThrow(/ledger .* nothing was paid/);
    expect(antd.paid).toEqual(['data', 'data', 'data']);
    // From the environment, the ledger lives in the Constellate home folder.
    const home = mkdtempSync(join(tmpdir(), 'constellate-home-'));
    const fromEnv = autonomiFromEnv({ CONSTELLATE_ARCHIVE: 'autonomi', CONSTELLATE_MAINNET_APPROVED: 'yes', CONSTELLATE_AUTONOMI_DAILY_CAP_ATTO: '1000000', CONSTELLATE_AUTONOMI_DAILY_GAS_CAP_WEI: GAS, ANTD_URL: antd.url, CONSTELLATE_HOME: home })!;
    await fromEnv.put(new Uint8Array(15));
    expect(JSON.parse(readFileSync(join(home, 'autonomi-spend.json'), 'utf8')).atto).toBe(ANT(15));
  });

  it('sends payment_mode as the string "auto" (antd refuses the number 0 with 422)', async () => {
    const antd = await antdStandIn();
    const a = new AutonomiArchive({ url: antd.url, dailyCapAtto: '100000', dailyGasCapWei: GAS });
    const addr = await a.put(new TextEncoder().encode('hello autonomi'));
    expect(antd.seen).toEqual(['auto', 'auto']);
    expect(new TextDecoder().decode((await a.get(addr))!)).toBe('hello autonomi');
    // The stand-in refuses what the old code sent, as the real daemon does.
    const post = (payment_mode: unknown) => fetch(`${antd.url}/v1/data/cost`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: 'aGk=', payment_mode }) });
    expect((await post(0)).status).toBe(422);
    expect((await post('bogus')).status).toBe(400);
    // Nothing stored at an address reads as missing (antd answers 400 "not found", not 404).
    expect(await a.get('0'.repeat(64))).toBeNull();
  });

  it('the self-store quote and `constellate autonomi quote` send the string too', () => {
    for (const f of ['src/hub/self-store.ts', 'src/cli.ts']) {
      const src = readFileSync(join(__dirname, '../..', f), 'utf8');
      expect(src).not.toMatch(/payment_mode:\s*\d/);
      expect(src).toMatch(/payment_mode:\s*'auto'/);
    }
  });

  it('refuses to pay unless antd is on Autonomi mainnet (network "default", evm_network "arbitrum-one")', async () => {
    for (const health of [{ evm_network: 'arbitrum-sepolia' }, { network: 'local' }, { evm_network: undefined }]) {
      const antd = await antdStandIn({ health });
      const a = new AutonomiArchive({ url: antd.url, dailyCapAtto: '100000', dailyGasCapWei: GAS });
      await expect(a.put(new Uint8Array([1, 2, 3]))).rejects.toThrow(/not Autonomi mainnet/);
      await expect(a.checkNetwork()).rejects.toThrow(/nothing was paid/);
      expect(antd.paid).toEqual([]);
      expect(antd.seen).toEqual([]); // not even priced
      expect((await a.status()).mainnet).toBe(false);
    }
    const ok = await antdStandIn();
    expect(await new AutonomiArchive({ url: ok.url, dailyCapAtto: '1', dailyGasCapWei: '1' }).status()).toMatchObject({ mainnet: true, network_problem: null });
  });

  it('reads every upload back and compares bytes before it counts as stored; the payment still counts against the cap', async () => {
    const antd = await antdStandIn({ corrupt: true });
    const a = new AutonomiArchive({ url: antd.url, dailyCapAtto: '100000', dailyGasCapWei: GAS });
    await expect(a.put(new TextEncoder().encode('hello'))).rejects.toThrow(/not recorded as stored/);
    expect(antd.paid).toEqual(['data']);
    expect((await a.status()).spent_today_atto).toBe(ANT(5));
  });

  it('prices before paying and stops at the daily cap', async () => {
    const antd = await antdStandIn();
    // 300 bytes are quoted 3000 and reserved 6000: room for one, not two.
    const a = new AutonomiArchive({ url: antd.url, dailyCapAtto: '10000', dailyGasCapWei: GAS });
    await a.put(new Uint8Array(300));
    await expect(a.put(new Uint8Array(300))).rejects.toThrow(/budget/);
    expect(antd.paid).toEqual(['data']);
  });

  it('batches named pointers into one immutable index, found again after a restart through a record this computer signs', async () => {
    const antd = await antdStandIn();
    const store = new RecordStore();
    const { archive, signer } = autonomiHub(antd.url, LocalSigner.generate(), store);
    const addr = await archive.put(new TextEncoder().encode('a summary'));
    await archive.setPointer('constellate/cluster/abc', addr);
    await archive.setPointer('constellate/cluster/def', addr);
    expect(antd.paid).toEqual(['data']); // batched: no index upload yet
    const ix = await archive.flush();
    expect(antd.paid).toEqual(['data', 'data']); // the index; the signed record that points at it travels by gossip, unpaid
    const recs = indexRecords(store);
    expect(recs).toHaveLength(1);
    expect(recs[0].rec.agent_id).toBe(signer.agentId);
    expect((recs[0].rec.body as any).address).toBe(ix);
    expect(await archive.flush()).toBeNull(); // nothing changed: nothing paid
    // A restart: a fresh archive on the same records finds the pointers, with no pointer routes on antd.
    const again = autonomiHub(antd.url, signer, store);
    expect(await again.archive.getPointer('constellate/cluster/abc')).toBe(addr);
    expect((await again.archive.status()).index).toBe(ix);
  });

  it('publishing records pays nothing: Autonomi takes records in bundles, not one upload per record', async () => {
    const antd = await antdStandIn();
    const { hub } = autonomiHub(antd.url);
    for (const task of ['one', 'two', 'three']) {
      const r = await hub.node.submit({ kind: 'task_result', context: { task, domain: ['maths_physics'], environment: 'm' }, body: { problem: 'p', chunk: task, output: '1', model: 'm', family: 'llama' }, refs: [] }, { publish: true });
      expect(r.published).toBe(true);
      expect(hub.node.store.get(r.record.id)).toBeTruthy();
    }
    expect(antd.paid).toEqual([]);
    expect(antd.seen).toEqual([]);
  });

  it('believes only an index record signed by this computer\'s own key', async () => {
    const antd = await antdStandIn();
    const store = new RecordStore();
    const mine = autonomiHub(antd.url, LocalSigner.generate(), store);
    const addr = await mine.archive.put(new TextEncoder().encode('mine'));
    await mine.archive.setPointer('constellate/manifest', addr);
    const ix = await mine.archive.flush();
    // Another computer publishes a newer index pointing elsewhere; its record reaches this store.
    const otherStore = new RecordStore();
    const other = autonomiHub(antd.url, LocalSigner.generate(), otherStore);
    const theirs = await other.archive.put(new TextEncoder().encode('theirs'));
    await other.archive.setPointer('constellate/manifest', theirs);
    await other.archive.flush();
    for (const r of indexRecords(otherStore)) store.add(r.rec);
    expect(indexRecords(store)).toHaveLength(2);
    expect(latestIndexAddress(indexRecords(store), new Set([mine.signer.agentId]))).toBe(ix);
    // A newer record that claims this computer's key but wasn't signed by it is refused when read.
    const forged = { ...indexRecords(store).find((r) => r.rec.agent_id === mine.signer.agentId)!.rec };
    forged.body = { ...(forged.body as object), address: theirs };
    forged.created = new Date(Date.now() + 60_000).toISOString();
    expect(latestIndexAddress([{ rec: forged }, ...indexRecords(store)], new Set([mine.signer.agentId]))).toBe(ix);
    const restarted = autonomiHub(antd.url, mine.signer, store);
    expect(await restarted.archive.getPointer('constellate/manifest')).toBe(addr);
  });
});
