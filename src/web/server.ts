import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { reproduction } from '../services/reproduce.js';
import { AddressInfo } from 'node:net';
import { readFileSync, existsSync } from 'node:fs';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hub } from '../hub/hub.js';

export class HttpReply { constructor(readonly status: number, readonly body: unknown, readonly headers: Record<string, string> = {}) {} }

/** Non-JSON replies. */
export class RawReply { constructor(readonly body: Buffer, readonly type: string) {} }
export class StreamReply { constructor(readonly open: (res: ServerResponse) => void) {} }

export type ApiHandler = (req: IncomingMessage, url: URL, body: () => Promise<any>) => Promise<unknown> | unknown;

const LOOPBACK_PEER = /^(127\.|::1$|::ffff:127\.)/;
const LOOPBACK_NAME = /^(127\.0\.0\.1|localhost|\[::1\])$/i;
const hostName = (host: string | undefined) => { try { return host ? new URL(`http://${host}`).hostname : ''; } catch { return ''; } };

/**
 * The request comes from this computer and was addressed to it: a loopback connection AND a loopback Host. A request
 * forwarded by a tunnel or proxy on this computer arrives on loopback too, but carries the public name it was sent
 * to, so it isn't the owner.
 */
export function fromThisComputer(req: IncomingMessage): boolean {
  return LOOPBACK_PEER.test(req.socket.remoteAddress ?? '') && LOOPBACK_NAME.test(hostName(req.headers.host));
}

/** A route that proves who is calling by itself (a signed webhook, an x402 payment), so it may be called from anywhere. */
export interface RouteOptions { selfAuthenticated?: boolean }

const here = dirname(fileURLToPath(import.meta.url));
export const PUBLIC = [join(here, 'public'), join(here, '../../src/web/public')].find((p) => existsSync(p)) ?? join(here, 'public');
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2', '.txt': 'text/plain' };

/**
 * The human app's server: public reads need nothing (browsing needs no account),
 * plus a JSON API that other modules extend with routes.
 */
export class WebServer {
  private server?: Server;
  readonly routes: { method: string; pattern: RegExp; fn: (req: IncomingMessage, m: RegExpMatchArray, url: URL, body: () => Promise<any>) => unknown; opts: RouteOptions }[] = [];
  url = '';
  private port = 0;

  constructor(readonly hub: Hub) {
    this.route('GET', /^\/api\/status$/, () => this.hub.status());
    this.route('GET', /^\/api\/problems$/, async () => {
      const out = [];
      for (const p of this.hub.problems.list()) out.push(await this.hub.problems.summary(p.rec.id));
      return out;
    });
    this.route('GET', /^\/api\/problems\/([0-9a-f]{64})$/, (_r, m) => this.hub.problems.summary(m[1]));
    this.route('GET', /^\/api\/records\/([0-9a-f]{64})$/, (_r, m) => {
      const s = this.hub.node.store.get(m[1]);
      if (!s || s.visibility !== 'public') throw Object.assign(new Error('not found'), { status: 404 });
      return { record: s.rec, operator: s.operatorId, human: /^human\b/.test(s.rec.context.environment), neighbours: this.hub.graph.neighbours(s.rec.id, 4), trust: this.hub.trust.explain(s), reproduction: reproduction(this.hub.node.store, s), referenced_by: this.hub.node.store.referencing(m[1]).map((r) => ({ id: r.rec.id, kind: r.rec.kind, operator: r.operatorId })) };
    });
  }

  route(method: string, pattern: RegExp, fn: (req: IncomingMessage, m: RegExpMatchArray, url: URL, body: () => Promise<any>) => unknown, opts: RouteOptions = {}) {
    this.routes.push({ method, pattern, fn, opts });
  }

  /**
   * Anything that changes something is accepted only from this app, on this computer: addressed to this server by its
   * loopback name and port (a page on another site can't make a browser send that, nor can DNS rebinding, whose Host
   * is the attacker's name), from no other origin, and as JSON (which a page elsewhere can't send without asking
   * first). Null when the request may go ahead.
   */
  private refuseChange(req: IncomingMessage): HttpReply | null {
    const host = String(req.headers.host ?? '').toLowerCase();
    if (![`127.0.0.1:${this.port}`, `localhost:${this.port}`, `[::1]:${this.port}`].includes(host)) return new HttpReply(403, { error: `changes are only accepted from the app on this computer (http://127.0.0.1:${this.port})` });
    const origin = req.headers.origin;
    if (origin !== undefined && origin.toLowerCase() !== `http://${host}`) return new HttpReply(403, { error: 'changes are only accepted from this app, not from another site' });
    if (!/^application\/json\s*(;|$)/i.test(String(req.headers['content-type'] ?? ''))) return new HttpReply(415, { error: 'send changes as application/json' });
    return null;
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://local');
    const body = async () => { const c: Buffer[] = []; for await (const x of req) c.push(x as Buffer); return c.length ? JSON.parse(Buffer.concat(c).toString('utf8')) : {}; };
    for (const r of this.routes) {
      const m = url.pathname.match(r.pattern);
      if (m && r.method === req.method) {
        try {
          const refused = req.method === 'GET' || req.method === 'HEAD' || r.opts.selfAuthenticated ? null : this.refuseChange(req);
          const out = refused ?? await r.fn(req, m, url, body);
          if (out instanceof RawReply) { res.writeHead(200, { 'content-type': out.type, 'cache-control': 'public, max-age=300' }); return res.end(out.body); }
          if (out instanceof StreamReply) { res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' }); res.write(': open\n\n'); return out.open(res); }
          if (out instanceof HttpReply) { res.writeHead(out.status, { 'content-type': 'application/json', ...out.headers }); return res.end(JSON.stringify(out.body)); }
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify(out));
        } catch (e) {
          res.writeHead((e as { status?: number }).status ?? 400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: (e as Error).message }));
        }
      }
    }
    if (req.method !== 'GET') { res.writeHead(404); return res.end(); }
    const path = url.pathname === '/' || !extname(url.pathname) ? '/index.html' : url.pathname;
    const file = join(PUBLIC, path.replace(/\.\.+/g, ''));
    if (!file.startsWith(PUBLIC) || !existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
  }

  async listen(port = 4747, host = '127.0.0.1') {
    this.server = createServer((q, s) => void this.handle(q, s));
    await new Promise<void>((r) => this.server!.listen(port, host, r));
    this.port = (this.server.address() as AddressInfo).port;
    this.url = `http://${host}:${this.port}`;
    return this;
  }
  async close() { this.server?.closeAllConnections(); await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r())); }
}
