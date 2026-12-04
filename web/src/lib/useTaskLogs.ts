import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useWorkbenchStore } from '../stores/useWorkbenchStore';
import { apiGet } from './api';
import { normalizeTaskLog, taskLogsFor } from './taskLogFeed';

export function useTaskLogs(taskId: string | null) {
  const logs = useWorkbenchStore((state) => taskLogsFor(state.logsByTask, taskId));
  const seedTaskLogs = useWorkbenchStore((state) => state.seedTaskLogs);
  const { data, isLoading } = useQuery({
    queryKey: ['task-logs', taskId],
    queryFn: () => apiGet<{ logs?: Record<string, unknown>[] }>('/api/tasks/logs?task_id=' + encodeURIComponent(taskId!)),
    enabled: Boolean(taskId),
  });
  useEffect(() => {
    if (taskId && data?.logs) seedTaskLogs(taskId, data.logs.map((row) => normalizeTaskLog(taskId, row)));
  }, [taskId, data, seedTaskLogs]);
  return { logs, isLoading };
}
