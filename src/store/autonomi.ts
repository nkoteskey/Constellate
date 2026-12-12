import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Archive } from './archive.js';
import { verifyRecord, type SignedRecord } from '../core/record.js';

/**
 * Permanent storage on the Autonomi network, through the local `antd` daemon's
 * REST API (antd v0.11: /health, /v1/data/public, /v1/data/cost, /v1/wallet).
 * The daemon holds the wallet (ANT for storage, ETH for gas, on Arbitrum One);
 * Constellate never holds it.
 *
 * Safety:
 * - The daemon must be on Autonomi mainnet (`/health`: network "default",
 *   evm_network "arbitrum-one") before anything is paid.
 * - Every upload is priced first (free) and refused before paying when it
 *   would pass either daily cap: ANT for storage, and ETH for the Arbitrum gas
 *   that pays for it, which on mainnet is most of the real cost. The quote is
 *   counted against today's caps before paying, so uploads running at once
 *   can't pass a cap together, and a failed upload (which may still have paid)
 *   stays counted. The day's totals live in a small ledger file, so a restart
 *   or a second command on the same computer counts against the same day. Then
 *   it is read back and compared byte for byte before it counts as stored.
 * - Named pointers (the library manifest, the latest summary per cluster) live
 *   in one index object. The index is immutable like everything else on
 *   Autonomi: each new version is a new upload, written in batches (at most
 *   every 10 minutes by default) and never retried automatically (the daemon's
 *   docs: "pays on every call, do not retry"). Where the newest index is, is a
 *   record this computer signs (`archive_index`), so it travels like any other
 *   record, and only this computer's own keys are believed when reading it.
 *   Those keys are remembered in a small state file with the newest index this
 *   computer has seen, so a start without the network (signing with its offline
 *   key) still finds the newest index, and writes no index at all rather than
 *   start an incomplete one over history it can't see.
 * - Every call to antd has a timeout; the day's totals are changed under a lock
 *   file, so two processes on this computer can't both pass a cap.
 *
 * OFF unless CONSTELLATE_ARCHIVE=autonomi (see docs/MAINNET.md).
 */
export type PaymentMode = 'auto' | 'merkle' | 'single';

export interface AutonomiOptions {
  url?: string;
  /** Most a day's uploads may cost, in atto-ANT (decimal string). */
  dailyCapAtto: string;
  /** Most a day's uploads may spend on gas, in wei of ETH on Arbitrum One (decimal string). */
  dailyGasCapWei: string;
  /** Batch index updates: write a new index at most this often. */
  flushEveryMs?: number;
  /** antd's payment_mode: "auto" (default), "merkle" or "single". antd answers 422 to anything but a string. */
  paymentMode?: PaymentMode;
  /** Refuse to pay unless antd is on Autonomi mainnet (network "default", evm_network "arbitrum-one"). Default true. */
  requireMainnet?: boolean;
  /**
   * Where today's totals are kept ({day, atto, gas_wei}), so every process on this computer and every restart
   * shares one day's caps. Without it the totals are this object's own.
   */
  ledgerFile?: string;
  /**
   * Which of this computer's keys sign its index records, and the newest index it has seen ({signers, last}), so a
   * start with another key (offline, without x0x) still trusts the others and never writes over an index newer than
   * the one it can see. Without it, only the keys the hub passes in count.
   */
  indexStateFile?: string;
}

/** Where the newest index is: publish a new address, and read the newest one this computer signed. */
export interface IndexRecords {
  publish(address: string): Promise<void>;
  /** The newest index record signed by one of the hub's own keys or `extraSigners`. */
  latest(extraSigners?: readonly string[]): IndexPointer | null;
  /** True when this computer has archived before, so an empty index would drop that history. */
  hasHistory?(): boolean;
}
export interface IndexPointer { address: string; created: string }
interface IndexState { signers: string[]; last?: IndexPointer }

export const MAINNET = { network: 'default', evm_network: 'arbitrum-one' } as const;
export const PAYMENT_MODES: readonly PaymentMode[] = ['auto', 'merkle', 'single'];

/** A daily cap said no before anything was paid. */
export class BudgetRefused extends Error {}

