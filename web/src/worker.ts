/** The hosted demo's backend: the same core and the same request contract as the Node server. */
import { createToken, demoSession, readToken, toJson } from '../../core/api.ts';
import { BillingError } from '../../core/engine.ts';
import { TenantHost } from '../../core/host.ts';
import { nameFor } from '../../core/region.ts';
import { TENANTS } from '../../core/seed.ts';
import type { TenantId } from '../../core/seed.ts';
import { BrowserStorage, MemoryStorage } from './idb.ts';

export type ToWorker = { id: number; method: 'GET' | 'POST'; path: string; body: unknown; token: string };
export type FromWorker =
  | { type: 'reply'; id: number; status: number; body: string }
  | { type: 'change' }
  | { type: 'progress'; share: number }
  | { type: 'memory-only' };

const scope = self as unknown as DedicatedWorkerGlobalScope;
const tell = (m: FromWorker): void => scope.postMessage(m);
// Everything lives in this browser, so these only need to be stable, not secret.
const SECRET = 'demo-session';
const secrets = { processor: 'demo-processor', webhook: 'demo-webhook' };
const channel = new BroadcastChannel(nameFor('meterly'));
channel.onmessage = () => tell({ type: 'change' });

const ready = (async () => {
  let storage: BrowserStorage | MemoryStorage;
  try {
    storage = await BrowserStorage.open();
  } catch {
    storage = new MemoryStorage();
    tell({ type: 'memory-only' });
  }
  const hosts = new Map(
    TENANTS.map((t) => {
      const h = new TenantHost(storage, t.id, secrets);
      h.onProgress = (share) => tell({ type: 'progress', share });
      h.onChange = () => {
        tell({ type: 'change' });
        channel.postMessage(null);
      };
      return [t.id as TenantId, h] as const;
    }),
  );
  return { storage, hosts };
})();

async function answer(m: ToWorker): Promise<{ status: number; body: unknown }> {
  const { storage, hosts } = await ready;
  if (m.path === 'session') return { status: 200, body: { token: createToken(SECRET, demoSession(m.body), Date.now() + 30 * 86_400_000) } };
  if (m.path === 'reset') {
    await storage.clear();
    channel.postMessage(null);
    return { status: 200, body: { ok: true } };
  }
  const session = readToken(SECRET, m.token, Date.now());
  if (!session) throw new BillingError(401, 'signed_out', 'Sign in again.');
  return hosts.get(session.tenantId)!.request(session, m);
}

scope.onmessage = (ev: MessageEvent<ToWorker>) => {
  const { id } = ev.data;
  const reply = (status: number, body: unknown): void => tell({ type: 'reply', id, status, body: toJson(body) });
  answer(ev.data).then(
    (r) => reply(r.status, r.body),
    (err: unknown) => {
      if (err instanceof BillingError) reply(err.status, { error: { code: err.code, message: err.message } });
      else reply(500, { error: { code: 'internal', message: err instanceof Error ? err.message : 'Something went wrong.' } });
    },
  );
};
