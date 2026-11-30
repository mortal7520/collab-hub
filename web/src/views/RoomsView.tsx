import { lazy, Suspense, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FileLock2, PenTool } from 'lucide-react';
import { toast } from 'sonner';
import { ErrorBoundary, PanelSkeleton } from '../components/ErrorBoundary';
import { apiGet, apiPost } from '../lib/api';
import { Lang, tr } from '../lib/i18n';

const WhiteboardCanvas = lazy(() => import('../viz/WhiteboardCanvas'));

interface RoomsViewProps {
  lang: Lang;
  theme: 'dark' | 'light';
}

export function RoomsView({ lang, theme }: RoomsViewProps) {
  const [subTab, setSubTab] = useState<'leases' | 'whiteboard'>('leases');
  const [noteText, setNoteText] = useState('');

  const roomsQuery = useQuery({
    queryKey: ['rooms'],
    queryFn: () => apiGet<{ rooms: Array<{
      room_id: string;
      name: string;
      room_dir: string;
      goal: string;
      active_claims?: number | Array<{ claim_id: string; owner_agent: string; path_glob: string; task_scope?: string; status?: string }>;
      recent_log?: Array<{ id: number; actor: string; kind: string; message: string; created_at: string }>;
    }> }>('/api/rooms'),
  });

  const roomSummary = roomsQuery.data?.rooms?.[0];
  const roomDetailQuery = useQuery({
    queryKey: ['room-detail', roomSummary?.room_id],
    queryFn: () => apiGet<{ room: {
      room_id: string;
      name: string;
      room_dir: string;
      goal: string;
      active_claims?: Array<{ claim_id: string; owner_agent: string; path_glob: string; task_scope?: string; status?: string }>;
      logs?: Array<{ id: number; actor: string; kind: string; message: string; created_at: string }>;
    } }>(`/api/rooms?room_id=${encodeURIComponent(roomSummary!.room_id)}`),
    enabled: Boolean(roomSummary?.room_id),
  });

  const room = roomDetailQuery.data?.room || roomSummary;
  const activeClaims = Array.isArray(room?.active_claims) ? room.active_claims : [];
  const roomLogs = Array.isArray((room as { logs?: unknown })?.logs)
    ? ((room as { logs: Array<{ id: number; actor: string; kind: string; message: string; created_at: string }> }).logs)
    : (Array.isArray((room as { recent_log?: unknown })?.recent_log)
      ? ((room as { recent_log: Array<{ id: number; actor: string; kind: string; message: string; created_at: string }> }).recent_log)
      : []);

  const postLog = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!room || !noteText.trim()) return;
    try {
      await apiPost('/api/rooms/log', { room_id: room.room_id, actor: 'operator', kind: 'decision', message: noteText.trim() });
      toast.success(tr(lang, 'Logged to room timeline', '已写入协作室日志'));
      setNoteText('');
      roomsQuery.refetch();
      roomDetailQuery.refetch();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  return (
    <div className="space-y-4">
      <div className="surface-panel rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xs font-semibold">{room?.name || tr(lang, 'Shared Collaboration Room', '多 Agent 共享协作室')}</h2>
          <p className="text-[11px] text-[var(--text-muted)] truncate max-w-2xl">{room?.goal || '-'}</p>
        </div>
        <div className="flex items-center gap-1 p-0.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-xs">
          <button
            type="button"
            onClick={() => setSubTab('leases')}
            className={`btn-press flex items-center gap-1.5 px-2.5 py-1 rounded-md ${subTab === 'leases' ? 'bg-[var(--bg-active)] text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'}`}
          >
            <FileLock2 className="w-3.5 h-3.5" />{tr(lang, 'File Leases & Log', '文件租约与日志')}
          </button>
          <button
            type="button"
            onClick={() => setSubTab('whiteboard')}
            className={`btn-press flex items-center gap-1.5 px-2.5 py-1 rounded-md ${subTab === 'whiteboard' ? 'bg-[var(--bg-active)] text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'}`}
          >
            <PenTool className="w-3.5 h-3.5" />{tr(lang, 'Excalidraw Board', '手绘架构白板')}
          </button>
        </div>
      </div>

      {subTab === 'whiteboard' ? (
        <ErrorBoundary fallbackLabel="Excalidraw Whiteboard">
          <Suspense fallback={<PanelSkeleton height="480px" />}>
            <WhiteboardCanvas theme={theme} lang={lang} roomId={room?.room_id || 'room_default'} />
          </Suspense>
        </ErrorBoundary>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-6 surface-panel rounded-xl p-4 space-y-3">
            <h3 className="text-xs font-semibold">{tr(lang, 'Active Scope Leases', '当前并发文件所有权租约')}</h3>
            {activeClaims.length === 0 ? (
              <div className="text-xs text-[var(--text-muted)] py-4">{tr(lang, 'No active claims right now.', '暂无活跃占用')}</div>
            ) : (
              <div className="space-y-2 text-xs">
                {activeClaims.map((c) => (
                  <div key={c.claim_id} className="p-2.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)] flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-mono text-[11px] truncate">{c.path_glob}</div>
                      <div className="text-[11px] text-[var(--text-muted)]">scope={c.task_scope || 'default'}</div>
                    </div>
                    <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-[var(--bg-elevated)]">{c.owner_agent}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="lg:col-span-6 surface-panel rounded-xl p-4 space-y-3">
            <h3 className="text-xs font-semibold">{tr(lang, 'Room Decision Log', '房间决策记录')}</h3>
            <form onSubmit={postLog} className="flex gap-2">
              <input
                value={noteText}
                onChange={(e) => setNoteText(e.target.value)}
                placeholder={tr(lang, 'Post a decision or handoff note...', '写入一条决策或交接说明...')}
                className="flex-1 px-2.5 py-1.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-xs"
              />
              <button type="submit" className="btn-press px-3 py-1.5 rounded bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] text-xs font-medium">
                {tr(lang, 'Post', '记录')}
              </button>
            </form>
            <div className="space-y-2 max-h-[320px] overflow-y-auto text-xs">
              {roomLogs.map((l) => (
                <div key={l.id} className="p-2 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)]">
                  <div className="font-mono text-[10px] text-[var(--text-muted)]">{l.actor} | {l.kind}</div>
                  <div className="mt-0.5 text-[var(--text-primary)]">{l.message}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
