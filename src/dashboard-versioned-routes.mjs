import { handleV3Routes } from './routes-v3.mjs';
import { handleV4Routes } from './routes-v4.mjs';
import { handleV5Routes } from './routes-v5.mjs';
import { handleV6Routes } from './routes-v6.mjs';
import { handleV7Routes } from './routes-v7.mjs';
import { MAX_SSE_BACKPRESSURE_BYTES, MAX_SSE_CLIENTS } from './dashboard-event-frames.mjs';

export async function handleVersionedDashboardRoutes(req, res, url, db, dispatchDeps, apiHttp, { worktreeWatcher, registerSseClient }) {
  const { readBoundedJson, sendJson } = apiHttp;
  if (await handleV3Routes(req, res, url, db, dispatchDeps, apiHttp)) return true;
  if (await handleV4Routes(req, res, url, db, dispatchDeps, apiHttp)) return true;
  if (await handleV5Routes(req, res, url, db, dispatchDeps, { ...apiHttp, worktreeWatcher })) return true;
  if (await handleV6Routes(req, res, url, db, dispatchDeps, {
    ...apiHttp,
    registerSseClient,
    MAX_SSE_CLIENTS,
    MAX_SSE_BACKPRESSURE_BYTES,
  })) return true;
  if (await handleV7Routes(req, res, url, db, { readBoundedJson, sendJson })) return true;
  return false;
}
