import {
  getDemoTaskLogs,
  resetDemoSandbox,
  resolveDemoGet,
  resolveDemoPost,
  resolveDemoPut,
  seedInitialDemoWorkbenchStore,
} from './demoSandbox';
import { useWorkbenchStore } from '../stores/useWorkbenchStore';
import type {
  SwarmAdmitResponse,
  SwarmAdmitShard,
  SwarmClaimResponse,
  SwarmCreateResponse,
  SwarmLandResponse,
  SwarmListResponse,
  SwarmLiveness,
  SwarmMemberActionResponse,
  SwarmMentionGraph,
  SwarmMode,
  SwarmPostResponse,
  SwarmRunDetailResponse,
  SwarmSubmitReviewResponse,
  SwarmVerifyResponse,
} from './types';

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

const swarmRunUrl = (swarmId: string, sub = '') =>
  `/api/v7/swarm/runs/${encodeURIComponent(swarmId)}${sub ? `/${sub}` : ''}`;

export function fetchSwarmRuns(): Promise<SwarmListResponse> {
  return apiGet<SwarmListResponse>('/api/v7/swarm');
}

export function fetchSwarmRun(
  swarmId: string,
  opts?: { reader?: string; mode?: string; limit?: number; upTo?: number },
): Promise<SwarmRunDetailResponse> {
  const qs = new URLSearchParams();
  if (opts?.reader) qs.set('reader', opts.reader);
  if (opts?.mode) qs.set('mode', opts.mode);
  if (opts?.limit != null) qs.set('limit', String(opts.limit));
  if (opts?.upTo != null) qs.set('up_to', String(opts.upTo));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return apiGet<SwarmRunDetailResponse>(`${swarmRunUrl(swarmId)}${suffix}`);
}

export function fetchSwarmReplay(swarmId: string, upTo?: number): Promise<SwarmMentionGraph> {
  const suffix = upTo != null ? `?up_to=${encodeURIComponent(String(upTo))}` : '';
  return apiGet<SwarmMentionGraph>(`${swarmRunUrl(swarmId, 'replay')}${suffix}`);
}

export function admitSwarm(payload: {
  goal: string;
  candidate_files: string[];
  max_workers?: number;
  project_dir?: string;
}): Promise<SwarmAdmitResponse> {
  return apiPost<SwarmAdmitResponse>('/api/v7/swarm/admit', payload);
}

export function createSwarmRun(payload: {
  title: string;
  goal: string;
  mode?: SwarmMode;
  shards?: SwarmAdmitShard[];
  project_dir?: string;
}): Promise<SwarmCreateResponse> {
  return apiPost<SwarmCreateResponse>('/api/v7/swarm/runs', payload);
}

export function postSwarmMessage(
  swarmId: string,
  payload: { sender: string; kind: string; body: string; mentions?: string[]; ticket_id?: string },
): Promise<SwarmPostResponse> {
  return apiPost<SwarmPostResponse>(swarmRunUrl(swarmId, 'post'), payload);
}

export function monitorSwarmRun(
  swarmId: string,
  payload: { auto_nudge?: boolean } = { auto_nudge: true },
): Promise<SwarmLiveness> {
  return apiPost<SwarmLiveness>(swarmRunUrl(swarmId, 'monitor'), payload);
}

export function mutateSwarmMember(
  swarmId: string,
  payload: {
    action: 'swap' | 'salvage' | 'retire' | 'set_state';
    handle: string;
    new_provider?: string;
    new_model?: string;
    progress_summary?: string;
    state?: string;
    reason?: string;
    replacement_handle?: string;
  },
): Promise<SwarmMemberActionResponse> {
  return apiPost<SwarmMemberActionResponse>(swarmRunUrl(swarmId, 'member'), payload);
}

export function claimSwarmTicket(
  swarmId: string,
  payload: { handle: string; ticket_id?: string },
): Promise<SwarmClaimResponse> {
  return apiPost<SwarmClaimResponse>(swarmRunUrl(swarmId, 'claim'), payload);
}

export function submitSwarmReview(
  swarmId: string,
  payload: { ticket_id: string; author: string; diff_summary?: string; files_modified?: string[] },
): Promise<SwarmSubmitReviewResponse> {
  return apiPost<SwarmSubmitReviewResponse>(swarmRunUrl(swarmId, 'submit-review'), payload);
}

export function verifySwarmTicket(
  swarmId: string,
  payload: { ticket_id: string; verifier: string; verdict: 'pass' | 'fail'; summary: string; test_cmd?: string },
): Promise<SwarmVerifyResponse> {
  return apiPost<SwarmVerifyResponse>(swarmRunUrl(swarmId, 'verify'), payload);
}

export function landSwarmTicket(
  swarmId: string,
  payload: { ticket_id: string; actor: string; rebased_on_main: boolean; head_sha?: string },
): Promise<SwarmLandResponse> {
  return apiPost<SwarmLandResponse>(swarmRunUrl(swarmId, 'land'), payload);
}
