import { describe, it, expect, afterEach, vi } from 'vitest';
import { createServer, request, type Server } from 'node:http';
import { createHmac } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AutonomiArchive, BudgetRefused } from '../../src/store/autonomi.js';
import { LocalSigner } from '../../src/core/identity.js';
import { Hub } from '../../src/hub/hub.js';
import { LIBRARY_POINTER } from '../../src/hub/keeper.js';
import { decodeCanonical } from '../../src/core/canonical.js';
import { RecordStore } from '../../src/store/records.js';
import { WebServer, fromThisComputer } from '../../src/web/server.js';
import { registerAppRoutes } from '../../src/web/app.js';
import { registerFundingRoutes } from '../../src/economy/funding-routes.js';
import { CreditLedger } from '../../src/economy/credits.js';
import { registerEconomyRoutes } from '../../src/economy/routes.js';
import { TestnetLedger } from '../../src/economy/rail.js';
import { fundingConfig } from '../../src/economy/funding.js';

/**
 * Before real money (docs/MAINNET.md): the library's index is never lost or rolled back, changes reach this computer's
 * app only from itself, the daily caps never fail open, and every command reads the same switches as the app.
 * Everything here runs against a stand-in antd on a random local port; nothing is paid.
 */
const servers: Server[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.close(); });
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const MAINNET = { status: 'ok', network: 'default', version: '0.11.0', evm_network: 'arbitrum-one' };
const GAS = '1000000000000000';

