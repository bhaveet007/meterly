import { workerName } from '../../core/region.ts';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { FromWorker, ToWorker } from './worker.ts';

/** `--mode server` makes the UI call the Node server; otherwise the backend runs in a worker. */
export const SERVER = import.meta.env.MODE === 'server';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly field: string;
  constructor(status: number, code: string, message: string, field = '') {
    super(message);
    this.status = status;
    this.code = code;
    this.field = field;
  }
}

const TOKEN = 'meterly-token';
const readStore = (k: string): string => {
  try {
    return localStorage.getItem(k) ?? '';
  } catch {
    return '';
  }
};
export const writeStore = (k: string, v: string): void => {
  try {
    if (v) localStorage.setItem(k, v);
    else localStorage.removeItem(k);
  } catch {
    /* storage is off; the choice lasts until reload */
  }
};
export { readStore };

// ── A small store for connection state ──
interface Live {
  version: number;
  progress: number | null;
  memoryOnly: boolean;
  offline: boolean;
  token: string;
}
let live: Live = { version: 0, progress: null, memoryOnly: false, offline: false, token: readStore(TOKEN) };
const subs = new Set<() => void>();
const setLive = (p: Partial<Live>): void => {
  live = { ...live, ...p };
  subs.forEach((f) => f());
};
const subscribe = (f: () => void): (() => void) => {
  subs.add(f);
  return () => subs.delete(f);
};
export const useLive = (): Live => useSyncExternalStore(subscribe, () => live);

let cache = new Map<string, unknown>();
export function setToken(token: string): void {
  writeStore(TOKEN, token);
  cache = new Map();
  setLive({ token, version: live.version + 1 });
}
let pending = 0;
const changed = (): void => {
  // A burst of commits becomes one refresh.
  if (pending) return;
  pending = window.setTimeout(() => {
    pending = 0;
    setLive({ version: live.version + 1, progress: null });
  }, 30);
};

// ── Transport: a worker for the hosted demo, HTTP for the server build ──
type Reply = { status: number; body: string };
type Send = (method: 'GET' | 'POST', path: string, body: unknown) => Promise<Reply>;

function workerTransport(): Send {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: workerName('meterly') });
  const waiting = new Map<number, { ok: (r: Reply) => void; no: (e: Error) => void }>();
  let next = 1;
  worker.onmessage = (ev: MessageEvent<FromWorker>) => {
    const m = ev.data;
    if (m.type === 'reply') {
      waiting.get(m.id)?.ok(m);
      waiting.delete(m.id);
    } else if (m.type === 'change') changed();
    else if (m.type === 'progress') setLive({ progress: m.share });
    else setLive({ memoryOnly: true });
  };
  worker.onerror = () => {
    waiting.forEach((w) => w.no(new ApiError(500, 'worker', 'The demo backend could not start in this browser.')));
    waiting.clear();
  };
  return (method, path, body) =>
    new Promise((ok, no) => {
      const id = next++;
      waiting.set(id, { ok, no });
      worker.postMessage({ id, method, path, body, token: live.token } satisfies ToWorker);
    });
}
function httpTransport(): Send {
  void followStream();
  return async (method, path, body) => {
    try {
      const r = await fetch(`/api/${path}`, {
        method,
        headers: { authorization: `Bearer ${live.token}`, 'content-type': 'application/json' },
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
      });
      if (live.offline) setLive({ offline: false });
      return { status: r.status, body: await r.text() };
    } catch {
      setLive({ offline: true });
      throw new ApiError(0, 'offline', 'Meterly cannot reach the server. It will keep trying.');
    }
  };
}
async function followStream(): Promise<void> {
  for (;;) {
    const token = live.token;
    if (token)
      try {
        const r = await fetch('/api/stream', { headers: { authorization: `Bearer ${token}` } });
        if (r.ok && r.body) {
          if (live.offline) setLive({ offline: false, version: live.version + 1 });
          const reader = r.body.getReader();
          const text = new TextDecoder();
          for (let x = await reader.read(); !x.done && token === live.token; x = await reader.read())
            if (text.decode(x.value).includes('event: change')) changed();
          void reader.cancel();
        }
      } catch {
        setLive({ offline: true });
      }
    await new Promise((r) => setTimeout(r, token ? 1500 : 400));
  }
}
let send: Send | null = null;

export async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  send ??= SERVER ? httpTransport() : workerTransport();
  const r = await send(method, path, body);
  let data: unknown;
  try {
    data = JSON.parse(r.body);
  } catch {
    throw new ApiError(r.status, 'unreadable', 'The server sent something unreadable.');
  }
  if (r.status >= 400) {
    const e = (data as { error?: { code: string; message: string; field?: string } }).error;
    if (r.status === 401 && live.token) setToken('');
    throw new ApiError(r.status, e?.code ?? 'error', e?.message ?? 'Something went wrong.', e?.field);
  }
  return data as T;
}
export const post = <T>(path: string, body?: unknown): Promise<T> => call<T>('POST', path, body);

export async function resetDemo(): Promise<void> {
  await post('reset');
  cache = new Map();
  setLive({ version: live.version + 1 });
}

export interface Loaded<T> {
  data: T | undefined;
  error: ApiError | null;
  retry: () => void;
}
/** Read a path and keep it current. Shows the last answer while a newer one loads. */
export function useApi<T>(path: string | null): Loaded<T> {
  const { version } = useLive();
  const [tries, setTries] = useState(0);
  const [state, setState] = useState<{ path: string | null; data: T | undefined; error: ApiError | null }>({ path: null, data: undefined, error: null });
  const latest = useRef(0);
  useEffect(() => {
    if (path === null) return;
    const mine = ++latest.current;
    call<T>('GET', path).then(
      (data) => {
        cache.set(path, data);
        if (mine === latest.current) setState({ path, data, error: null });
      },
      (error: ApiError) => {
        if (mine === latest.current) setState((s) => ({ path, data: s.path === path ? s.data : undefined, error }));
      },
    );
  }, [path, version, tries]);
  const retry = useCallback(() => setTries((n) => n + 1), []);
  const fits = state.path === path;
  return { data: fits ? state.data : path ? (cache.get(path) as T | undefined) : undefined, error: fits ? state.error : null, retry };
}
