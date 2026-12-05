import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * `<CONSTELLATE_HOME>/serve.env`: the switches `constellate serve` (and the desktop app, which runs it) should start
 * with, one KEY=VALUE per line, so turning real money or paid storage on doesn't depend on how the app was launched
 * (docs/MAINNET.md). Only the non-secret switches below are read. Secrets never go in this file: keys live in the
 * encrypted vault (`constellate keys set ...`), and antd's wallet key belongs to antd's own environment. A line
 * that names anything else, or whose value looks like a key, is refused and reported by name only. A value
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
// Stripe secret/restricted keys and webhook secrets, and a bare 32-byte hex value (an EVM private key).
const SECRET_VALUE = /^(sk_|rk_|whsec_)|^(0x)?[0-9a-fA-F]{64}$/;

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
    if (!SERVE_ENV_KEYS.includes(key)) { res.refused.push({ key, why: SECRET_NAME.test(key) ? 'secrets never go in serve.env: use `constellate keys set` (or antd\'s own environment)' : 'not a serve.env switch' }); continue; }
    if (SECRET_VALUE.test(value)) { res.refused.push({ key, why: 'the value looks like a secret key' }); continue; }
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
