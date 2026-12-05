import { describe, it, expect, afterEach, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import { facilitatorFromEnv, CDP_X402_URL } from '../../src/economy/x402-base.js';

/**
 * The x402 facilitator (CONSTELLATE_X402_FACILITATOR): a plain URL is called with no credentials, as before;
 * "cdp" is Coinbase's hosted facilitator, called with a fresh Bearer JWT signed by the vault key `cdp`, exactly
 * the way Onramp signs (docs.cdp.coinbase.com/api-reference/v2/authentication).
 */
afterEach(() => vi.unstubAllGlobals());
const live = (facilitator: string) => ({ CONSTELLATE_PAYMENTS: 'live', CONSTELLATE_X402_FACILITATOR: facilitator });
const capture = () => {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string> });
    return new Response(JSON.stringify({ isValid: true, success: true, transaction: '0xabc' }), { status: 200 });
  });
  return calls;
};
const b64url = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString());
const p = {} as never, r = {} as never;

describe('x402 facilitator: plain URL or Coinbase (cdp) with a signed token', () => {
  it('is off unless real payments are on and a facilitator is named', () => {
    expect(facilitatorFromEnv({})).toBeNull();
    expect(facilitatorFromEnv({ CONSTELLATE_X402_FACILITATOR: 'cdp' })).toBeNull();
    expect(facilitatorFromEnv({ CONSTELLATE_PAYMENTS: 'live' })).toBeNull();
  });

  it('a plain URL keeps working, with no credentials sent', async () => {
    const calls = capture();
    const f = facilitatorFromEnv(live('https://facilitator.example/x402/'))!;
    expect(f.url).toBe('https://facilitator.example/x402/');
    await f.verify(p, r);
    expect(calls[0].url).toBe('https://facilitator.example/x402/verify');
    expect(Object.keys(calls[0].headers).map((h) => h.toLowerCase())).toEqual(['content-type']);
  });

  it('"cdp" calls Coinbase\'s facilitator with a fresh EdDSA Bearer JWT per request, uri bound to the path', async () => {
    const seed = new Uint8Array(randomBytes(32));
    const id = 'test-key-id';
    const secret = (name: string) => (name === 'cdp' ? JSON.stringify({ id, privateKey: Buffer.from(seed).toString('base64') }) : undefined);
    const calls = capture();
    const f = facilitatorFromEnv(live('cdp'), secret)!;
    expect(f.url).toBe(CDP_X402_URL);
    expect(CDP_X402_URL).toBe('https://api.cdp.coinbase.com/platform/v2/x402');
    await f.verify(p, r);
    await f.settle(p, r);
    expect(calls.map((c) => c.url)).toEqual([`${CDP_X402_URL}/verify`, `${CDP_X402_URL}/settle`]);
    const tokens = calls.map((c) => c.headers.authorization.replace(/^Bearer /, ''));
    expect(tokens[0]).not.toBe(tokens[1]);
    for (const [i, path] of ['verify', 'settle'].entries()) {
      const [h, c, sig] = tokens[i].split('.');
      expect(b64url(h)).toMatchObject({ alg: 'EdDSA', typ: 'JWT', kid: id });
      expect(b64url(h).nonce).toMatch(/^[0-9a-f]{32}$/);
      const claims = b64url(c);
      expect(claims).toMatchObject({ iss: 'cdp', sub: id, aud: ['cdp_service'], uri: `POST api.cdp.coinbase.com/platform/v2/x402/${path}` });
      expect(claims.exp - claims.nbf).toBe(120);
      expect(ed25519.verify(Buffer.from(sig, 'base64url'), new TextEncoder().encode(`${h}.${c}`), ed25519.getPublicKey(seed))).toBe(true);
    }
  });

  it('"cdp" without a key on this computer says how to add one, and sends nothing', async () => {
    const calls = capture();
    const f = facilitatorFromEnv(live('CDP'), () => undefined)!;
    await expect(f.verify(p, r)).rejects.toThrow(/constellate keys set cdp/);
    expect(calls).toEqual([]);
  });
});
