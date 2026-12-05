import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadServeEnv, describeServeEnv, parseServeEnv, SERVE_ENV_KEYS } from '../../src/util/serve-env.js';

/**
 * `<CONSTELLATE_HOME>/serve.env` (docs/MAINNET.md): the non-secret switches `constellate serve` starts with. Only
 * an allowlist is read, secrets are refused (and only their names are ever printed), and the real environment wins.
 */
const home = (text?: string) => { const d = mkdtempSync(join(tmpdir(), 'serve-env-')); if (text !== undefined) writeFileSync(join(d, 'serve.env'), text); return d; };

describe('serve.env', () => {
  it('no file: nothing changes', () => {
    const env: NodeJS.ProcessEnv = {};
    expect(loadServeEnv(home(), env)).toMatchObject({ applied: [], kept: [], refused: [] });
    expect(env).toEqual({});
  });

  it('sets the allowlisted switches, skipping comments, quotes and `export`', () => {
    const env: NodeJS.ProcessEnv = {};
    const r = loadServeEnv(home([
      '# real money and paid storage',
      'CONSTELLATE_PAYMENTS=live',
      'export CONSTELLATE_MAINNET_APPROVED="yes"',
      "CONSTELLATE_ARCHIVE='autonomi'",
      'CONSTELLATE_AUTONOMI_DAILY_CAP_ATTO=200000000000000000000  # 200 ANT a day',
      'CONSTELLATE_AUTONOMI_DAILY_GAS_CAP_WEI=2000000000000000  # 0.002 ETH of gas a day',
      'ANTD_URL=http://127.0.0.1:8084',
      'CONSTELLATE_X402_FACILITATOR=cdp',
      'CONSTELLATE_USDC_DEPOSIT_ADDRESS=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      '',
    ].join('\n')), env);
    expect(env).toEqual({
      CONSTELLATE_PAYMENTS: 'live', CONSTELLATE_MAINNET_APPROVED: 'yes', CONSTELLATE_ARCHIVE: 'autonomi',
      CONSTELLATE_AUTONOMI_DAILY_CAP_ATTO: '200000000000000000000', CONSTELLATE_AUTONOMI_DAILY_GAS_CAP_WEI: '2000000000000000', ANTD_URL: 'http://127.0.0.1:8084', CONSTELLATE_X402_FACILITATOR: 'cdp',
      CONSTELLATE_USDC_DEPOSIT_ADDRESS: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    });
    expect(r.refused).toEqual([]);
    expect(r.applied).toHaveLength(8);
  });

  it('a value already in the real environment wins', () => {
    const env: NodeJS.ProcessEnv = { CONSTELLATE_PAYMENTS: 'test', ANTD_URL: 'http://127.0.0.1:9999' };
    const r = loadServeEnv(home('CONSTELLATE_PAYMENTS=live\nANTD_URL=http://127.0.0.1:8084\nCONSTELLATE_ARCHIVE=autonomi\n'), env);
    expect(env).toEqual({ CONSTELLATE_PAYMENTS: 'test', ANTD_URL: 'http://127.0.0.1:9999', CONSTELLATE_ARCHIVE: 'autonomi' });
    expect(r.kept).toEqual(['CONSTELLATE_PAYMENTS', 'ANTD_URL']);
  });

  it('refuses secrets and anything off the list, and never prints a value', () => {
    const wallet = `0x${'ab'.repeat(32)}`;
    const stripe = `sk_live_${'x'.repeat(24)}`;
    const env: NodeJS.ProcessEnv = {};
    const r = loadServeEnv(home([
      `AUTONOMI_WALLET_KEY=${wallet}`,
      'EVM_RPC_URL=https://arb1.arbitrum.io/rpc',
      `STRIPE_SECRET_KEY=${stripe}`,
      'CONSTELLATE_HOME=/elsewhere',
      `CONSTELLATE_USDC_DEPOSIT_ADDRESS=${wallet}`,
      `CONSTELLATE_PUBLIC_URL=whsec_${'y'.repeat(20)}`,
      'CONSTELLATE_PAYMENTS=live',
    ].join('\n')), env);
    expect(env).toEqual({ CONSTELLATE_PAYMENTS: 'live' });
    expect(r.refused.map((x) => x.key)).toEqual(['AUTONOMI_WALLET_KEY', 'EVM_RPC_URL', 'STRIPE_SECRET_KEY', 'CONSTELLATE_HOME', 'CONSTELLATE_USDC_DEPOSIT_ADDRESS', 'CONSTELLATE_PUBLIC_URL']);
    expect(r.refused[0].why).toMatch(/constellate keys set/);
    const log = describeServeEnv(r).join('\n');
    expect(log).toContain('refused AUTONOMI_WALLET_KEY');
    for (const secret of [wallet, stripe, 'whsec_', 'arb1']) expect(log).not.toContain(secret);
  });

  it('the list holds no secret names, and `serve` reads the file before the hub starts', () => {
    for (const k of SERVE_ENV_KEYS) expect(k).not.toMatch(/KEY$|SECRET|TOKEN|PRIVATE|WALLET_KEY/);
    expect(SERVE_ENV_KEYS).not.toContain('CONSTELLATE_HOME');
    expect(parseServeEnv('A=1\n#B=2\nnot a line\nC = "3"')).toEqual([{ key: 'A', value: '1' }, { key: 'C', value: '3' }]);
    const cli = readFileSync(join(__dirname, '../../src/cli.ts'), 'utf8');
    const serve = cli.slice(cli.indexOf("if (cmd === 'serve')"));
    expect(serve.indexOf('loadServeEnv(')).toBeGreaterThan(0);
    expect(serve.indexOf('loadServeEnv(')).toBeLessThan(serve.indexOf('Hub.fromEnv('));
  });
});
