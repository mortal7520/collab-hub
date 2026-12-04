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
  const params = new URLSearchParams(window.location.search);
  if (params.get('demo') === '1') return true;
  if (document.querySelector('meta[name="collabhub-static-demo"]')) return true;
  if (window.location.hostname.endsWith('.github.io')) return true;
  return false;
}

async function readJsonResponse<T>(res: Response): Promise<T> {
  if (res.status === 204 || res.status === 205) return {} as T;
  let data;
  try {
    data = await res.json();
  } catch (err) {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (err instanceof SyntaxError) throw new Error(`Invalid JSON response (HTTP ${res.status})`);
    throw err;
  }
  if (!res.ok || data?.error) throw new Error(data?.error || `HTTP ${res.status}`);
  return data as T;
}

export async function apiGet<T = unknown>(url: string): Promise<T> {
  if (isStaticDemoMode()) {
    return resolveDemoGet(url) as T;
  }
  const pathOnly = url.split('?')[0];
  if (pathOnly === '/api/overview') {
    useWorkbenchStore.getState().recordOverviewHttpFetch();
  }
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  return readJsonResponse<T>(res);
}

export async function apiPost<T = unknown>(url: string, body: Record<string, unknown> = {}): Promise<T> {
  if (isStaticDemoMode()) {
    return resolveDemoPost(url, body) as T;
  }
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CollabHub-CSRF': '1',
    },
    body: JSON.stringify(body),
  });
  return readJsonResponse<T>(res);
}

export async function apiPut<T = unknown>(url: string, body: Record<string, unknown> = {}): Promise<T> {
  if (isStaticDemoMode()) {
    return resolveDemoPut(url, body) as T;
  }
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'X-CollabHub-CSRF': '1',
    },
    body: JSON.stringify(body),
  });
  return readJsonResponse<T>(res);
}