/** How long a call to antd may take: a paid upload can take minutes, everything else is quick. */
const CALL_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
/** Gas is quoted, then paid at the price when the transaction lands: half again as much is reserved. */
export const GAS_MARGIN = { num: 3n, den: 2n } as const;
/**
 * antd's storage quote comes in under what is paid: the first mainnet upload (2026-12-05) cost about 1.65 times its
 * quote in ANT. Twice the quote is reserved, so the day's real spending stays under the ANT cap.
 */
export const STORAGE_MARGIN = { num: 2n, den: 1n } as const;
const withMargin = (n: bigint, m: { num: bigint; den: bigint }) => (n * m.num + m.den - 1n) / m.den;
const DIGITS = /^\d+$/;

/** What antd reports it paid, when it reports a whole number; otherwise what was quoted. */
function paidAmount(reported: unknown, quoted: bigint): bigint {
  return typeof reported === 'string' && /^\d+$/.test(reported) ? BigInt(reported) : quoted;
}
const ADDRESS = /^[0-9a-f]{64}$/;

/** Why this antd /health answer isn't Autonomi mainnet, or null when it is. */
export function networkProblem(health: Record<string, unknown> | null | undefined): string | null {
  if (!health) return 'antd did not answer /health';
  if (health.network !== MAINNET.network || health.evm_network !== MAINNET.evm_network) {
    return `antd is on network "${String(health.network)}" with evm_network "${String(health.evm_network)}", not Autonomi mainnet ("${MAINNET.network}" on "${MAINNET.evm_network}"): start it with --network default and no EVM_NETWORK override`;
  }
  return null;
}

/**
 * Remove a ledger lock left by a process that died. One waiter at a time holds `<lock>.takeover` (created exclusively)
 * and checks again, holding it, that the lock is still stale before removing it; so two waiters that both saw it stale
 * can't both take over, and one can't remove the lock the other has just taken. False when another waiter is taking
 * over. A takeover file older than 60 seconds was left by a crash mid-takeover (a takeover lasts microseconds) and is
 * removed (`clearStaleTakeover`), then the next try takes over.
 */
function clearStaleLock(lock: string): boolean {
  let fd: number;
  try { fd = openSync(`${lock}.takeover`, 'wx'); } catch { clearStaleTakeover(`${lock}.takeover`); return false; }
  try {
    const st = statSync(lock, { throwIfNoEntry: false });
    if (st && Date.now() - st.mtimeMs > 30_000) unlinkSync(lock);
    return true;
  } finally { closeSync(fd); try { unlinkSync(`${lock}.takeover`); } catch { /* already gone */ } }
}

/**
 * Remove a takeover file older than 60 seconds, and only that file: it is moved aside first (atomic), and if what was
 * moved is not the file seen stale (another waiter replaced it meanwhile), it is put back without overwriting anything.
 */
function clearStaleTakeover(t: string) {
  const st = statSync(t, { throwIfNoEntry: false });
  if (!st || Date.now() - st.mtimeMs <= 60_000) return;
  const aside = `${t}.${process.pid}.${randomBytes(4).toString('hex')}`;
  try { renameSync(t, aside); } catch { return; }
  try { if (statSync(aside).ino !== st.ino) linkSync(aside, t); } catch { /* a newer takeover is there */ }
  try { unlinkSync(aside); } catch { /* already gone */ }
}

export class AutonomiArchive implements Archive {
  /** Paid: records go up in bundles (the library, self-store), never one upload per published record. */
  readonly eachRecord = false;
  private readonly url: string;
  private index: Record<string, string> | null = null;
  private dirty = false;
  /** The pointers in the newest trusted index this process has read or written: what a fresh computer would find. */
  private written: Record<string, string> | null = null;
  private timer?: NodeJS.Timeout;
  private day = '';
  private spentToday = 0n;
  private gasToday = 0n;
  private attoPerByte = 0;
  private network: Promise<void> | null = null;
  private records: IndexRecords | null = null;
  readonly log: { at: string; what: string; atto: string; gas_wei?: string }[] = [];

  constructor(private readonly o: AutonomiOptions) {
    this.url = (o.url ?? 'http://127.0.0.1:8082').replace(/\/$/, '');
  }

