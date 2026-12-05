import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * `<CONSTELLATE_HOME>/serve.env`: the switches `constellate serve` (and the desktop app, which runs it) should start
 * with, one KEY=VALUE per line, so turning real money or paid storage on doesn't depend on how the app was launched
 * (docs/MAINNET.md). Only the non-secret switches below are read. Secrets never go in this file: keys live in the
 * encrypted vault (`constellate keys set ...`), and antd's wallet key belongs to antd's own environment. A line
 * that names anything else, or whose value looks like a key (or a URL carrying credentials), is refused and reported
 * by name only, and only when that name is shaped like a switch. A value
 * already set in the real environment always wins over the file.
 */
export const SERVE_ENV_KEYS: readonly string[] = [
  'CONSTELLATE_PAYMENTS',
  'CONSTELLATE_MAINNET_APPROVED',
  'CONSTELLATE_ARCHIVE',
  'CONSTELLATE_AUTONOMI_DAILY_CAP_ATTO',
  'CONSTELLATE_AUTONOMI_DAILY_GAS_CAP_WEI',
  'CONSTELLATE_AUTONOMI_PAYMENT_MODE',
  'ANTD_URL',
  'CONSTELLATE_X402_FACILITATOR',
  'CONSTELLATE_USDC_DEPOSIT_ADDRESS',
  'CONSTELLATE_PUBLIC_URL',
  'CONSTELLATE_BASE_RPC',
  'CONSTELLATE_MIN_CONFIRMATIONS',
  'CONSTELLATE_MIN_PAYOUT_MICRO',
  'CONSTELLATE_TOPUP_MAX_USD',
  'CONSTELLATE_LIBRARY',
];

const SECRET_NAME = /key|secret|token|private|password|mnemonic|seed/i;
// Stripe secret/restricted keys and webhook secrets, and a bare 32-byte hex value (an EVM private key), in any case.
const SECRET_VALUE = /^(sk_|rk_|whsec_)|^(0x)?[0-9a-f]{64}$/i;
// What a switch's name looks like. Any other name is never printed: a pasted key can land where a name goes.
const SHOWABLE_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
/** Switches that hold a URL: never with credentials, a query, or an opaque path segment that could be an API key. */
const URL_KEYS: Record<string, { also?: string[] }> = {
  ANTD_URL: {},
  CONSTELLATE_X402_FACILITATOR: { also: ['cdp'] },
  CONSTELLATE_PUBLIC_URL: {},
  CONSTELLATE_BASE_RPC: {},
};
const OPAQUE_SEGMENT = /^[A-Za-z0-9_-]{20,}$/;

/** Why a URL switch's value is refused, or null. Never quotes the value. */
export function urlProblem(key: string, value: string): string | null {
  const spec = URL_KEYS[key];
  if (!spec || spec.also?.includes(value)) return null;
  let u: URL;
  try { u = new URL(value); } catch { return 'not a URL'; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'only http or https URLs';
  if (u.username || u.password) return 'the URL carries a username or password: secrets never go in serve.env';
  if (u.search || u.hash) return 'the URL carries a query or fragment, which can hold a key: secrets never go in serve.env';
  if (u.pathname.split('/').some((s) => OPAQUE_SEGMENT.test(s))) return 'the URL path has a long opaque segment that looks like an API key: secrets never go in serve.env';
  return null;
}

/** A refused line's name as it may be printed: only a name shaped like a switch, never anything that looks like a key. */
function shownName(key: string): string {
  return SHOWABLE_NAME.test(key) && !SECRET_VALUE.test(key) ? key : '(a line that isn’t a serve.env switch; name not shown)';
}

export interface ServeEnvResult { file: string; applied: string[]; kept: string[]; refused: { key: string; why: string }[] }

export function parseServeEnv(text: string): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.replace(/^export\s+/, '').match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let value = m[2].trim();
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '');
    out.push({ key: m[1], value });
  }
  return out;
}

/** Read serve.env from `home` into `env` (allowlisted, non-secret, never over a value already set). */
export function loadServeEnv(home: string, env: NodeJS.ProcessEnv = process.env): ServeEnvResult {
  const file = join(home, 'serve.env');
  const res: ServeEnvResult = { file, applied: [], kept: [], refused: [] };
  if (!existsSync(file)) return res;
  for (const { key, value } of parseServeEnv(readFileSync(file, 'utf8'))) {
    if (!SERVE_ENV_KEYS.includes(key)) { res.refused.push({ key: shownName(key), why: SECRET_NAME.test(key) ? 'secrets never go in serve.env: use `constellate keys set` (or antd\'s own environment)' : 'not a serve.env switch' }); continue; }
    if (SECRET_VALUE.test(value)) { res.refused.push({ key, why: 'the value looks like a secret key' }); continue; }
    const bad = urlProblem(key, value);
    if (bad) { res.refused.push({ key, why: bad }); continue; }
    if (env[key] !== undefined && env[key] !== '') { res.kept.push(key); continue; }
    env[key] = value;
    res.applied.push(key);
  }
  return res;
}

/** One line for the serve log: names only, never values. */
export function describeServeEnv(r: ServeEnvResult): string[] {
  const lines: string[] = [];
  if (r.applied.length) lines.push(`serve.env: set ${r.applied.join(', ')}`);
  if (r.kept.length) lines.push(`serve.env: ${r.kept.join(', ')} already set in the environment, which wins`);
  for (const x of r.refused) lines.push(`serve.env: refused ${x.key} (${x.why})`);
  return lines;
}
