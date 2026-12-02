import { create } from 'zustand';
import type { LiveEventEntry, LiveLogEntry } from '../lib/types';

export type StageMode = 'workbench' | 'canvas';
export type CenterTab = 'diff' | 'tasks' | 'rooms' | 'replay';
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

export interface DraftCommentAnchor {
  taskId: string;
  filePath: string;
  lineNo: number;
  side: 'old' | 'new';
}

const STAGE_KEY = 'ch_v5_stage_mode';

function readInitialStageMode(): StageMode {
  try {
    const v = localStorage.getItem(STAGE_KEY);
    return v === 'canvas' ? 'canvas' : 'workbench';
  } catch {
    return 'workbench';
  }
}

const MAX_LOGS_PER_TASK = 500;
const MAX_RECENT_EVENTS = 120;

interface WorkbenchState {
  stageMode: StageMode;
  centerTab: CenterTab;
  bottomOpen: boolean;
  bottomTab: BottomTab;
  railCollapsed: boolean;
  inspectorCollapsed: boolean;
  selectedEntity: SelectedEntity;
  selectedFileByTask: Record<string, string>;
  draftCommentAnchor: DraftCommentAnchor | null;
  diffStyle: DiffStyle;
  logStreamFilter: 'all' | 'stdout' | 'stderr';
  logSearch: string;
  sseConnected: boolean;
  sseStatus: SseConnectionStatus;
  sseCursor: string;
  hydratedAfterHello: boolean;
  logsByTask: Record<string, LiveLogEntry[]>;
  recentEvents: LiveEventEntry[];
  structuralTick: number;
  graphTick: number;
  overviewInvalidationCount: number;
  overviewHttpFetchCount: number;

  setStageMode: (mode: StageMode) => void;
  toggleStageMode: () => void;
  setCenterTab: (tab: CenterTab) => void;
  setBottomOpen: (open: boolean) => void;
  toggleBottomOpen: () => void;
  setBottomTab: (tab: BottomTab) => void;
  setRailCollapsed: (collapsed: boolean) => void;
  setInspectorCollapsed: (collapsed: boolean) => void;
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
  bumpStructural: () => void;
  bumpGraph: () => void;
  bumpOverviewInvalidation: () => void;
  recordOverviewHttpFetch: () => void;
  resetLogsAndEvents: () => void;
}

export const useWorkbenchStore = create<WorkbenchState>((set) => ({
  stageMode: readInitialStageMode(),
  centerTab: 'diff',
  bottomOpen: true,
  bottomTab: 'logs',
  railCollapsed: false,
  inspectorCollapsed: false,
  selectedEntity: null,
  selectedFileByTask: {},
  draftCommentAnchor: null,
  diffStyle: 'split',
  logStreamFilter: 'all',
  logSearch: '',
  sseConnected: false,
  sseStatus: 'connecting',
  sseCursor: 'e0-l0',
  hydratedAfterHello: false,
  logsByTask: {},
  recentEvents: [],
  structuralTick: 0,
  graphTick: 0,
  overviewInvalidationCount: 0,
  overviewHttpFetchCount: 0,

  setStageMode: (mode) => {
    try {
      localStorage.setItem(STAGE_KEY, mode);
    } catch {
      /* ignore */
    }
    set({ stageMode: mode });
  },
  toggleStageMode: () =>
    set((s) => {
      const next: StageMode = s.stageMode === 'workbench' ? 'canvas' : 'workbench';
      try {
        localStorage.setItem(STAGE_KEY, next);
      } catch {
        /* ignore */
      }
      return { stageMode: next };
    }),
  setCenterTab: (centerTab) => set({ centerTab }),
  setBottomOpen: (bottomOpen) => set({ bottomOpen }),
  toggleBottomOpen: () => set((s) => ({ bottomOpen: !s.bottomOpen })),
  setBottomTab: (bottomTab) => set({ bottomTab, bottomOpen: true }),
  setRailCollapsed: (railCollapsed) => set({ railCollapsed }),
  setInspectorCollapsed: (inspectorCollapsed) => set({ inspectorCollapsed }),
  selectEntity: (selectedEntity) => set({ selectedEntity, draftCommentAnchor: null }),
  setSelectedFile: (taskId, filePath) =>
    set((s) => ({
      selectedFileByTask: { ...s.selectedFileByTask, [taskId]: filePath },
      draftCommentAnchor: null,
    })),
  setDraftCommentAnchor: (draftCommentAnchor) => set({ draftCommentAnchor }),
  setDiffStyle: (diffStyle) => set({ diffStyle }),
  setLogStreamFilter: (logStreamFilter) => set({ logStreamFilter }),
  setLogSearch: (logSearch) => set({ logSearch }),
  setSseStatus: (sseStatus) =>
    set({
      sseStatus,
      sseConnected: sseStatus === 'live' || sseStatus === 'demo',
    }),
  markHelloReceived: (cursor) =>
    set((s) => ({
      hydratedAfterHello: true,
      sseCursor: cursor || s.sseCursor,
      sseStatus: s.sseStatus === 'demo' ? 'demo' : 'live',
      sseConnected: true,
    })),
  pushTaskLog: (entry) =>
    set((s) => {
      if (!entry.task_id) return s;
      const existing = s.logsByTask[entry.task_id] || [];
      if (existing.some((item) => item.id === entry.id)) return s;
      const nextList = [...existing, entry];
      const trimmed = nextList.length > MAX_LOGS_PER_TASK ? nextList.slice(nextList.length - MAX_LOGS_PER_TASK) : nextList;
      return {
        logsByTask: {
          ...s.logsByTask,
          [entry.task_id]: trimmed,
        },
      };
    }),
  seedTaskLogs: (taskId, entries) =>
    set((s) => {
      if (!taskId || entries.length === 0) return s;
      const existing = s.logsByTask[taskId] || [];
      const seen = new Set(existing.map((e) => e.id));
      const merged = [...existing];
      for (const e of entries) {
        if (!seen.has(e.id)) {
          seen.add(e.id);
          merged.push(e);
        }
      }
      const trimmed = merged.length > MAX_LOGS_PER_TASK ? merged.slice(merged.length - MAX_LOGS_PER_TASK) : merged;
      return {
        logsByTask: {
          ...s.logsByTask,
          [taskId]: trimmed,
        },
      };
    }),
  pushEvent: (entry) =>
    set((s) => {
      if (s.recentEvents.some((e) => e.id === entry.id)) return s;
      const next = [entry, ...s.recentEvents].slice(0, MAX_RECENT_EVENTS);
      return {
        recentEvents: next,
        sseCursor: entry.cursor || s.sseCursor,
      };
    }),
  bumpStructural: () => set((s) => ({ structuralTick: s.structuralTick + 1 })),
  bumpGraph: () => set((s) => ({ graphTick: s.graphTick + 1 })),
  bumpOverviewInvalidation: () => set((s) => ({ overviewInvalidationCount: s.overviewInvalidationCount + 1 })),
  recordOverviewHttpFetch: () => set((s) => ({ overviewHttpFetchCount: s.overviewHttpFetchCount + 1 })),
  resetLogsAndEvents: () => set({ logsByTask: {}, recentEvents: [] }),
}));