  private get mode(): PaymentMode { return this.o.paymentMode ?? 'auto'; }

  private async call<T>(method: string, path: string, body?: unknown, timeoutMs = CALL_TIMEOUT_MS): Promise<T> {
    const r = await fetch(this.url + path, { method, headers: body === undefined ? undefined : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) throw new Error(`autonomi ${r.status}: ${String(j.error ?? r.statusText)}`);
    return j as T;
  }

  /** The signed record that says where the newest index is (wired by the hub). */
  attachIndexRecords(r: IndexRecords) {
    this.records = r;
    // An install from before the state file: remember the newest index the hub's keys can see now.
    try { const st = this.indexState(); if (!st.last) this.noteIndex(r.latest(st.signers)); } catch (e) { console.error(String(e)); }
  }

  private indexState(): IndexState {
    const f = this.o.indexStateFile;
    if (!f || !existsSync(f)) return { signers: [] };
    let j: { signers?: unknown; last?: { address?: unknown; created?: unknown } };
    try { j = JSON.parse(readFileSync(f, 'utf8')); } catch { throw new Error(`autonomi: the index state ${f} can't be read; not writing pointers`); }
    const signers = Array.isArray(j.signers) ? j.signers.filter((x): x is string => typeof x === 'string') : [];
    const l = j.last;
    const last = l && typeof l.address === 'string' && ADDRESS.test(l.address) && typeof l.created === 'string' ? { address: l.address, created: l.created } : undefined;
    return { signers, last };
  }

  private saveIndexState(st: IndexState) {
    const f = this.o.indexStateFile;
    if (!f) return;
    mkdirSync(dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(st) + '\n');
    renameSync(tmp, f);
  }

  /** This computer's keys whose index records are believed, kept across restarts and offline starts. */
  indexSigners(): string[] { try { return this.indexState().signers; } catch { return []; } }

  /** Remember more of this computer's own keys as index signers. */
  rememberIndexSigners(ids: Iterable<string>) {
    if (!this.o.indexStateFile) return;
    const st = this.indexState();
    const add = [...new Set(ids)].filter((id) => ADDRESS.test(id) && !st.signers.includes(id));
    if (add.length) this.saveIndexState({ ...st, signers: [...st.signers, ...add] });
  }

  /** Remember the newest trusted index this computer has seen, so nothing older is ever written over it. */
  private noteIndex(p: IndexPointer | null) {
    if (!p || !this.o.indexStateFile) return;
    const st = this.indexState();
    if (!st.last || p.created > st.last.created) this.saveIndexState({ ...st, last: p });
  }

  /** antd's /health, refused unless it is on Autonomi mainnet (when that is required). */
  async checkNetwork(): Promise<Record<string, unknown>> {
    const health = await this.call<Record<string, unknown>>('GET', '/health');
    const problem = this.o.requireMainnet === false ? null : networkProblem(health);
    if (problem) throw new Error(`autonomi: ${problem}; nothing was paid`);
    return health;
  }

  /** Checked once before the first paid call; a failed check is asked again next time. */
  private ensureNetwork() {
    this.network ??= this.checkNetwork().then(() => undefined, (e) => { this.network = null; throw e; });
    return this.network;
  }

  /** Today's totals (UTC day): from the ledger file when there is one, so other processes' spending counts too. */
  private loadToday() {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.day) { this.day = today; this.spentToday = 0n; this.gasToday = 0n; }
    const f = this.o.ledgerFile;
    if (!f || !existsSync(f)) return;
    let j: { day?: unknown; atto?: unknown; gas_wei?: unknown };
    try { j = JSON.parse(readFileSync(f, 'utf8')); } catch { throw new BudgetRefused(`autonomi: the spending ledger ${f} can't be read; nothing was paid`); }
    if (j.day !== today) return;
    if (typeof j.atto !== 'string' || !/^\d+$/.test(j.atto) || typeof j.gas_wei !== 'string' || !/^\d+$/.test(j.gas_wei)) throw new BudgetRefused(`autonomi: the spending ledger ${f} isn't valid; nothing was paid`);
    this.spentToday = BigInt(j.atto);
    this.gasToday = BigInt(j.gas_wei);
  }

