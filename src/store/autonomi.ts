import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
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
 *   record, and only this computer's own signature is believed when reading it.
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
}

/** Where the newest index is: publish a new address, and read the newest one this computer signed. */
export interface IndexRecords {
  publish(address: string): Promise<void>;
  latest(): string | null;
}

export const MAINNET = { network: 'default', evm_network: 'arbitrum-one' } as const;
export const PAYMENT_MODES: readonly PaymentMode[] = ['auto', 'merkle', 'single'];

/** A daily cap said no before anything was paid. */
export class BudgetRefused extends Error {}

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

export class AutonomiArchive implements Archive {
  /** Paid: records go up in bundles (the library, self-store), never one upload per published record. */
  readonly eachRecord = false;
  private readonly url: string;
  private index: Record<string, string> | null = null;
  private dirty = false;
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

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await fetch(this.url + path, { method, headers: body === undefined ? undefined : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) throw new Error(`autonomi ${r.status}: ${String(j.error ?? r.statusText)}`);
    return j as T;
  }

  /** The signed record that says where the newest index is (wired by the hub). */
  attachIndexRecords(r: IndexRecords) { this.records = r; }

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
   * Both of today's caps, checked and then counted before anything is paid (synchronously, so uploads running at
   * once can't both pass). A refusal changes neither total. Returns the day it was counted against.
   */
  private reserve(cost: bigint, gas: bigint): string {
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
      this.loadToday();
      if (this.day !== day) return;
      this.spentToday = this.spentToday + dAtto < 0n ? 0n : this.spentToday + dAtto;
      this.gasToday = this.gasToday + dGas < 0n ? 0n : this.gasToday + dGas;
      this.saveToday();
    } catch (e) { console.error(String(e)); } // the quote stays counted: the safe side
  }

  async put(bytes: Uint8Array): Promise<string> {
    await this.ensureNetwork();
    const data = Buffer.from(bytes).toString('base64');
    const quote = await this.call<{ cost: string; estimated_gas_cost_wei?: string }>('POST', '/v1/data/cost', { data, payment_mode: this.mode });
    const cost = BigInt(quote.cost || '0');
    const gasQuoted = BigInt(quote.estimated_gas_cost_wei || '0');
    // Counted before paying, and left counted if the upload fails: a failed upload can still have paid.
    const day = this.reserve(cost, gasQuoted);
    const j = await this.call<{ address: string; payment_mode_used?: string; storage_cost_atto?: string; gas_cost_wei?: string }>('POST', '/v1/data/public', { data, payment_mode: this.mode });
    // Paid: it counts against today's caps whatever the read-back finds. antd v0.11's /v1/data/public reports no
    // amounts, so the quote is what's counted; if a later antd reports what was actually paid, that is.
    const paid = paidAmount(j.storage_cost_atto, cost), gas = paidAmount(j.gas_cost_wei, gasQuoted);
    this.settle(day, paid - cost, gas - gasQuoted);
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
    const at = this.records.latest();
    const raw = at ? await this.get(at) : null;
    if (at && !raw) throw new Error(`autonomi: the index at ${at} couldn't be read; not starting a new one over it`);
    this.index = raw ? (JSON.parse(Buffer.from(raw).toString('utf8')) as { pointers: Record<string, string> }).pointers : {};
    return this.index;
  }

  async getPointer(name: string) { return (await this.loadIndex())[name] ?? null; }

  async setPointer(name: string, address: string) {
    const ix = await this.loadIndex();
    if (ix[name] === address) return;
    ix[name] = address;
    this.dirty = true;
    if (!this.timer) { this.timer = setTimeout(() => { this.timer = undefined; void this.flush().catch((e) => console.error(String(e))); }, this.o.flushEveryMs ?? 10 * 60_000); this.timer.unref?.(); }
  }

  /** Upload the index (paid, in batches, never retried automatically) and sign the record that points at it. */
  async flush() {
    if (!this.dirty || !this.index) return null;
    if (!this.records) throw new Error('autonomi: the index record isn\'t wired to a hub yet');
    this.dirty = false;
    let addr: string;
    try { addr = await this.put(new TextEncoder().encode(JSON.stringify({ v: 1, app: 'constellate', pointers: this.index }))); }
    catch (e) {
      // Refused before paying (a cap, or not mainnet): keep the change for the next flush. A failure after paying is
      // not retried automatically.
      if (e instanceof BudgetRefused || /nothing was paid/.test((e as Error).message)) this.dirty = true;
      throw e;
    }
    await this.records.publish(addr);
    this.log.push({ at: new Date().toISOString(), what: `index → ${addr}`, atto: '0' });
    return addr;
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
    return { health, mainnet: !problem, network_problem: problem, wallet: wallet?.address ?? null, ant_atto: balance?.balance ?? null, eth_wei: balance?.gas_balance ?? null, index: this.records?.latest() ?? null, spent_today_atto: this.spentToday.toString(), daily_cap_atto: this.o.dailyCapAtto, gas_spent_today_wei: this.gasToday.toString(), daily_gas_cap_wei: this.o.dailyGasCapWei, payment_mode: this.mode };
  }

  approve() { return this.call<{ approved: boolean }>('POST', '/v1/wallet/approve', {}); }
}

/**
 * The newest `archive_index` record signed by one of `owners` (this computer's keys), checked again here: a valid
 * signature by that key and a 64-hex address. A record naming an index signed by anyone else is ignored.
 */
export function latestIndexAddress(records: Iterable<{ rec: SignedRecord<unknown> }>, owners: Set<string>, root?: (id: string) => SignedRecord<unknown> | undefined): string | null {
  let best: SignedRecord<unknown> | null = null;
  for (const { rec } of records) {
    const b = rec.body as { type?: string; address?: string } | undefined;
    if (rec.kind !== 'receipt' || b?.type !== 'archive_index' || !owners.has(rec.agent_id) || typeof b.address !== 'string' || !ADDRESS.test(b.address)) continue;
    if (!verifyRecord(rec, { root }).ok) continue;
    if (!best || rec.created > best.created || (rec.created === best.created && rec.id > best.id)) best = rec;
  }
  return best ? (best.body as { address: string }).address : null;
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
  return new AutonomiArchive({ url: env.ANTD_URL, dailyCapAtto: env.CONSTELLATE_AUTONOMI_DAILY_CAP_ATTO!, dailyGasCapWei: env.CONSTELLATE_AUTONOMI_DAILY_GAS_CAP_WEI!, paymentMode: mode as PaymentMode, ledgerFile: join(home, 'autonomi-spend.json') });
}
