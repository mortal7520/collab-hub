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

export async function apiGet<T = unknown>(url: string): Promise<T> {
  if (isStaticDemoMode()) {
    return resolveDemoGet(url) as T;
  }
  const pathOnly = url.split('?')[0];
  if (pathOnly === '/api/overview') {
    useWorkbenchStore.getState().recordOverviewHttpFetch();
  }
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.error) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data as T;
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
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.error) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data as T;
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
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.error) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data as T;
}