  private saveToday() {
    const f = this.o.ledgerFile;
    if (!f) return;
    try {
      mkdirSync(dirname(f), { recursive: true });
      const tmp = `${f}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ day: this.day, atto: this.spentToday.toString(), gas_wei: this.gasToday.toString() }) + '\n');
      renameSync(tmp, f);
    } catch (e) { throw new BudgetRefused(`autonomi: couldn't write the spending ledger ${f} (${(e as Error).message}); nothing was paid`); }
  }

  /**
   * Run `fn` holding the ledger's lock file (created exclusively), so two processes on this computer never read the
   * same total and both pay. A lock left by a process that died is taken over after 30 seconds (`clearStaleLock`); if
   * the lock can't be had, nothing is paid.
   */
  private withLedgerLock<T>(fn: () => T): T {
    const f = this.o.ledgerFile;
    if (!f) return fn();
    const lock = `${f}.lock`;
    try { mkdirSync(dirname(f), { recursive: true }); } catch (e) { throw new BudgetRefused(`autonomi: couldn't reach the spending ledger (${(e as Error).message}); nothing was paid`); }
    const nap = new Int32Array(new SharedArrayBuffer(4));
    let fd: number | null = null;
    for (let i = 0; fd === null; i++) {
      try { fd = openSync(lock, 'wx'); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw new BudgetRefused(`autonomi: couldn't lock the spending ledger (${(e as Error).message}); nothing was paid`);
        try { if (Date.now() - statSync(lock).mtimeMs > 30_000 && clearStaleLock(lock)) continue; } catch { continue; }
        if (i >= 300) throw new BudgetRefused(`autonomi: the spending ledger is locked by another process (${lock}${existsSync(`${lock}.takeover`) ? `, or ${lock}.takeover` : ''}); nothing was paid`);
        Atomics.wait(nap, 0, 0, 10);
      }
    }
    try { return fn(); } finally { closeSync(fd); try { unlinkSync(lock); } catch { /* already gone */ } }
  }

  /**
   * Both of today's caps, checked and then counted before anything is paid (synchronously and under the ledger's
   * lock, so uploads running at once, in this process or another, can't both pass). A refusal changes neither
   * total. Returns the day it was counted against.
   */
  private reserve(cost: bigint, gas: bigint): string { return this.withLedgerLock(() => this.reserveLocked(cost, gas)); }

  private reserveLocked(cost: bigint, gas: bigint): string {
    this.loadToday();
    if (this.spentToday + cost > BigInt(this.o.dailyCapAtto)) throw new BudgetRefused(`autonomi: today's storage budget (${this.o.dailyCapAtto} atto-ANT) would be exceeded; nothing was paid`);
    if (this.gasToday + gas > BigInt(this.o.dailyGasCapWei)) throw new BudgetRefused(`autonomi: today's gas budget (${this.o.dailyGasCapWei} wei) would be exceeded; nothing was paid`);
    const before = [this.spentToday, this.gasToday] as const;
    this.spentToday += cost;
    this.gasToday += gas;
    try { this.saveToday(); } catch (e) { [this.spentToday, this.gasToday] = before; throw e; }
    return this.day;
  }

  /** After paying: swap the quote for what antd reports it actually paid (same day only). */
  private settle(day: string, dAtto: bigint, dGas: bigint) {
    if (!dAtto && !dGas) return;
    try {
      this.withLedgerLock(() => {
        this.loadToday();
        if (this.day !== day) return;
        this.spentToday = this.spentToday + dAtto < 0n ? 0n : this.spentToday + dAtto;
        this.gasToday = this.gasToday + dGas < 0n ? 0n : this.gasToday + dGas;
        this.saveToday();
      });
    } catch (e) { console.error(String(e)); } // the reservation stays counted: the safe side
  }

  /**
   * The free price of `data`, refused unless antd gave both amounts as whole numbers: a quote that leaves either out
   * can't be checked against a cap. Both are reserved with a margin over the quote (STORAGE_MARGIN, GAS_MARGIN).
   */
  private async priced(data: string): Promise<{ cost: bigint; gas: bigint }> {
    const q = await this.call<{ cost?: unknown; estimated_gas_cost_wei?: unknown }>('POST', '/v1/data/cost', { data, payment_mode: this.mode });
    if (typeof q.cost !== 'string' || !DIGITS.test(q.cost) || typeof q.estimated_gas_cost_wei !== 'string' || !DIGITS.test(q.estimated_gas_cost_wei)) {
      throw new BudgetRefused(`autonomi: antd's quote didn't give both the storage cost and the gas as whole numbers (cost ${JSON.stringify(q.cost)}, gas ${JSON.stringify(q.estimated_gas_cost_wei)}), so it can't be checked against the daily caps; nothing was paid`);
    }
    return { cost: withMargin(BigInt(q.cost), STORAGE_MARGIN), gas: withMargin(BigInt(q.estimated_gas_cost_wei), GAS_MARGIN) };
  }

  /**
   * Free: whether `bytes` would fit in what is left of today's caps (mainnet checked and priced; nothing reserved or
   * paid). For deciding before taking someone's money; `put` checks again for real.
   */
  async fits(bytes: Uint8Array): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
      await this.ensureNetwork();
      const { cost, gas } = await this.priced(Buffer.from(bytes).toString('base64'));
      this.withLedgerLock(() => this.loadToday());
      if (this.spentToday + cost > BigInt(this.o.dailyCapAtto)) return { ok: false, reason: 'today\'s storage budget would be exceeded' };
      if (this.gasToday + gas > BigInt(this.o.dailyGasCapWei)) return { ok: false, reason: 'today\'s gas budget would be exceeded' };
      return { ok: true };
    } catch (e) { return { ok: false, reason: (e as Error).message }; }
  }

  async put(bytes: Uint8Array): Promise<string> {
    await this.ensureNetwork();
    const data = Buffer.from(bytes).toString('base64');
    const { cost, gas: gasReserved } = await this.priced(data);
    // Counted before paying, and left counted if the upload fails: a failed upload can still have paid.
    const day = this.reserve(cost, gasReserved);
    const j = await this.call<{ address: string; payment_mode_used?: string; storage_cost_atto?: string; gas_cost_wei?: string }>('POST', '/v1/data/public', { data, payment_mode: this.mode }, UPLOAD_TIMEOUT_MS);
    // Paid: it counts against today's caps whatever the read-back finds. antd v0.11's /v1/data/public reports no
    // amounts, so the quote with its margins is what's counted; if a later antd reports what was actually paid, that is.
    const paid = paidAmount(j.storage_cost_atto, cost), gas = paidAmount(j.gas_cost_wei, gasReserved);
    this.settle(day, paid - cost, gas - gasReserved);
    this.attoPerByte = Number(paid) / Math.max(1, bytes.length);
    this.log.push({ at: new Date().toISOString(), what: `put ${bytes.length} B → ${j.address}${j.payment_mode_used ? ` (${j.payment_mode_used})` : ''}`, atto: paid.toString(), gas_wei: gas.toString() });
    if (typeof j.address !== 'string' || !ADDRESS.test(j.address)) throw new Error(`autonomi: antd returned an address that isn't 64 hex characters (${String(j.address)}); not recorded as stored`);
    const back = await this.get(j.address);
    if (!back || !Buffer.from(back).equals(Buffer.from(bytes))) throw new Error(`autonomi: reading ${j.address} back didn't return what was uploaded; not recorded as stored`);
    return j.address;
  }

  async get(address: string): Promise<Uint8Array | null> {
    try { return new Uint8Array(Buffer.from((await this.call<{ data: string }>('GET', `/v1/data/public/${address}`)).data, 'base64')); }
    catch (e) {
      // antd answers 404, or 400 "… not found", when nothing is stored at the address.
      const m = (e as Error).message;
      if (/ 404/.test(m) || (/ 400/.test(m) && /not found/i.test(m))) return null;
      throw e;
    }
  }

  private async loadIndex() {
    if (this.index) return this.index;
    if (!this.records) throw new Error('autonomi: the index record isn\'t wired to a hub yet');
    const st = this.indexState();
    const at = this.records.latest(st.signers);
    // Never start from an index older than one this computer has seen, or from nothing over archived history: the
    // next index would drop what the newer one points at, for good. Usually this start can't see the key that signed.
    if (st.last && (!at || at.created < st.last.created)) throw new Error(`autonomi: the newest index this computer has seen (${st.last.address}, ${st.last.created}) isn't among the records it trusts${at ? ` (the newest it trusts is from ${at.created})` : ''}; not reading or writing pointers until it is (start with the x0x identity that signed it)`);
    if (!at && this.records.hasHistory?.()) throw new Error('autonomi: this computer has archived before but sees no index record it trusts; not starting an empty index over that history (start with the x0x identity that signed it)');
    const raw = at ? await this.get(at.address) : null;
    if (at && !raw) throw new Error(`autonomi: the index at ${at.address} couldn't be read; not starting a new one over it`);
    this.index = raw ? (JSON.parse(Buffer.from(raw).toString('utf8')) as { pointers: Record<string, string> }).pointers : {};
    this.written = { ...this.index };
    this.noteIndex(at);
    return this.index;
  }

  async getPointer(name: string) { return (await this.loadIndex())[name] ?? null; }

  async setPointer(name: string, address: string) {
    const ix = await this.loadIndex();
    // Unchanged and already in a written index: nothing to do. Unchanged but not yet written (an index upload that
    // failed after paying): it still has to be written.
    if (ix[name] === address && this.written?.[name] === address) return;
    ix[name] = address;
    this.dirty = true;
    if (!this.timer) { this.timer = setTimeout(() => { this.timer = undefined; void this.flush().catch((e) => console.error(String(e))); }, this.o.flushEveryMs ?? 10 * 60_000); this.timer.unref?.(); }
  }

  /**
   * Upload the index (paid, in batches) and sign the record that points at it. On any failure, before or after paying,
   * the change stays pending: the next flush (the next library run, shutting down, or the next batch) writes it, and
   * nothing that depends on it counts as stored until then (`indexed`).
   */
  async flush() {
    if (!this.dirty || !this.index) return null;
    if (!this.records) throw new Error('autonomi: the index record isn\'t wired to a hub yet');
    this.checkClock();
    const pointers = { ...this.index };
    this.dirty = false;
    let addr: string;
    try {
      addr = await this.put(new TextEncoder().encode(JSON.stringify({ v: 1, app: 'constellate', pointers })));
      await this.records.publish(addr);
    } catch (e) { this.dirty = true; throw e; }
    const now = this.records.latest(this.indexSigners());
    // Paid and signed but not the index a fresh computer would find: still pending, like any failure after paying.
    if (now?.address !== addr) { this.dirty = true; throw new Error(`autonomi: the index ${addr} was written and signed, but it isn't the newest index this computer trusts (that is ${now?.address ?? 'none'}${now ? `, from ${now.created}` : ''}); check this computer's clock and identity`); }
    this.noteIndex(now);
    this.written = pointers;
    this.log.push({ at: new Date().toISOString(), what: `index → ${addr}`, atto: '0' });
    return addr;
  }

  /**
   * Refuse, before anything is paid, when this computer's clock isn't later than the newest index it trusts: a new
   * index would be signed as older, so a fresh computer would never find it, and every retry would pay for it again.
   */
  checkClock() {
    const newest = this.records?.latest(this.indexSigners());
    const at = new Date().toISOString();
    if (newest && at <= newest.created) throw new BudgetRefused(`autonomi: this computer's clock (${at}) isn't later than the newest index it trusts (from ${newest.created}), so a new index wouldn't be the one a fresh computer finds; nothing was paid; check this computer's clock`);
  }

  /** Whether the newest trusted index this process has read or written names `address` under `name`. */
  indexed(name: string, address: string) { return this.written?.[name] === address; }

  /** Write a pending index change now, not at the next batch (the library's daily upload, and shutting down). */
  async close() {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    return this.flush();
  }

  quote(bytes: number) { return Math.ceil(bytes * this.attoPerByte); }

  async status() {
    const [health, wallet, balance] = await Promise.all([
      this.call<Record<string, unknown>>('GET', '/health'),
      this.call<{ address: string }>('GET', '/v1/wallet/address').catch(() => null),
      this.call<{ balance: string; gas_balance: string }>('GET', '/v1/wallet/balance').catch(() => null),
    ]);
    const problem = networkProblem(health);
    try { this.loadToday(); } catch { /* shown as this process's totals */ }
    return { health, mainnet: !problem, network_problem: problem, wallet: wallet?.address ?? null, ant_atto: balance?.balance ?? null, eth_wei: balance?.gas_balance ?? null, index: this.records?.latest(this.indexSigners())?.address ?? null, spent_today_atto: this.spentToday.toString(), daily_cap_atto: this.o.dailyCapAtto, gas_spent_today_wei: this.gasToday.toString(), daily_gas_cap_wei: this.o.dailyGasCapWei, payment_mode: this.mode };
  }

  /** Let antd's wallet spend for storage (on-chain): only once antd is checked, now, to be on Autonomi mainnet. */
  async approve() {
    await this.checkNetwork();
    return this.call<{ approved: boolean }>('POST', '/v1/wallet/approve', {});
  }
}