/** A stand-in antd (v0.11 shapes) that records every call. */
async function antd(o: { health?: Record<string, unknown>; quote?: (bytes: number) => Record<string, unknown>; failPaid?: number[] } = {}) {
  const chunks = new Map<string, string>(); const paid: string[] = []; const calls: string[] = [];
  const s = createServer(async (req, res) => {
    const c: Buffer[] = []; for await (const x of req) c.push(x as Buffer);
    const b = c.length ? JSON.parse(Buffer.concat(c).toString()) : undefined;
    const m = req.method!, p = req.url!;
    calls.push(`${m} ${p}`);
    const send = (code: number, out: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(out)); };
    if (m === 'GET' && p === '/health') return send(200, { ...MAINNET, ...o.health });
    if (m === 'POST' && p === '/v1/data/cost') { const n = Buffer.from(b.data, 'base64').length; return send(200, o.quote ? o.quote(n) : { cost: String(n * 10), estimated_gas_cost_wei: '1000', payment_mode: 'single' }); }
    if (m === 'POST' && p === '/v1/data/public') {
      const a = createHmac('sha256', 'k').update(b.data).digest('hex'); chunks.set(a, b.data); paid.push('data');
      // Paid, then the answer is lost (a 5xx after payment).
      if (o.failPaid?.includes(paid.length)) return send(500, { error: 'upload failed after payment' });
      return send(200, { address: a });
    }
    if (m === 'POST' && p.startsWith('/v1/wallet/approve')) { paid.push('approve'); return send(200, { approved: true }); }
    const g = p.match(/^\/v1\/data\/public\/([0-9a-f]{64})$/);
    if (m === 'GET' && g) return chunks.has(g[1]) ? send(200, { data: chunks.get(g[1]) }) : send(400, { error: 'not found' });
    return send(404, { error: 'Not Found' });
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return { url: `http://127.0.0.1:${(s.address() as { port: number }).port}`, paid, calls };
}

const archiveAt = (url: string, extra: Partial<ConstructorParameters<typeof AutonomiArchive>[0]> = {}) => new AutonomiArchive({ url, dailyCapAtto: '1000000000', dailyGasCapWei: GAS, flushEveryMs: 60_000, ...extra });
const indexRecords = (store: RecordStore) => store.ofKind('receipt', { includePrivate: true }).filter((r) => (r.rec.body as { type?: string }).type === 'archive_index');
const ctx = { task: 'a task', domain: ['ci'], environment: 'node 22' };
const failure = (i: number) => ({ kind: 'failure' as const, context: ctx, body: { approach: `approach ${i}`, outcome: 'error', error_summary: `broke ${i}`, confidence: 0.6 } });

describe('the library index is written before records count as archived', () => {
  it('a library run writes its index right away (no batch wait), and a fresh computer restores from it alone', async () => {
    const home = tmp('keeper-');
    process.env.CONSTELLATE_HOME = home;
    try {
      const a = await antd();
      const signer = LocalSigner.generate(), store = new RecordStore();
      const keeper = new Hub({ signer, store, archive: archiveAt(a.url), preview: false });
      const author = new Hub({ signer: LocalSigner.generate(), preview: false }), friend = new Hub({ signer: LocalSigner.generate(), preview: false });
      const { record } = await author.node.submit(failure(1), { publish: true });
      keeper.node.ingest(record); friend.node.ingest(record);
      keeper.node.ingest((await friend.confirm(record.id, { note: 'same here' }, { publish: true })).record);
      expect(await keeper.keeper.run()).toMatchObject({ uploaded: true, records: 2 });
      // Bundle, manifest and index, with no explicit flush: the 60-second batch didn't have to pass.
      expect(a.paid).toEqual(['data', 'data', 'data']);
      expect(indexRecords(store)).toHaveLength(1);
      // A fresh computer with nothing but that one signed index record finds the library and restores it.
      const only = new RecordStore(); only.add(indexRecords(store)[0].rec);
      const fresh = new Hub({ signer, store: only, archive: archiveAt(a.url), preview: false });
      expect(await fresh.keeper.restore()).toMatchObject({ bundles: 1, added: 2, refused: 0 });
    } finally { delete process.env.CONSTELLATE_HOME; }
  });

  it('a cap that refuses the index after the bundle is paid: the next run finishes it and never pays for the bundle again', async () => {
    const home = tmp('keeper-cap-');
    process.env.CONSTELLATE_HOME = home;
    try {
      const a = await antd();
      const signer = LocalSigner.generate(), store = new RecordStore();
      // The stand-in quotes 1000 wei of gas, reserved as 1500: 3000 a day pays for the bundle and the manifest only.
      const keeper = new Hub({ signer, store, archive: archiveAt(a.url, { dailyGasCapWei: '3000' }), preview: false });
      const author = new Hub({ signer: LocalSigner.generate(), preview: false }), friend = new Hub({ signer: LocalSigner.generate(), preview: false });
      const { record } = await author.node.submit(failure(1), { publish: true });
      keeper.node.ingest(record); friend.node.ingest(record);
      keeper.node.ingest((await friend.confirm(record.id, { note: 'same here' }, { publish: true })).record);
      await expect(keeper.keeper.run()).rejects.toThrow(/gas budget.*nothing was paid/);
      expect(a.paid).toEqual(['data', 'data']);
      expect(keeper.keeper.hasArchived()).toBe(false);
      // Same day, same process: refused again before paying anything.
      await expect(keeper.keeper.run()).rejects.toThrow(/gas budget/);
      expect(a.paid).toEqual(['data', 'data']);
      // Next start with room (a new day): only the index is paid for; the bundle and manifest aren't bought twice.
      const next = new Hub({ signer, store, archive: archiveAt(a.url), preview: false });
      expect(await next.keeper.run()).toMatchObject({ uploaded: true, records: 2 });
      expect(a.paid).toEqual(['data', 'data', 'data']);
      expect(await next.keeper.run()).toMatchObject({ uploaded: false });
      const only = new RecordStore(); only.add(indexRecords(store).at(-1)!.rec);
      expect(await new Hub({ signer, store: only, archive: archiveAt(a.url), preview: false }).keeper.restore()).toMatchObject({ bundles: 1, added: 2 });
    } finally { delete process.env.CONSTELLATE_HOME; }
  });

  it('an index upload that fails after paying: a same-process retry writes it before anything counts as archived', async () => {
    const home = tmp('keeper-5xx-');
    process.env.CONSTELLATE_HOME = home;
    try {
      const a = await antd({ failPaid: [3] }); // bundle, manifest, then the index is paid for and answers 500
      const signer = LocalSigner.generate(), store = new RecordStore();
      const keeper = new Hub({ signer, store, archive: archiveAt(a.url), preview: false });
      const author = new Hub({ signer: LocalSigner.generate(), preview: false }), friend = new Hub({ signer: LocalSigner.generate(), preview: false });
      const { record } = await author.node.submit(failure(1), { publish: true });
      keeper.node.ingest(record); friend.node.ingest(record);
      keeper.node.ingest((await friend.confirm(record.id, { note: 'same here' }, { publish: true })).record);
      await expect(keeper.keeper.run()).rejects.toThrow(/autonomi 500/);
      expect(a.paid).toEqual(['data', 'data', 'data']);
      expect(keeper.keeper.hasArchived()).toBe(false);
      expect(indexRecords(store)).toHaveLength(0);
      // Same process, same archive: the index is paid for again and written; only then are the records archived.
      expect(await keeper.keeper.run()).toMatchObject({ uploaded: true, records: 2 });
      expect(a.paid).toEqual(['data', 'data', 'data', 'data']);
      expect(keeper.keeper.hasArchived()).toBe(true);
      const ix = indexRecords(store);
      expect(ix).toHaveLength(1);
      expect(JSON.parse(readFileSync(join(home, 'library.json'), 'utf8')).pending).toBeUndefined();
      const pointers = JSON.parse(Buffer.from((await archiveAt(a.url).get((ix[0].rec.body as { address: string }).address))!).toString('utf8')).pointers;
      const named = pointers[LIBRARY_POINTER] as string;
      expect(decodeCanonical<{ app: string; bundles: unknown[] }>((await archiveAt(a.url).get(named))!)).toMatchObject({ app: 'constellate-library', bundles: [{ count: 2 }] });
      expect(await keeper.keeper.run()).toMatchObject({ uploaded: false });
      // A fresh computer with only that index record restores both records.
      const only = new RecordStore(); only.add(ix[0].rec);
      expect(await new Hub({ signer, store: only, archive: archiveAt(a.url), preview: false }).keeper.restore()).toMatchObject({ bundles: 1, added: 2, refused: 0 });
    } finally { delete process.env.CONSTELLATE_HOME; }
  });

  it('a clock behind the newest index: runs, index writes and closing refuse before paying; once it passes, one run finishes', async () => {
    const home = tmp('keeper-clock-');
    process.env.CONSTELLATE_HOME = home;
    try {
      const a = await antd();
      const signer = LocalSigner.generate(), store = new RecordStore(), archive = archiveAt(a.url);
      const keeper = new Hub({ signer, store, archive, preview: false });
      const author = new Hub({ signer: LocalSigner.generate(), preview: false }), friend = new Hub({ signer: LocalSigner.generate(), preview: false });
      const add = async (i: number) => {
        const { record } = await author.node.submit(failure(i), { publish: true });
        keeper.node.ingest(record); friend.node.ingest(record);
        keeper.node.ingest((await friend.confirm(record.id, { note: 'same here' }, { publish: true })).record);
      };
      await add(1);
      expect(await keeper.keeper.run()).toMatchObject({ uploaded: true });
      expect(a.paid).toHaveLength(3);
      await add(2);
      // The clock goes back an hour: a new index would be signed as older than the one a fresh computer finds.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() - 3_600_000);
      const clock = /clock .* isn't later than the newest index it trusts.*nothing was paid.*check this computer's clock/;
      await expect(keeper.keeper.run()).rejects.toThrow(clock);
      await expect(keeper.keeper.run()).rejects.toThrow(clock);
      await archive.setPointer('constellate/other', '0'.repeat(64));
      await expect(archive.flush()).rejects.toThrow(clock); // the 10-minute timer and closing the hub flush the same way
      await expect(archive.flush()).rejects.toThrow(clock);
      expect(a.paid).toHaveLength(3);
      expect(indexRecords(store)).toHaveLength(1);
      // The clock is right again: one run pays for bundle, manifest and index (with the pending pointer) and finishes.
      vi.useRealTimers();
      expect(await keeper.keeper.run()).toMatchObject({ uploaded: true, records: 2 });
      expect(a.paid).toHaveLength(6);
      expect(indexRecords(store)).toHaveLength(2);
      expect(JSON.parse(readFileSync(join(home, 'library.json'), 'utf8')).pending).toBeUndefined();
      expect(await archive.flush()).toBeNull(); // nothing left pending
      expect(await keeper.keeper.run()).toMatchObject({ uploaded: false });
    } finally { vi.useRealTimers(); delete process.env.CONSTELLATE_HOME; }
  });

  it('closing the hub writes a pending index change', async () => {
    const a = await antd();
    const store = new RecordStore(), archive = archiveAt(a.url);
    const hub = new Hub({ signer: LocalSigner.generate(), store, archive, preview: false });
    await archive.setPointer('constellate/manifest', await archive.put(new TextEncoder().encode('m')));
    expect(indexRecords(store)).toHaveLength(0); // batched
    await hub.close();
    expect(indexRecords(store)).toHaveLength(1);
    expect(a.paid).toEqual(['data', 'data']);
  });
});

describe('the index is never rolled back when this computer starts with another key', () => {
  it('index signers persist: a start with a different key (offline, before x0x) still trusts the earlier index', async () => {
    const a = await antd();
    const state = join(tmp('index-state-'), 'autonomi-index.json'), store = new RecordStore();
    const first = LocalSigner.generate();
    const archA = archiveAt(a.url, { indexStateFile: state });
    new Hub({ signer: first, store, archive: archA, preview: false });
    const addr = await archA.put(new TextEncoder().encode('library manifest'));
    await archA.setPointer('constellate-library', addr);
    const ix = await archA.flush();
    expect(JSON.parse(readFileSync(state, 'utf8'))).toMatchObject({ signers: [first.agentId], last: { address: ix } });
    // The next start signs with another key (x0x not up yet): the index the first key signed is still believed.
    const archB = archiveAt(a.url, { indexStateFile: state });
    new Hub({ signer: LocalSigner.generate(), store, archive: archB, preview: false });
    expect(await archB.getPointer('constellate-library')).toBe(addr);
    expect((await archB.status()).index).toBe(ix);
  });

  it('refuses to read or write pointers when the newest index it has seen is missing, and pays nothing', async () => {
    const a = await antd();
    const signer = LocalSigner.generate();
    const state = join(tmp('index-state-'), 'autonomi-index.json');
    writeFileSync(state, JSON.stringify({ signers: [signer.agentId], last: { address: 'ab'.repeat(32), created: new Date().toISOString() } }));
    const archive = archiveAt(a.url, { indexStateFile: state });
    new Hub({ signer, store: new RecordStore(), archive, preview: false }); // its records don't hold that index
    await expect(archive.setPointer('constellate-library', 'cd'.repeat(32))).rejects.toThrow(/isn't among the records it trusts/);
    await expect(archive.getPointer('constellate-library')).rejects.toThrow(/isn't among the records it trusts/);
    expect(await archive.flush()).toBeNull();
    expect(a.paid).toEqual([]);
  });

  it('a computer that has archived before won\'t start an empty index over that history', async () => {
    const a = await antd();
    const archive = archiveAt(a.url);
    archive.attachIndexRecords({ publish: async () => { throw new Error('not reached'); }, latest: () => null, hasHistory: () => true });
    await expect(archive.setPointer('constellate-library', 'cd'.repeat(32))).rejects.toThrow(/archived before/);
    expect(await archive.flush()).toBeNull();
    expect(a.paid).toEqual([]);
  });
});

describe('the daily caps never fail open', () => {
  it('a quote without both the cost and the gas as whole numbers is refused before paying', async () => {
    for (const quote of [{ cost: '100' }, { cost: '1e3', estimated_gas_cost_wei: '10' }, { estimated_gas_cost_wei: '10' }, { cost: 100, estimated_gas_cost_wei: '10' }, { cost: '100', estimated_gas_cost_wei: '-1' }]) {
      const a = await antd({ quote: () => quote });
      const err = await archiveAt(a.url).put(new Uint8Array(10)).catch((e) => e);
      expect(err).toBeInstanceOf(BudgetRefused);
      expect(err.message).toMatch(/can't be checked against the daily caps; nothing was paid/);
      expect(a.paid).toEqual([]);
    }
  });

  it('the spending ledger is locked across processes; a lock left by a crashed process is taken over', async () => {
    const a = await antd();
    const ledgerFile = join(tmp('ledger-'), 'autonomi-spend.json');
    writeFileSync(`${ledgerFile}.lock`, '');
    await expect(archiveAt(a.url, { ledgerFile }).put(new Uint8Array(10))).rejects.toThrow(/locked by another process.*nothing was paid/);
    expect(a.paid).toEqual([]);
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${ledgerFile}.lock`, old, old);
    await archiveAt(a.url, { ledgerFile }).put(new Uint8Array(10));
    expect(a.paid).toEqual(['data']);
    expect(JSON.parse(readFileSync(ledgerFile, 'utf8'))).toMatchObject({ atto: '200', gas_wei: '1500' }); // ANT and gas reserved with their margins
  }, 20_000);

  it('only one waiter takes over a stale lock: while another holds the takeover, the stale lock stays and nothing is paid', async () => {
    const a = await antd();
    const ledgerFile = join(tmp('ledger-race-'), 'autonomi-spend.json');
    const old = new Date(Date.now() - 60_000);
    writeFileSync(`${ledgerFile}.lock`, ''); utimesSync(`${ledgerFile}.lock`, old, old);
    writeFileSync(`${ledgerFile}.lock.takeover`, ''); // another waiter is mid-takeover
    await expect(archiveAt(a.url, { ledgerFile }).put(new Uint8Array(10))).rejects.toThrow(/locked by another process.*\.takeover.*nothing was paid/);
    expect(existsSync(`${ledgerFile}.lock`)).toBe(true);
    expect(a.paid).toEqual([]);
    // That waiter finishes (its takeover file goes): the stale lock is taken over once, and the ledger counts the upload.
    unlinkSync(`${ledgerFile}.lock.takeover`);
    await archiveAt(a.url, { ledgerFile }).put(new Uint8Array(10));
    expect(a.paid).toEqual(['data']);
    expect(existsSync(`${ledgerFile}.lock`)).toBe(false);
    expect(existsSync(`${ledgerFile}.lock.takeover`)).toBe(false);
  }, 20_000);

  it('a takeover file left by a crash (older than 60 seconds) is removed, and the stale lock is then taken over', async () => {
    const a = await antd();
    const ledgerFile = join(tmp('ledger-crash-'), 'autonomi-spend.json');
    const old = new Date(Date.now() - 61_000);
    writeFileSync(`${ledgerFile}.lock`, ''); utimesSync(`${ledgerFile}.lock`, old, old);
    writeFileSync(`${ledgerFile}.lock.takeover`, ''); utimesSync(`${ledgerFile}.lock.takeover`, old, old);
    await archiveAt(a.url, { ledgerFile }).put(new Uint8Array(10));
    expect(a.paid).toEqual(['data']);
    expect(JSON.parse(readFileSync(ledgerFile, 'utf8'))).toMatchObject({ atto: '200' });
    expect(readdirSync(dirname(ledgerFile)).sort()).toEqual(['autonomi-spend.json']); // no lock, takeover or moved-aside file left
  }, 20_000);
});

describe('changes are accepted only from the app on this computer', () => {
  const send = (port: number, headers: Record<string, string>, path = '/api/x0x-test/send') => new Promise<number>((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port, path, method: 'POST', headers }, (res) => { res.resume(); resolve(res.statusCode!); });
    r.on('error', reject); r.end('{}');
  });

  it('refuses another Host (DNS rebinding), another Origin (CSRF), and anything but JSON', async () => {
    const hub = new Hub({ signer: LocalSigner.generate(), preview: false });
    const web = new WebServer(hub); registerAppRoutes(web); await web.listen(0);
    const port = Number(new URL(web.url).port);
    const json = { 'content-type': 'application/json' };
    try {
      expect(await send(port, { ...json, host: `127.0.0.1:${port}` })).toBe(409); // reached the route: nothing to send yet
      expect(await send(port, { ...json, host: `localhost:${port}`, origin: `http://localhost:${port}` })).toBe(409);
      expect(await send(port, { ...json, host: `evil.example:${port}` })).toBe(403);
      expect(await send(port, { ...json, host: '127.0.0.1:1' })).toBe(403); // another port is another origin
      expect(await send(port, { ...json, host: `127.0.0.1:${port}`, origin: 'https://evil.example' })).toBe(403);
      expect(await send(port, { ...json, host: `127.0.0.1:${port}`, origin: 'null' })).toBe(403);
      expect(await send(port, { host: `127.0.0.1:${port}`, 'content-type': 'text/plain' })).toBe(415);
      expect(await send(port, { host: `127.0.0.1:${port}` })).toBe(415);
      // Owner-only reads look at the Host as well as the peer: a tunnel to this port doesn't make a visitor the owner.
      expect(fromThisComputer({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: `127.0.0.1:${port}` } } as never)).toBe(true);
      expect(fromThisComputer({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'my-tunnel.example.com' } } as never)).toBe(false);
      expect(fromThisComputer({ socket: { remoteAddress: '203.0.113.9' }, headers: { host: `127.0.0.1:${port}` } } as never)).toBe(false);
    } finally { await web.close(); }
  });

  it('routes that authenticate themselves still answer callers from the public address (the Stripe webhook, x402 sponsoring)', async () => {
    const hub = new Hub({ signer: LocalSigner.generate(), preview: false });
    const web = new WebServer(hub); registerAppRoutes(web);
    registerEconomyRoutes(web, hub.attachRail(new TestnetLedger()));
    const cfg = fundingConfig({ CONSTELLATE_PAYMENTS: 'test' }, { get: (n: string) => ({ stripe: 'sk_test_x', 'stripe-webhook': 'whsec_hook' } as Record<string, string>)[n] })!;
    registerFundingRoutes(web, hub, { ledger: new CreditLedger(null), cfg });
    await web.listen(0);
    const port = Number(new URL(web.url).port);
    // As they arrive through CONSTELLATE_PUBLIC_URL: a public Host, no Origin, not JSON.
    const outside = { host: 'hooks.example.com', 'content-type': 'text/plain' };
    try {
      // Each reaches its own check (the signature, the problem) instead of the local-only refusal.
      expect(await send(port, { ...outside, 'stripe-signature': 't=1,v1=00' }, '/api/funds/stripe/webhook')).toBe(400);
      expect(await send(port, outside, `/api/problems/${'ab'.repeat(32)}/sponsor`)).toBe(404);
      // Everything else from that address is still refused.
      expect(await send(port, { ...outside, 'content-type': 'application/json' }, '/api/funds/stripe/checkout')).toBe(403);
    } finally { await web.close(); }
  });

  it('the web app sends its changes as JSON', () => {
    const ui = readFileSync(join(__dirname, '../../src/web/public/js/ui.js'), 'utf8');
    expect(ui).toMatch(/'content-type': 'application\/json'/);
  });
});

describe('approving the wallet checks the network first', () => {
  it('a testnet antd: the approve route and approve() refuse, and antd never sees an approve call', async () => {
    const a = await antd({ health: { evm_network: 'arbitrum-sepolia' } });
    const archive = archiveAt(a.url);
    const hub = new Hub({ signer: LocalSigner.generate(), preview: false });
    const web = new WebServer(hub); registerAppRoutes(web);
    // The approve route exists once payments are on (test or live); a minimal test config is enough here.
    registerFundingRoutes(web, hub, { ledger: new CreditLedger(null), cfg: { mode: 'test', minPayout: 1 } as never, autonomi: archive }); await web.listen(0);
    try {
      const r = await fetch(`${web.url}/api/funds/autonomi/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(r.status).toBe(400);
      expect((await r.json()).error).toMatch(/not Autonomi mainnet/);
      await expect(archive.approve()).rejects.toThrow(/not Autonomi mainnet/);
      expect(a.calls.filter((c) => c.includes('/v1/wallet'))).toEqual([]);
      expect(a.paid).toEqual([]);
    } finally { await web.close(); }
  });
});

describe('every command reads serve.env', () => {
  it('`constellate autonomi status` uses the antd and caps from serve.env, as the app does', async () => {
    const a = await antd();
    const home = tmp('cli-home-');
    writeFileSync(join(home, 'serve.env'), [
      'CONSTELLATE_MAINNET_APPROVED=yes',
      'CONSTELLATE_AUTONOMI_DAILY_CAP_ATTO=200000000000000000000',
      `CONSTELLATE_AUTONOMI_DAILY_GAS_CAP_WEI=${GAS}`,
      `ANTD_URL=${a.url}`,
    ].join('\n'));
    const env: NodeJS.ProcessEnv = { ...process.env, CONSTELLATE_HOME: home, CONSTELLATE_X0X: 'off', CONSTELLATE_X0X_AUTOJOIN: '0' };
    for (const k of Object.keys(env)) if (k === 'ANTD_URL' || k.startsWith('CONSTELLATE_AUTONOMI_') || k === 'CONSTELLATE_MAINNET_APPROVED' || k === 'CONSTELLATE_ARCHIVE') delete env[k];
    const { stdout } = await promisify(execFile)(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'src/cli.ts', 'autonomi', 'status'], { env });
    expect(JSON.parse(stdout)).toMatchObject({ mainnet: true, network_problem: null, daily_gas_cap_wei: GAS });
    expect(a.calls).toContain('GET /health');
    expect(a.paid).toEqual([]);
  }, 60_000);
});
