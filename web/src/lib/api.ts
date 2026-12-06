import {
  getDemoTaskLogs,
  resetDemoSandbox,
  resolveDemoGet,
  resolveDemoPost,
  resolveDemoPut,
  seedInitialDemoWorkbenchStore,
} from './demoSandbox';
import { useWorkbenchStore } from '../stores/useWorkbenchStore';

export { getDemoTaskLogs, resetDemoSandbox, seedInitialDemoWorkbenchStore };

export function isStaticDemoMode(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    new URLSearchParams(window.location.search).get('demo') === '1'
    || Boolean(document.querySelector('meta[name="collabhub-static-demo"]'))
    || window.location.hostname.endsWith('.github.io')
  );
}

async function readJsonResponse<T>(res: Response): Promise<T> {
  if (res.status === 204 || res.status === 205) return {} as T;
  let data: Record<string, unknown>;
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch (err) {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (err instanceof SyntaxError) throw new Error(`Invalid JSON response (HTTP ${res.status})`);
    throw err;
  }
  if (!res.ok || data?.error) throw new Error(String(data?.error || `HTTP ${res.status}`));
  return data as T;
}

async function apiMutate<T>(method: 'POST' | 'PUT', url: string, body: Record<string, unknown>): Promise<T> {
  if (isStaticDemoMode()) {
    return (method === 'PUT' ? resolveDemoPut(url, body) : resolveDemoPost(url, body)) as T;
  }
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' },
    body: JSON.stringify(body),
  });
  return readJsonResponse<T>(res);
}

export async function apiGet<T = unknown>(url: string): Promise<T> {
  if (isStaticDemoMode()) return resolveDemoGet(url) as T;
  if (url.split('?')[0] === '/api/overview') {
    useWorkbenchStore.getState().recordOverviewHttpFetch();
  }
  return readJsonResponse<T>(await fetch(url, { headers: { Accept: 'application/json' } }));
}

export function apiPost<T = unknown>(url: string, body: Record<string, unknown> = {}): Promise<T> {
  return apiMutate<T>('POST', url, body);
}

export function apiPut<T = unknown>(url: string, body: Record<string, unknown> = {}): Promise<T> {
  return apiMutate<T>('PUT', url, body);
}