/**
 * The newest `archive_index` record signed by one of `owners` (this computer's keys), checked again here: a valid
 * signature by that key and a 64-hex address. A record naming an index signed by anyone else is ignored.
 */
export function latestIndexAddress(records: Iterable<{ rec: SignedRecord<unknown> }>, owners: Set<string>, root?: (id: string) => SignedRecord<unknown> | undefined): string | null {
  return latestIndex(records, owners, root)?.address ?? null;
}

/** As latestIndexAddress, with when that record was signed. */
export function latestIndex(records: Iterable<{ rec: SignedRecord<unknown> }>, owners: Set<string>, root?: (id: string) => SignedRecord<unknown> | undefined): IndexPointer | null {
  let best: SignedRecord<unknown> | null = null;
  for (const { rec } of records) {
    const b = rec.body as { type?: string; address?: string } | undefined;
    if (rec.kind !== 'receipt' || b?.type !== 'archive_index' || !owners.has(rec.agent_id) || typeof b.address !== 'string' || !ADDRESS.test(b.address)) continue;
    if (!verifyRecord(rec, { root }).ok) continue;
    if (!best || rec.created > best.created || (rec.created === best.created && rec.id > best.id)) best = rec;
  }
  return best ? { address: (best.body as { address: string }).address, created: best.created } : null;
}

