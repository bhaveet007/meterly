import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { createToken, demoSession, readToken, toJson } from '../core/api.ts';
import type { Session } from '../core/api.ts';
import { BillingError } from '../core/engine.ts';
import { TENANTS } from '../core/seed.ts';
import type { Secrets, TenantId } from '../core/seed.ts';
import type { Database } from './db.ts';
import { ServerHost } from './host.ts';

const MAX_BODY = 1_000_000;
const SESSION_MS = 12 * 3_600_000;
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.json': 'application/json',
};
const CSP =
  "default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
export interface Options {
  db: Database;
  sessionSecret: string;
  secrets: Secrets;
  webhookUrl?: string;
  staticDir?: string;
}

const readBody = async (req: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > MAX_BODY) throw new BillingError(413, 'too_large', 'The request is too large.');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
};
const parse = (text: string): unknown => {
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new BillingError(400, 'bad_json', 'The request body is not valid JSON.');
  }
};

export function createApp(o: Options): { server: Server; hosts: Map<TenantId, ServerHost>; stop(): Promise<void> } {
  const hosts = new Map<TenantId, ServerHost>(TENANTS.map((t) => [t.id, new ServerHost(o.db, t.id, o.secrets)]));
  const listeners = new Map<TenantId, Set<ServerResponse>>(TENANTS.map((t) => [t.id, new Set()]));
  for (const [id, host] of hosts) host.onChange = () => listeners.get(id)!.forEach((res) => res.write('event: change\ndata: {}\n\n'));

  const send = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(toJson(body));
  };

  const api = async (req: IncomingMessage, res: ServerResponse, path: string): Promise<void> => {
    if (path === 'session' && req.method === 'POST') {
      const s = demoSession(parse(await readBody(req)));
      return send(res, 200, { token: createToken(o.sessionSecret, s, Date.now() + SESSION_MS) });
    }
    // Payment processors call this one; the signature is the credential.
    const hook = /^webhooks\/processor\/(\w+)$/.exec(path);
    if (hook && req.method === 'POST') {
      const host = hosts.get(hook[1] as TenantId);
      if (!host) throw new BillingError(404, 'not_found', 'Not found.');
      const body = await readBody(req);
      const result = await host.command((e) => e.receiveProcessorEvent(body, String(req.headers['meterly-signature'] ?? '')));
      return send(res, result === 'bad_signature' || result === 'stale' ? 400 : 200, { result });
    }
    const session: Session | null = readToken(o.sessionSecret, (req.headers.authorization ?? '').replace(/^Bearer /, ''), Date.now());
    if (!session) throw new BillingError(401, 'signed_out', 'Sign in again.');
    if (path === 'stream' && req.method === 'GET') {
      const set = listeners.get(session.tenantId)!;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write('event: ready\ndata: {}\n\n');
      set.add(res);
      res.on('close', () => set.delete(res));
      return;
    }
    if (req.method !== 'GET' && req.method !== 'POST') throw new BillingError(405, 'method', 'Use GET or POST.');
    const body = req.method === 'POST' ? parse(await readBody(req)) : undefined;
    const r = await hosts.get(session.tenantId)!.request(session, { method: req.method, path, body });
    send(res, r.status, r.body);
  };

  const file = async (res: ServerResponse, path: string): Promise<void> => {
    const root = o.staticDir;
    if (!root) return send(res, 404, { error: { code: 'not_found', message: 'Not found.' } });
    const wanted = normalize(join(root, path));
    const inside = wanted.startsWith(normalize(root) + sep);
    const found = inside && extname(wanted) ? await readFile(wanted).catch(() => null) : null;
    const data = found ?? (extname(path) ? null : await readFile(join(root, 'index.html')).catch(() => null));
    if (!data) return send(res, 404, { error: { code: 'not_found', message: 'Not found.' } });
    res.writeHead(200, {
      'content-type': found ? (TYPES[extname(wanted)] ?? 'application/octet-stream') : 'text/html; charset=utf-8',
      'cache-control': found && path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'content-security-policy': CSP,
    });
    res.end(data);
  };

  const server = createServer((req, res) => {
    const url = req.url ?? '/';
    const work = url.startsWith('/api/') ? api(req, res, url.slice(5)) : file(res, decodeSafe(url.split('?')[0]!));
    work.catch((err: unknown) => {
      if (res.headersSent) return void res.end();
      if (err instanceof BillingError) return send(res, err.status, { error: { code: err.code, message: err.message } });
      console.error(err);
      send(res, 500, { error: { code: 'internal', message: 'Something went wrong. Nothing was changed.' } });
    });
  });

  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  if (o.webhookUrl) {
    const url = o.webhookUrl;
    const loop = async (): Promise<void> => {
      for (const h of hosts.values()) await h.deliverDue().catch(console.error);
      if (!stopped) timer = setTimeout(() => void loop(), 500);
    };
    void Promise.all([...hosts.values()].map((h) => h.command((e) => e.setWebhookMode('http', url)))).then(loop, console.error);
  }
  return {
    server,
    hosts,
    stop: async () => {
      stopped = true;
      clearTimeout(timer);
      listeners.forEach((set) => set.forEach((r) => r.end()));
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}
const decodeSafe = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return '/';
  }
};
