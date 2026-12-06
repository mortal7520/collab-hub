import { create } from 'zustand';
import { seedTaskLogFeed, taskLogsFor, TASK_LOG_BUFFER } from '../lib/taskLogFeed';
import type { LiveEventEntry, LiveLogEntry } from '../lib/types';

export type StageMode = 'workbench' | 'canvas';
export type BottomTab = 'logs' | 'steps' | 'trace' | 'events';
export type DiffStyle = 'split' | 'unified';
export type SseConnectionStatus = 'connecting' | 'live' | 'reconnecting' | 'demo' | 'offline';

export type SelectedEntity =
  | { kind: 'task'; id: string; member?: string }
  | { kind: 'agent'; id: string; member: string; taskId?: string }
  | { kind: 'worktree'; id: string; taskId: string; member?: string }
  | { kind: 'gate'; id: string; taskId?: string; gateKind?: string }
  | { kind: 'module'; id: string; refPath?: string }
  | null;

export interface DraftCommentAnchor { taskId: string; filePath: string; lineNo: number; side: 'old' | 'new' }

const STAGE_KEY = 'ch_v5_stage_mode';
const readStage = (): StageMode => {
  try {
    return localStorage.getItem(STAGE_KEY) === 'canvas' ? 'canvas' : 'workbench';
  } catch {
    return 'workbench';
  }
};
const saveStage = (mode: StageMode) => {
  try {
    localStorage.setItem(STAGE_KEY, mode);
  } catch {
    /* ignore */
  }
};

interface WorkbenchState {
  stageMode: StageMode;
  bottomOpen: boolean;
  bottomTab: BottomTab;
  railCollapsed: boolean;
  selectedEntity: SelectedEntity;
  selectedFileByTask: Record<string, string>;
  draftCommentAnchor: DraftCommentAnchor | null;
  diffStyle: DiffStyle;
  logStreamFilter: 'all' | 'stdout' | 'stderr';
  logSearch: string;
  sseStatus: SseConnectionStatus;
  sseCursor: string;
  hydratedAfterHello: boolean;
  logsByTask: Record<string, LiveLogEntry[]>;
  recentEvents: LiveEventEntry[];
  overviewInvalidationCount: number;
  overviewHttpFetchCount: number;
  setStageMode: (mode: StageMode) => void;
  toggleStageMode: () => void;
  setBottomOpen: (open: boolean) => void;
  toggleBottomOpen: () => void;
  setBottomTab: (tab: BottomTab) => void;
  setRailCollapsed: (collapsed: boolean) => void;
  selectEntity: (entity: SelectedEntity) => void;
  setSelectedFile: (taskId: string, filePath: string) => void;
  setDraftCommentAnchor: (anchor: DraftCommentAnchor | null) => void;
  setDiffStyle: (style: DiffStyle) => void;
  setLogStreamFilter: (filter: 'all' | 'stdout' | 'stderr') => void;
  setLogSearch: (q: string) => void;
  setSseStatus: (status: SseConnectionStatus) => void;
  markHelloReceived: (cursor: string) => void;
  pushTaskLog: (entry: LiveLogEntry) => void;
  seedTaskLogs: (taskId: string, entries: LiveLogEntry[]) => void;
  pushEvent: (entry: LiveEventEntry) => void;
  bumpOverviewInvalidation: () => void;
  recordOverviewHttpFetch: () => void;
  resetLogsAndEvents: () => void;
}

export const useWorkbenchStore = create<WorkbenchState>((set) => ({
  stageMode: readStage(),
  bottomOpen: true,
  bottomTab: 'logs',
  railCollapsed: false,
  selectedEntity: null,
  selectedFileByTask: {},
  draftCommentAnchor: null,
  diffStyle: 'split',
  logStreamFilter: 'all',
  logSearch: '',
  sseStatus: 'connecting',
  sseCursor: 'e0-l0',
  hydratedAfterHello: false,
  logsByTask: {},
  recentEvents: [],
  overviewInvalidationCount: 0,
  overviewHttpFetchCount: 0,

  setStageMode: (stageMode) => {
    saveStage(stageMode);
    set({ stageMode });
  },
  toggleStageMode: () =>
    set((s) => {
      const stageMode: StageMode = s.stageMode === 'workbench' ? 'canvas' : 'workbench';
      saveStage(stageMode);
      return { stageMode };
    }),
  setBottomOpen: (bottomOpen) => set({ bottomOpen }),
  toggleBottomOpen: () => set((s) => ({ bottomOpen: !s.bottomOpen })),
  setBottomTab: (bottomTab) => set({ bottomTab, bottomOpen: true }),
  setRailCollapsed: (railCollapsed) => set({ railCollapsed }),
  selectEntity: (selectedEntity) => set({ selectedEntity, draftCommentAnchor: null }),
  setSelectedFile: (taskId, filePath) => set((s) => ({ selectedFileByTask: { ...s.selectedFileByTask, [taskId]: filePath }, draftCommentAnchor: null })),
  setDraftCommentAnchor: (draftCommentAnchor) => set({ draftCommentAnchor }),
  setDiffStyle: (diffStyle) => set({ diffStyle }),
  setLogStreamFilter: (logStreamFilter) => set({ logStreamFilter }),
  setLogSearch: (logSearch) => set({ logSearch }),
  setSseStatus: (sseStatus) => set({ sseStatus }),
  markHelloReceived: (cursor) => set((s) => ({ hydratedAfterHello: true, sseCursor: cursor || s.sseCursor, sseStatus: s.sseStatus === 'demo' ? 'demo' : 'live' })),
  pushTaskLog: (entry) =>
    set((s) => {
      if (!entry.task_id) return s;
      const existing = taskLogsFor(s.logsByTask, entry.task_id);
      if (existing.some((i) => i.id === entry.id)) return s;
      return { logsByTask: { ...s.logsByTask, [entry.task_id]: [...existing, entry].slice(-TASK_LOG_BUFFER) } };
    }),
  seedTaskLogs: (taskId, entries) =>
    set((s) => {
      if (!taskId || entries.length === 0) return s;
      const cur = taskLogsFor(s.logsByTask, taskId);
      const next = seedTaskLogFeed(cur, entries);
      return next === cur ? s : { logsByTask: { ...s.logsByTask, [taskId]: next } };
    }),
  pushEvent: (entry) =>
    set((s) => (s.recentEvents.some((e) => e.id === entry.id) ? s : { recentEvents: [entry, ...s.recentEvents].slice(0, 120), sseCursor: entry.cursor || s.sseCursor })),
  bumpOverviewInvalidation: () => set((s) => ({ overviewInvalidationCount: s.overviewInvalidationCount + 1 })),
  recordOverviewHttpFetch: () => set((s) => ({ overviewHttpFetchCount: s.overviewHttpFetchCount + 1 })),
  resetLogsAndEvents: () => set({ logsByTask: {}, recentEvents: [] }),
}));