/** CONSTELLATE_ARCHIVE=autonomi turns it on; everything else must be set too, or it refuses to start. */
export function autonomiFromEnv(env: NodeJS.ProcessEnv): AutonomiArchive | null {
  if (env.CONSTELLATE_ARCHIVE !== 'autonomi') return null;
  if (env.CONSTELLATE_MAINNET_APPROVED !== 'yes') throw new Error('Autonomi mainnet storage costs real money: set CONSTELLATE_MAINNET_APPROVED=yes as well');
  if (!/^\d+$/.test(env.CONSTELLATE_AUTONOMI_DAILY_CAP_ATTO ?? '')) throw new Error('set CONSTELLATE_AUTONOMI_DAILY_CAP_ATTO: the most a day of storage may cost, in atto-ANT');
  if (!/^\d+$/.test(env.CONSTELLATE_AUTONOMI_DAILY_GAS_CAP_WEI ?? '')) throw new Error('set CONSTELLATE_AUTONOMI_DAILY_GAS_CAP_WEI: the most a day of storage may spend on Arbitrum gas, in wei (gas is most of the real cost)');
  const mode = env.CONSTELLATE_AUTONOMI_PAYMENT_MODE?.trim() || 'auto';
  if (!(PAYMENT_MODES as readonly string[]).includes(mode)) throw new Error(`CONSTELLATE_AUTONOMI_PAYMENT_MODE must be one of ${PAYMENT_MODES.join(', ')}`);
  const home = env.CONSTELLATE_HOME ?? join(homedir(), '.constellate');
  return new AutonomiArchive({ url: env.ANTD_URL, dailyCapAtto: env.CONSTELLATE_AUTONOMI_DAILY_CAP_ATTO!, dailyGasCapWei: env.CONSTELLATE_AUTONOMI_DAILY_GAS_CAP_WEI!, paymentMode: mode as PaymentMode, ledgerFile: join(home, 'autonomi-spend.json'), indexStateFile: join(home, 'autonomi-index.json') });
}
