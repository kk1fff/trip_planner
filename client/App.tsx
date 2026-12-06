import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot,
  CalendarPlus,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Eye,
  FolderOpen,
  GitBranch,
  Globe,
  History,
  Layers,
  Link2,
  ListChecks,
  Plus,
  Redo2,
  RefreshCw,
  RotateCcw,
  MapPinned,
  Route,
  Settings,
  Undo2,
  User,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import type {
  AppSnapshot,
  DayHotel,
  HotelSlot,
  ProjectVersionDetail,
  ProjectVersionSummary,
  Todo,
  TravelMode,
  TripBlock,
} from '../shared/types';
import {
  COMMON_TIMEZONES,
  addDaysIso,
  formatMinutes,
  getTimezoneOffsetMinutes,
  getTimezoneShortName,
  resolveTransitionEndpoints,
  utcMsToZonedParts,
  zonedLocalToUtcMs,
} from '../shared/timezone';
import {
  branchVersionApi,
  createBlockApi,
  createProjectApi,
  createTodoApi,
  deleteBlockApi,
  deleteHotelApi,
  deleteProjectApi,
  deleteTodoApi,
  ApiError,
  bootstrapSession,
  claimLegacySession,
  getProjectIdFromLocation,
  fetchSnapshot,
  setConflictHandler,
  forgetProject,
  getRecentProjects,
  getVersionDetailApi,
  listVersionsApi,
  patchSessionState,
  patchTodoApi,
  projectPath,
  rememberProject,
  restoreVersionApi,
  saveCheckpointApi,
  subscribeProjectEvents,
  updateBlockApi,
  updateProjectApi,
  upsertHotelApi,
} from './api';
import { ScheduleGrid, type EditorTarget } from './components/ScheduleGrid';
import { MapPanel, type ActiveTransitionHighlight } from './components/MapPanel';
import { EditPanel } from './components/EditPanel';
import { PlaceFinder } from './components/PlaceFinder';
import { DRAFT_BLOCK_ID, type DayFit, type DraftPlacement, type MapCandidate } from './candidate';
import { HistoryPanel, type HistoryFilter } from './components/HistoryPanel';
import { McpConnectModal } from './components/McpConnectModal';
import { ProjectSettingsModal } from './components/ProjectSettingsModal';
import { TripCanvasIcon } from './components/TripCanvasIcon';
import { Landing } from './components/Landing';
import { TodoPanel } from './components/TodoPanel';
import type { TodoActions } from './components/TodoList';
import { moveTodoLocal, setDoneLocal, sortTodos, todoCountsByBlock } from './todos';
import { SerialQueue } from './versionSync';
import { PhoneBoundary } from './phone/PhoneApp';
import { useIsPhone } from './phone/useIsPhone';

function ProjectView({
  projectId,
  onNavigate,
}: {
  projectId: string;
  onNavigate: (path: string, replace?: boolean) => void;
}) {
  const [loadError, setLoadError] = useState<{ message: string; notFound: boolean } | null>(null);
  const [bootNonce, setBootNonce] = useState(0);
  const [snapshot, setSnapshot] = useState<AppSnapshot | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const [travelMode, setTravelMode] = useState<TravelMode>('transit');
  const [activeTransitionId, setActiveTransitionId] = useState<string | null>(null);
  const [editorTarget, setEditorTarget] = useState<EditorTarget>(null);
  // Not-yet-saved location drawn on the map: from "Locate" in the block form or the Find-a-day panel.
  const [candidate, setCandidate] = useState<MapCandidate | null>(null);
  const [finderOpen, setFinderOpen] = useState(false);
  const [finderFit, setFinderFit] = useState<DayFit | null>(null);
  // Unsaved draft block from the Find-a-day flow. While it exists, edits are locked until Keep / Revert.
  const [draft, setDraft] = useState<DraftPlacement | null>(null);
  const draftRef = useRef<DraftPlacement | null>(null);
  draftRef.current = draft;

  const draftBlock = useMemo<TripBlock | null>(() => {
    if (!draft) return null;
    const nowIso = new Date().toISOString();
    return {
      id: DRAFT_BLOCK_ID,
      projectId: projectId,
      kind: 'activity',
      startUtc: draft.startUtc,
      endUtc: draft.endUtc,
      topic: draft.label,
      location: draft.label,
      address: draft.address,
      lat: draft.lat,
      lng: draft.lng,
      category: 'other',
      travelMode: 'transit',
      durationText: '',
      costEstimate: '',
      notes: '',
      places: [],
      updatedBy: 'user',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }, [draft, projectId]);
  const [editorDrawerOpen, setEditorDrawerOpen] = useState(false);
  const [drawerHeight, setDrawerHeight] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('tripcanvas_editor_drawer_height'));
      if (Number.isFinite(saved) && saved >= 180 && saved <= 1600) return saved;
    } catch {
      // ignore
    }
    return 320;
  });
  const [isDraggingDrawer, setIsDraggingDrawer] = useState(false);
  const isDraggingDrawerRef = useRef(false);
  const latestDrawerHeightRef = useRef(drawerHeight);
  const drawerDragStartRef = useRef<{ y: number; h: number } | null>(null);
  const schedulePaneRef = useRef<HTMLElement | null>(null);
  const editorOverlayRef = useRef<HTMLDivElement | null>(null);

  const [showMcpMenu, setShowMcpMenu] = useState(false);
  // Mobile only: header, toolbar and schedule title row stay folded until asked for.
  const [mobileToolsOpen, setMobileToolsOpen] = useState(false);
  const [showProjectMenu, setShowProjectMenu] = useState(false);
  // Mobile: opening the editor sheet needs the room, so tuck the tools away.
  useEffect(() => {
    if (editorDrawerOpen) setMobileToolsOpen(false);
  }, [editorDrawerOpen]);
  useEffect(() => {
    if (!showProjectMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowProjectMenu(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showProjectMenu]);
  const [showAddMenu, setShowAddMenu] = useState(false);
  const [addMenuPos, setAddMenuPos] = useState<{ top: number; left: number } | null>(null);
  const addMenuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!showAddMenu) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (addMenuRef.current?.contains(t) || t.closest('[data-testid="add-block-group"]')) return;
      setShowAddMenu(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowAddMenu(false);
    };
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [showAddMenu]);
  const [showHotelPolicyMenu, setShowHotelPolicyMenu] = useState(false);
  const mcpMenuRef = useRef<HTMLDivElement | null>(null);
  const hotelPolicyMenuRef = useRef<HTMLDivElement | null>(null);

  const [showMcpModal, setShowMcpModal] = useState(false);
  const [showProjectSettings, setShowProjectSettings] = useState(false);
  const [copiedSession, setCopiedSession] = useState(false);
  const sessionKey = snapshot?.session.sessionId ?? '';
  const [toast, setToast] = useState<string | null>(null);

  // Per-project Undo/Redo cursor over immutable project_versions
  const undoStateRef = useRef<{
    projectId: string | null;
    initialized: boolean;
    historyStack: Array<{ id: string; versionNum: number; summary: string }>;
    redoStack: Array<{ id: string; versionNum: number; summary: string }>;
    expectedServerVersionNum: number | null;
    lastObservedVersionNum: number | null;
    inFlightRestore: boolean;
    busy: boolean;
  }>({
    projectId: null,
    initialized: false,
    historyStack: [],
    redoStack: [],
    expectedServerVersionNum: null,
    lastObservedVersionNum: null,
    inFlightRestore: false,
    busy: false,
  });
  const [undoUi, setUndoUi] = useState<{ canUndo: boolean; canRedo: boolean; busy: boolean }>({
    canUndo: false,
    canRedo: false,
    busy: false,
  });

  // Version History & Preview State
  const [showHistory, setShowHistory] = useState(false);
  const [showTodos, setShowTodos] = useState(false);
  // Latest server version of every todo we know of, and one write at a time per todo (so a quick
  // check-then-uncheck is not based on a stale version of its own earlier write).
  const todoVersionsRef = useRef(new Map<string, number>());
  const todoQueueRef = useRef(new SerialQueue());
  const syncTodoVersions = useCallback((todos: Todo[]) => {
    // Never roll a todo's known version back: a snapshot fetched before our own write landed is stale.
    const prev = todoVersionsRef.current;
    todoVersionsRef.current = new Map(todos.map((t) => [t.id, Math.max(t.version, prev.get(t.id) ?? 0)]));
  }, []);
  useEffect(() => {
    setCandidate((c) => (c && c.source === 'locate' ? null : c));
  }, [editorTarget]);
  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>('all');
  const [historyBlockFilter, setHistoryBlockFilter] = useState<{ id: string; topic: string } | null>(null);
  const [versions, setVersions] = useState<ProjectVersionSummary[]>([]);
  const [loadingVersions, setLoadingVersions] = useState(false);
  const [previewVersion, setPreviewVersion] = useState<ProjectVersionDetail | null>(null);
  const [showPreviewDiff, setShowPreviewDiff] = useState(true);
  const [historyRefreshTick, setHistoryRefreshTick] = useState(0);
  const versionsReqIdRef = useRef(0);
  const previewReqIdRef = useRef(0);

  const [leftPct, setLeftPct] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('tripcanvas_split_left_pct'));
      if (Number.isFinite(saved) && saved >= 20 && saved <= 78) return saved;
    } catch {
      // ignore
    }
    return 60;
  });
  const [scheduleZoomPct, setScheduleZoomPct] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('tripcanvas_schedule_zoom_pct'));
      if (Number.isFinite(saved) && saved >= 45 && saved <= 200) return saved;
    } catch {
      // ignore
    }
    return 90;
  });
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);
  const isDraggingSplitRef = useRef(false);
  const latestLeftPctRef = useRef(leftPct);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const clampLeftPct = useCallback((next: number, containerWidth?: number) => {
    const width = containerWidth ?? splitContainerRef.current?.clientWidth ?? 0;
    const maxPct =
      width >= 1024 ? Math.min(78, Math.max(20, ((width - 261) / width) * 100)) : 78;
    return Math.max(20, Math.min(maxPct, next));
  }, []);

  const setAndPersistLeftPct = useCallback(
    (next: number) => {
      const clamped = clampLeftPct(next);
      latestLeftPctRef.current = clamped;
      setLeftPct(clamped);
      try {
        localStorage.setItem('tripcanvas_split_left_pct', String(Math.round(clamped)));
      } catch {
        // ignore
      }
    },
    [clampLeftPct]
  );

  const setAndPersistZoomPct = useCallback((next: number) => {
    const snapped = Math.max(45, Math.min(200, Math.round(next / 5) * 5));
    setScheduleZoomPct(snapped);
    try {
      localStorage.setItem('tripcanvas_schedule_zoom_pct', String(snapped));
    } catch {
      // ignore
    }
  }, []);

  const getMaxDrawerHeight = useCallback(() => {
    const paneH = schedulePaneRef.current?.clientHeight ?? 760;
    return Math.max(200, Math.round(paneH * 0.85));
  }, []);

  const clampDrawerHeight = useCallback(
    (next: number) => Math.round(Math.max(180, Math.min(getMaxDrawerHeight(), next))),
    [getMaxDrawerHeight]
  );

  const setAndPersistDrawerHeight = useCallback(
    (next: number) => {
      const clamped = clampDrawerHeight(next);
      latestDrawerHeightRef.current = clamped;
      setDrawerHeight(clamped);
      try {
        localStorage.setItem('tripcanvas_editor_drawer_height', String(clamped));
      } catch {
        // ignore
      }
    },
    [clampDrawerHeight]
  );

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2600);
  }, []);

  const runAction = useCallback(
    async (fn: () => Promise<void>, opts?: { allowDuringDraft?: boolean }): Promise<boolean> => {
      if (draftRef.current && !opts?.allowDuringDraft) {
        showToast('Keep or revert the draft first');
        return false;
      }
      try {
        await fn();
        return true;
      } catch (err) {
        showToast(`Error: ${(err as Error).message}`);
        return false;
      }
    },
    [showToast]
  );

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Bootstrap the browser session (cookie reuse or new), load the snapshot, subscribe to live updates
  useEffect(() => {
    let cancelled = false;
    let unsub: (() => void) | null = null;
    setLoadError(null);

    const applySnapshot = (snap: AppSnapshot, reason?: string) => {
      if (cancelled) return;
      syncTodoVersions(snap.todos ?? []);
      setSnapshot(snap);
      rememberProject({ id: snap.project.id, name: snap.project.name }, false);
      if (reason === 'ui:checkpoint') {
        setHistoryRefreshTick((t) => t + 1);
      }
      if (reason && reason.startsWith('mcp:')) {
        showToast(`MCP Agent updated workspace (${reason.slice(4)})`);
      }
    };

    (async () => {
      try {
        await bootstrapSession(projectId);
        const snap = await fetchSnapshot(projectId);
        if (cancelled) return;
        rememberProject({ id: snap.project.id, name: snap.project.name }, true);
        applySnapshot(snap);
        // A refused change means the plan moved on under it: show the latest.
        setConflictHandler((id) => {
          if (id !== projectId) return;
          fetchSnapshot(id).then((latest) => {
            if (!cancelled) applySnapshot(latest);
          }, () => {});
        });
        unsub = subscribeProjectEvents(projectId, {
          onSnapshot: applySnapshot,
          onStatus: (ok) => {
            if (!cancelled) setSseConnected(ok);
          },
          // Session purged while open: transparently mint a new one and reconnect
          onSessionExpired: () => {
            // small delay avoids a hot loop if the server keeps refusing
            window.setTimeout(() => {
              if (!cancelled) setBootNonce((n) => n + 1);
            }, 1500);
          },
          onProjectDeleted: () => {
            if (cancelled) return;
            forgetProject(projectId);
            setSnapshot(null);
            setLoadError({ message: 'This project was deleted.', notFound: true });
          },
        });
      } catch (err) {
        if (cancelled) return;
        const notFound = err instanceof ApiError && err.status === 404;
        if (notFound) forgetProject(projectId);
        setLoadError({ message: (err as Error).message, notFound });
      }
    })();

    return () => {
      cancelled = true;
      setConflictHandler(null);
      unsub?.();
    };
  }, [projectId, bootNonce, showToast, syncTodoVersions]);

  const activeProjectIdForHistory = snapshot?.project.id ?? null;
  const currentVersionNumForHistory = snapshot?.currentVersionNum ?? 0;

  const refreshVersions = useCallback(async () => {
    if (!activeProjectIdForHistory) return;
    const reqId = ++versionsReqIdRef.current;
    setLoadingVersions(true);
    try {
      const list = await listVersionsApi(activeProjectIdForHistory, {
        actor:
          historyFilter === 'agent'
            ? 'agent'
            : historyFilter === 'user'
              ? 'user'
              : undefined,
        checkpointsOnly: historyFilter === 'checkpoints',
        blockId: historyBlockFilter?.id,
      });
      if (reqId === versionsReqIdRef.current) {
        setVersions(list);
      }
    } catch (err) {
      if (reqId === versionsReqIdRef.current) {
        showToast(`Failed to load history: ${(err as Error).message}`);
      }
    } finally {
      if (reqId === versionsReqIdRef.current) {
        setLoadingVersions(false);
      }
    }
  }, [projectId, activeProjectIdForHistory, historyFilter, historyBlockFilter, showToast]);

  useEffect(() => {
    if (!showHistory) return;
    void refreshVersions();
  }, [showHistory, currentVersionNumForHistory, historyRefreshTick, refreshVersions]);

  // Clear preview & invalidate in-flight history/preview requests if project or session changes
  useEffect(() => {
    versionsReqIdRef.current += 1;
    previewReqIdRef.current += 1;
    setPreviewVersion(null);
    setHistoryBlockFilter(null);
    setActiveTransitionId(null);
    undoStateRef.current = {
      projectId: activeProjectIdForHistory,
      initialized: false,
      historyStack: [],
      redoStack: [],
      expectedServerVersionNum: null,
      lastObservedVersionNum: null,
      inFlightRestore: false,
      busy: false,
    };
    setUndoUi({
      canUndo: currentVersionNumForHistory > 1,
      canRedo: false,
      busy: false,
    });
  }, [activeProjectIdForHistory, projectId]);

  // Synchronize Undo/Redo stack whenever server version advances (external edit resets redo stack)
  useEffect(() => {
    const st = undoStateRef.current;
    if (!activeProjectIdForHistory || currentVersionNumForHistory <= 0) return;
    if (st.projectId !== activeProjectIdForHistory) return;

    // While our own undo/redo restore is in flight, SSE may arrive before HTTP resolves — never wipe stacks!
    if (st.inFlightRestore) {
      st.lastObservedVersionNum = currentVersionNumForHistory;
      return;
    }

    if (
      st.expectedServerVersionNum !== null &&
      currentVersionNumForHistory === st.expectedServerVersionNum
    ) {
      st.lastObservedVersionNum = currentVersionNumForHistory;
      return;
    }

    if (st.lastObservedVersionNum !== null && currentVersionNumForHistory !== st.lastObservedVersionNum) {
      // A new user or MCP edit occurred — reset local undo cursor so next Cmd+Z starts from latest
      st.initialized = false;
      st.historyStack = [];
      st.redoStack = [];
      st.expectedServerVersionNum = null;
    }
    st.lastObservedVersionNum = currentVersionNumForHistory;
    setUndoUi({
      canUndo: st.initialized ? st.historyStack.length >= 2 : currentVersionNumForHistory > 1,
      canRedo: st.redoStack.length > 0,
      busy: st.busy,
    });
  }, [activeProjectIdForHistory, currentVersionNumForHistory]);

  const handleUndo = useCallback(async () => {
    const projectId = activeProjectIdForHistory;
    if (!projectId || previewVersion || draftRef.current) return;
    const st = undoStateRef.current;
    if (st.busy) return;

    st.busy = true;
    setUndoUi((u) => ({ ...u, busy: true }));
    try {
      if (!st.initialized || st.projectId !== projectId) {
        const list = await listVersionsApi(projectId);
        // Abort if project or session switched mid-fetch
        if (undoStateRef.current !== st) return;
        st.historyStack = [...list]
          .reverse()
          .map((v) => ({ id: v.id, versionNum: v.versionNum, summary: v.summary }));
        st.redoStack = [];
        st.initialized = true;
      }

      if (st.historyStack.length < 2) {
        showToast('Nothing earlier to undo');
        return;
      }

      const undoneEntry = st.historyStack.pop()!;
      const targetEntry = st.historyStack[st.historyStack.length - 1];
      st.redoStack.push(undoneEntry);
      st.inFlightRestore = true;

      try {
        const res = await restoreVersionApi(projectId, targetEntry.id, 'undo');
        if (undoStateRef.current !== st) return;
        st.inFlightRestore = false;
        if (
          st.lastObservedVersionNum !== null &&
          st.lastObservedVersionNum > res.newVersion.versionNum
        ) {
          // An external edit raced after our restore — reset stacks to stay consistent
          st.initialized = false;
          st.historyStack = [];
          st.redoStack = [];
          st.expectedServerVersionNum = null;
        } else {
          st.expectedServerVersionNum = res.newVersion.versionNum;
          st.lastObservedVersionNum = Math.max(
            st.lastObservedVersionNum ?? 0,
            res.newVersion.versionNum
          );
        }
        showToast(
          `Undid: ${undoneEntry.summary || `v${undoneEntry.versionNum}`} → v${targetEntry.versionNum}`
        );
      } catch (err) {
        if (undoStateRef.current === st) {
          st.inFlightRestore = false;
          // Roll back local cursor if restore failed
          st.redoStack.pop();
          st.historyStack.push(undoneEntry);
        }
        throw err;
      }
    } catch (err) {
      if (undoStateRef.current === st) {
        showToast(`Undo failed: ${(err as Error).message}`);
      }
    } finally {
      if (undoStateRef.current === st) {
        st.inFlightRestore = false;
        st.busy = false;
        setUndoUi({
          canUndo: st.initialized ? st.historyStack.length >= 2 : currentVersionNumForHistory > 1,
          canRedo: st.redoStack.length > 0,
          busy: false,
        });
      }
    }
  }, [activeProjectIdForHistory, currentVersionNumForHistory, previewVersion, projectId, showToast]);

  const handleRedo = useCallback(async () => {
    const projectId = activeProjectIdForHistory;
    if (!projectId || previewVersion || draftRef.current) return;
    const st = undoStateRef.current;
    if (st.busy || st.redoStack.length === 0) return;

    st.busy = true;
    st.inFlightRestore = true;
    setUndoUi((u) => ({ ...u, busy: true }));
    const nextEntry = st.redoStack.pop()!;
    st.historyStack.push(nextEntry);
    try {
      const res = await restoreVersionApi(projectId, nextEntry.id, 'redo');
      if (undoStateRef.current !== st) return;
      st.inFlightRestore = false;
      if (
        st.lastObservedVersionNum !== null &&
        st.lastObservedVersionNum > res.newVersion.versionNum
      ) {
        st.initialized = false;
        st.historyStack = [];
        st.redoStack = [];
        st.expectedServerVersionNum = null;
      } else {
        st.expectedServerVersionNum = res.newVersion.versionNum;
        st.lastObservedVersionNum = Math.max(
          st.lastObservedVersionNum ?? 0,
          res.newVersion.versionNum
        );
      }
      showToast(`Redid: ${nextEntry.summary || `v${nextEntry.versionNum}`}`);
    } catch (err) {
      if (undoStateRef.current === st) {
        st.inFlightRestore = false;
        st.historyStack.pop();
        st.redoStack.push(nextEntry);
        showToast(`Redo failed: ${(err as Error).message}`);
      }
    } finally {
      if (undoStateRef.current === st) {
        st.inFlightRestore = false;
        st.busy = false;
        setUndoUi({
          canUndo: st.initialized ? st.historyStack.length >= 2 : currentVersionNumForHistory > 1,
          canRedo: st.redoStack.length > 0,
          busy: false,
        });
      }
    }
  }, [activeProjectIdForHistory, currentVersionNumForHistory, previewVersion, projectId, showToast]);

  // Global Cmd/Ctrl+Z (Undo) & Cmd/Ctrl+Shift+Z / Ctrl+Y (Redo) + Escape to close History Overlay
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (showProjectSettings || showMcpModal) return;

      const targetEl = e.target as HTMLElement | null;
      const tag = targetEl?.tagName?.toLowerCase() ?? '';
      const isEditable =
        tag === 'input' ||
        tag === 'textarea' ||
        tag === 'select' ||
        Boolean(targetEl?.isContentEditable);

      if (e.key === 'Escape' && showHistory && !isEditable) {
        setShowHistory(false);
        previewReqIdRef.current += 1;
        setPreviewVersion(null);
        setHistoryBlockFilter(null);
        return;
      }

      if (isEditable || e.altKey) return;

      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const key = e.key.toLowerCase();
      if (key === 'z') {
        e.preventDefault();
        if (e.shiftKey) {
          void handleRedo();
        } else {
          void handleUndo();
        }
      } else if (key === 'y' && e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        void handleRedo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo, showHistory, showProjectSettings, showMcpModal]);

  const exitVersionPreview = useCallback(() => {
    previewReqIdRef.current += 1;
    setPreviewVersion(null);
  }, []);

  const handleSelectVersionPreview = useCallback(
    (versionId: string) => {
      if (!activeProjectIdForHistory) return;
      const reqId = ++previewReqIdRef.current;
      void runAction(async () => {
        const detail = await getVersionDetailApi(activeProjectIdForHistory, versionId);
        if (reqId === previewReqIdRef.current) {
          setPreviewVersion(detail);
        }
      });
    },
    [projectId, activeProjectIdForHistory, runAction]
  );

  // Sync global cursor while dragging split pane or overlay drawer
  useEffect(() => {
    if (!isDraggingSplit && !isDraggingDrawer) return;
    document.body.style.cursor = isDraggingSplit ? 'col-resize' : 'row-resize';
    return () => {
      document.body.style.cursor = '';
    };
  }, [isDraggingSplit, isDraggingDrawer]);

  // Dismiss folded popovers on outside click or Escape
  useEffect(() => {
    if (!showMcpMenu && !showHotelPolicyMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (showMcpMenu && mcpMenuRef.current && !mcpMenuRef.current.contains(target)) {
        setShowMcpMenu(false);
      }
      if (
        showHotelPolicyMenu &&
        hotelPolicyMenuRef.current &&
        !hotelPolicyMenuRef.current.contains(target)
      ) {
        setShowHotelPolicyMenu(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowMcpMenu(false);
        setShowHotelPolicyMenu(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [showMcpMenu, showHotelPolicyMenu]);

  const handleCopySession = async () => {
    try {
      await navigator.clipboard.writeText(sessionKey);
    } catch {
      // ignore
    }
    setCopiedSession(true);
    showToast(`Copied Session ID: ${sessionKey}`);
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedSession(false), 1800);
  };

  const updateSelectedNodes = useCallback(
    (nextNodes: string[], activeBlockId?: string | null) => {
      // Selection is view state, not an edit: it stays allowed while a draft is pending.
      void runAction(
        async () => {
          await patchSessionState(projectId, {
            selectedNodes: nextNodes,
            ...(activeBlockId !== undefined ? { activeBlockId } : {}),
          });
        },
        { allowDuringDraft: true }
      );
    },
    [projectId, runAction]
  );

  const activeTransition = useMemo<ActiveTransitionHighlight | null>(() => {
    if (!activeTransitionId || !snapshot) return null;
    const blk = snapshot.blocks.find(
      (b) => b.id === activeTransitionId && b.kind === 'transition'
    );
    if (!blk) return null;
    const { from, to } = resolveTransitionEndpoints(
      snapshot.project,
      snapshot.blocks,
      snapshot.hotels,
      blk
    );
    const fromKey = from.blockId
      ? `blk:${from.blockId}`
      : from.hotelId
        ? `hotel:${from.hotelId}`
        : null;
    const toKey = to.blockId
      ? `blk:${to.blockId}`
      : to.hotelId
        ? `hotel:${to.hotelId}`
        : null;
    return {
      id: blk.id,
      topic: blk.topic,
      fromLabel: from.label,
      toLabel: to.label,
      fromKey,
      toKey,
    };
  }, [activeTransitionId, snapshot]);

  if (loadError) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 text-slate-600 text-sm p-6">
        <div className="max-w-sm text-center space-y-3">
          <TripCanvasIcon className="w-8 h-8 mx-auto" />
          <p className="font-medium text-slate-800">
            {loadError.notFound ? 'Project not found' : 'Could not open this project'}
          </p>
          <p className="text-slate-500">{loadError.message}</p>
          <div className="flex items-center justify-center gap-2">
            {!loadError.notFound && (
              <button
                type="button"
                onClick={() => setBootNonce((n) => n + 1)}
                className="px-3 py-1.5 rounded-md bg-slate-900 text-white text-xs font-medium cursor-pointer"
              >
                Retry
              </button>
            )}
            <button
              type="button"
              onClick={() => onNavigate('/')}
              className="px-3 py-1.5 rounded-md bg-white border border-slate-300 text-slate-700 text-xs font-medium cursor-pointer"
            >
              All projects
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!snapshot || snapshot.project.id !== projectId) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 text-slate-600 text-sm">
        <div className="flex items-center gap-2.5">
          <TripCanvasIcon className="w-6 h-6 shrink-0" />
          <span>Opening TripCanvas project…</span>
        </div>
      </div>
    );
  }

  const { session, project: activeProject, blocks, hotels } = snapshot;
  const todos = snapshot.todos ?? [];
  const todoCounts = todoCountsByBlock(todos, blocks);
  const openTodoCount = todos.filter((t) => !t.done).length;
  const recentProjects = getRecentProjects();

  // --- Todos: optimistic, and versioned per todo (not part of project versioning) ---
  const patchLocalTodos = (fn: (ts: Todo[]) => Todo[]) =>
    setSnapshot((s) => (s ? { ...s, todos: fn(s.todos ?? []) } : s));
  const upsertLocalTodo = (todo: Todo) =>
    patchLocalTodos((ts) => sortTodos(ts.some((t) => t.id === todo.id) ? ts.map((t) => (t.id === todo.id ? todo : t)) : [...ts, todo]));

  /** Applies `optimistic` now, then sends `send(version)` after any earlier write to the same todo. */
  const writeTodo = (todoId: string, optimistic: (ts: Todo[]) => Todo[], send: (version: number) => Promise<Todo | null>) => {
    patchLocalTodos(optimistic);
    void todoQueueRef.current.run(todoId, async () => {
      const version = todoVersionsRef.current.get(todoId);
      if (version === undefined) return;
      try {
        const saved = await send(version);
        if (saved) {
          todoVersionsRef.current.set(saved.id, saved.version);
          upsertLocalTodo(saved);
        } else {
          todoVersionsRef.current.delete(todoId);
        }
      } catch (err) {
        if (err instanceof ApiError && err.code === 'todo_conflict') {
          const current = err.details?.todo as Todo | undefined;
          if (current) {
            todoVersionsRef.current.set(current.id, current.version);
            upsertLocalTodo(current);
          }
          showToast('Someone else just changed that todo, so your change was not applied.');
        } else if (err instanceof ApiError && err.status === 404) {
          todoVersionsRef.current.delete(todoId);
          patchLocalTodos((ts) => ts.filter((t) => t.id !== todoId));
          showToast('That todo no longer exists.');
        } else {
          showToast(`Error: ${(err as Error).message}`);
          fetchSnapshot(projectId).then(
            (latest) => {
              syncTodoVersions(latest.todos ?? []);
              setSnapshot(latest);
            },
            () => {}
          );
        }
      }
    });
  };

  const todoActions: TodoActions = {
    create: async (title, blockId) => {
      try {
        const todo = await createTodoApi(projectId, { title, blockId });
        todoVersionsRef.current.set(todo.id, todo.version);
        upsertLocalTodo(todo);
        return true;
      } catch (err) {
        showToast(`Error: ${(err as Error).message}`);
        return false;
      }
    },
    toggle: (todo) => {
      const done = !todo.done;
      writeTodo(
        todo.id,
        (ts) => ts.map((t) => (t.id === todo.id ? setDoneLocal(t, done, 'user') : t)),
        (v) => patchTodoApi(projectId, todo.id, v, { done })
      );
    },
    update: (todo, patch) =>
      writeTodo(
        todo.id,
        (ts) =>
          ts.map((t) =>
            t.id === todo.id
              ? { ...t, ...(patch.title !== undefined ? { title: patch.title } : {}), ...(patch.blockId !== undefined ? { blockId: patch.blockId } : {}) }
              : t
          ),
        (v) => patchTodoApi(projectId, todo.id, v, patch)
      ),
    remove: (todo) =>
      writeTodo(
        todo.id,
        (ts) => ts.filter((t) => t.id !== todo.id),
        async (v) => {
          await deleteTodoApi(projectId, todo.id, v);
          return null;
        }
      ),
    move: (todo, placement) =>
      writeTodo(
        todo.id,
        (ts) => moveTodoLocal(ts, todo.id, placement) ?? ts,
        (v) => patchTodoApi(projectId, todo.id, v, { move: placement })
      ),
  };

  // Always offer the project's own zone (picking it means "follow the project") and the current view
  const tzOptions = (() => {
    const extra = [session.displayTimezone, activeProject.homeTimezone]
      .filter((id, i, arr) => arr.indexOf(id) === i)
      .filter((id) => !COMMON_TIMEZONES.some((t) => t.id === id))
      .map((id) => ({ id, label: id }));
    return [...extra, ...COMMON_TIMEZONES];
  })();

  const tripRefMs = blocks[0]
    ? blocks[0].startUtc
    : activeProject.dates[0]
      ? zonedLocalToUtcMs(activeProject.dates[0], 720, activeProject.homeTimezone)
      : Date.now();

  const tzDiffHours =
    (getTimezoneOffsetMinutes(session.displayTimezone, tripRefMs) -
      getTimezoneOffsetMinutes(activeProject.homeTimezone, tripRefMs)) /
    60;

  const toggleNodeInOrder = (
    nodeKey: string,
    additive: boolean,
    activeBlockId?: string | null
  ) => {
    setActiveTransitionId(null);
    const cur = session.selectedNodes;
    const next = additive
      ? cur.includes(nodeKey)
        ? cur.filter((k) => k !== nodeKey)
        : [...cur, nodeKey]
      : [nodeKey];
    updateSelectedNodes(next, activeBlockId);
  };

  const handleSelectBlock = (block: TripBlock, additive: boolean) => {
    if (block.id === DRAFT_BLOCK_ID) return;
    if (!draftRef.current) {
      if (!previewVersion) setShowHistory(false);
      setEditorTarget({ type: 'block', id: block.id });
    }
    if (block.kind === 'activity') {
      setActiveTransitionId(null);
      toggleNodeInOrder(`blk:${block.id}`, additive, block.id);
    } else {
      const { from, to } = resolveTransitionEndpoints(activeProject, blocks, hotels, block);
      const fromKey = from.blockId
        ? `blk:${from.blockId}`
        : from.hotelId
          ? `hotel:${from.hotelId}`
          : null;
      const toKey = to.blockId
        ? `blk:${to.blockId}`
        : to.hotelId
          ? `hotel:${to.hotelId}`
          : null;
      const endpointKeys = [fromKey, toKey].filter((k): k is string => Boolean(k));
      setActiveTransitionId(endpointKeys.length > 0 ? block.id : null);
      setTravelMode(block.travelMode);
      updateSelectedNodes(endpointKeys, block.id);
    }
  };

  const handleSelectHotel = (hotel: DayHotel, additive: boolean) => {
    setActiveTransitionId(null);
    if (!additive && !draftRef.current) {
      if (!previewVersion) setShowHistory(false);
      setEditorTarget({ type: 'hotel', id: hotel.id });
    }
    toggleNodeInOrder(`hotel:${hotel.id}`, additive);
  };

  const handleMoveBlock = (blockId: string, newStartUtc: number, newEndUtc: number) => {
    const blk = blocks.find((b) => b.id === blockId);
    if (!blk) return;
    void runAction(async () => {
      await updateBlockApi(projectId, blockId, {
        startUtc: newStartUtc,
        endUtc: newEndUtc,
        action: 'move_block',
      });
      setEditorTarget({ type: 'block', id: blockId });
      const s = utcMsToZonedParts(newStartUtc, session.displayTimezone);
      const e = utcMsToZonedParts(newEndUtc, session.displayTimezone);
      const rangeLabel =
        s.dateStr === e.dateStr
          ? `${s.dateStr} ${formatMinutes(s.minutes)}–${formatMinutes(e.minutes)}`
          : `${s.dateStr} ${formatMinutes(s.minutes)} → ${e.dateStr} ${formatMinutes(e.minutes)}`;
      showToast(`Moved "${blk.topic}" to ${rangeLabel}`);
    });
  };

  const handleResizeBlock = (blockId: string, newStartUtc: number, newEndUtc: number) => {
    const blk = blocks.find((b) => b.id === blockId);
    if (!blk) return;
    void runAction(async () => {
      await updateBlockApi(projectId, blockId, {
        startUtc: newStartUtc,
        endUtc: newEndUtc,
        action: 'resize_block',
      });
      setEditorTarget({ type: 'block', id: blockId });
      const s = utcMsToZonedParts(newStartUtc, session.displayTimezone);
      const e = utcMsToZonedParts(newEndUtc, session.displayTimezone);
      const rangeLabel =
        s.dateStr === e.dateStr
          ? `${formatMinutes(s.minutes)}–${formatMinutes(e.minutes)}`
          : `${s.dateStr} ${formatMinutes(s.minutes)} → ${e.dateStr} ${formatMinutes(e.minutes)}`;
      showToast(`Resized "${blk.topic}" to ${rangeLabel}`);
    });
  };

  const handleAddDay = () => {
    void runAction(async () => {
      const last = activeProject.dates[activeProject.dates.length - 1];
      const next = last ? addDaysIso(last, 1) : '2026-05-14';
      await updateProjectApi(activeProject.id, {
        dates: [...activeProject.dates, next],
      });
      showToast(`Added day ${next}`);
    });
  };

  const handleDeleteDate = (dateStr: string) => {
    const remaining = activeProject.dates.filter((d) => d !== dateStr);
    if (remaining.length === 0) return;
    void runAction(async () => {
      await updateProjectApi(activeProject.id, { dates: remaining });
      showToast(`Removed date ${dateStr}`);
    });
  };

  const handleCreateNewProject = () => {
    void runAction(async () => {
      const created = await createProjectApi({
        name: `Untitled Trip #${recentProjects.length + 1}`,
        description: 'Blank trip plan — add blocks or let your MCP agent design it.',
        homeTimezone: activeProject.homeTimezone,
        numDays: 3,
      });
      rememberProject({ id: created.id, name: created.name }, true);
      onNavigate(projectPath(created.id));
    });
  };

  const dispShort = getTimezoneShortName(session.displayTimezone, tripRefMs);

  const drawerMeta = (() => {
    if (editorTarget?.type === 'block') {
      const blk = blocks.find((b) => b.id === editorTarget.id);
      if (blk) {
        const s = utcMsToZonedParts(blk.startUtc, session.displayTimezone);
        const e = utcMsToZonedParts(blk.endUtc, session.displayTimezone);
        return {
          title: blk.kind === 'transition' ? 'Edit Transition Block' : 'Edit Activity Block',
          summary: `${blk.topic} (${formatMinutes(s.minutes)}–${formatMinutes(e.minutes)} ${dispShort})`,
          dotClass: blk.kind === 'transition' ? 'bg-indigo-500' : 'bg-blue-600',
          isAgent: blk.updatedBy === 'agent',
        };
      }
    }
    if (editorTarget?.type === 'new-block') {
      return {
        title: editorTarget.kind === 'transition' ? 'Add Transition Block' : 'Add Activity Block',
        summary: `${editorTarget.dateStr} ${formatMinutes(editorTarget.startMin)} ${dispShort}`,
        dotClass: editorTarget.kind === 'transition' ? 'bg-indigo-500' : 'bg-blue-600',
        isAgent: false,
      };
    }
    if (editorTarget?.type === 'hotel') {
      const htl = hotels.find((h) => h.id === editorTarget.id);
      if (htl) {
        return {
          title: htl.slot === 'end' ? 'Edit End Hotel' : 'Edit Start Hotel',
          summary: `${htl.name} (${htl.localDate})`,
          dotClass: 'bg-rose-500',
          isAgent: false,
        };
      }
    }
    if (editorTarget?.type === 'new-hotel') {
      return {
        title: editorTarget.slot === 'end' ? 'Add End Hotel' : 'Add Start Hotel',
        summary: editorTarget.localDate,
        dotClass: 'bg-rose-500',
        isAgent: false,
      };
    }
    return {
      title: 'Edit Activity Block',
      summary: 'Click a block, hotel, or time slot to edit',
      dotClass: 'bg-slate-400',
      isAgent: false,
    };
  })();

  return (
    <div className="min-h-screen md:h-screen md:overflow-hidden bg-white text-slate-900 flex flex-col">
      {/* Mobile-only slim bar: project name + unfold toggle for the tools below */}
      <div
        data-testid="mobile-bar"
        className="md:hidden sticky top-0 h-11 shrink-0 bg-white border-b border-slate-200 px-3 flex items-center gap-2 z-50"
      >
        <TripCanvasIcon className="w-6 h-6 shrink-0" />
        <span className="flex-1 min-w-0 truncate text-sm font-semibold text-slate-900">
          {previewVersion ? previewVersion.snapshot.project.name : activeProject.name}
        </span>
        <button
          type="button"
          data-testid="mobile-todos-toggle"
          aria-label="Todos"
          onClick={() => setShowTodos(true)}
          className="h-8 px-2 inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white text-slate-700 cursor-pointer text-xs font-medium"
        >
          <ListChecks className="w-4 h-4" />
          <span className="min-w-4 px-1 rounded-full text-[10px] font-bold leading-4 text-center border bg-amber-100 text-amber-700 border-amber-200">
            {openTodoCount}
          </span>
        </button>
        <button
          type="button"
          data-testid="mobile-tools-toggle"
          aria-expanded={mobileToolsOpen}
          aria-label={mobileToolsOpen ? 'Hide tools' : 'Show tools'}
          onClick={() => {
            setShowProjectMenu(false);
            setShowAddMenu(false);
            setShowMcpMenu(false);
            setShowHotelPolicyMenu(false);
            setMobileToolsOpen((v) => !v);
          }}
          className="w-8 h-8 inline-flex items-center justify-center rounded-md border border-slate-300 bg-white text-slate-700 cursor-pointer"
        >
          {mobileToolsOpen ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
        </button>
      </div>

      {/* Compact Laptop-Friendly Top Title Bar */}
      <header
        className={`h-11 shrink-0 bg-white border-b border-slate-200 px-3 flex items-center justify-between gap-2 z-50 ${
          mobileToolsOpen ? '' : 'max-md:hidden'
        }`}
      >
        <div className="flex items-center gap-2 min-w-0">
          <div className="max-md:hidden flex items-center gap-2 pr-2.5 border-r border-slate-200 shrink-0">
            <TripCanvasIcon className="w-6 h-6 shrink-0" />
            <span className="font-semibold text-sm tracking-tight text-slate-900">TripCanvas</span>
          </div>

          {/* Project Switcher & Compact Controls */}
          <div className="flex items-center gap-1.5 min-w-0">
            {/* Mobile: selector + New collapse into one project manager button */}
            <div className="relative md:hidden shrink-0" id="project-manager">
              <button
                type="button"
                data-testid="project-manager-btn"
                aria-label="Projects"
                aria-haspopup="menu"
                aria-expanded={showProjectMenu}
                onClick={() => setShowProjectMenu((v) => !v)}
                className="inline-flex items-center justify-center w-8 h-8 rounded-md bg-slate-50 text-slate-800 border border-slate-300 cursor-pointer"
              >
                <FolderOpen className="w-4 h-4" />
              </button>
              {showProjectMenu && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setShowProjectMenu(false)} />
                  <div
                    role="menu"
                    data-testid="project-manager-menu"
                    className="absolute left-0 top-full mt-1.5 w-64 max-w-[calc(100vw-24px)] bg-white border border-slate-200 rounded-xl shadow-xl py-1 z-50 text-xs"
                  >
                    <div className="px-3 py-1.5 font-semibold text-slate-900 truncate">
                      {activeProject.name}
                    </div>
                    {recentProjects
                      .filter((p) => p.id !== activeProject.id)
                      .map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setShowProjectMenu(false);
                            onNavigate(projectPath(p.id));
                          }}
                          className="w-full text-left px-3 py-2 truncate text-slate-700 hover:bg-slate-50 cursor-pointer bg-transparent border-0"
                        >
                          {p.name}
                        </button>
                      ))}
                    <div className="border-t border-slate-200 my-1" />
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowProjectMenu(false);
                        handleCreateNewProject();
                      }}
                      className="w-full flex items-center gap-2 text-left px-3 py-2 text-slate-900 font-medium hover:bg-slate-50 cursor-pointer bg-transparent border-0"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      New project
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowProjectMenu(false);
                        onNavigate('/');
                      }}
                      className="w-full text-left px-3 py-2 text-slate-700 hover:bg-slate-50 cursor-pointer bg-transparent border-0"
                    >
                      All projects…
                    </button>
                  </div>
                </>
              )}
            </div>
            <select
              aria-label="Project"
              value={activeProject.id}
              onChange={(e) => {
                const nextProjId = e.target.value;
                if (nextProjId === '__all__') {
                  onNavigate('/');
                } else if (nextProjId !== activeProject.id) {
                  onNavigate(projectPath(nextProjId));
                }
              }}
              className="max-md:hidden bg-slate-50 border border-slate-300 rounded-md px-2 py-1 text-xs font-medium text-slate-900 min-w-0 max-w-[120px] sm:max-w-[180px] truncate cursor-pointer"
            >
              {[
                { id: activeProject.id, name: activeProject.name },
                ...recentProjects.filter((p) => p.id !== activeProject.id),
              ].map((p) => (
                <option key={p.id} value={p.id}>
                  {p.id === activeProject.id ? activeProject.name : p.name}
                </option>
              ))}
              <option value="__all__">All projects…</option>
            </select>
            <button
              type="button"
              onClick={handleCreateNewProject}
              title="Create a new trip project"
              className="max-md:hidden inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium bg-slate-100 text-slate-800 border border-slate-300 hover:bg-slate-200 shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">New</span>
            </button>
            <button
              type="button"
              data-testid="project-settings-btn"
              onClick={() => {
                exitVersionPreview();
                setShowProjectSettings(true);
              }}
              title="Project settings overlay"
              className="inline-flex items-center gap-1 px-2 py-1 max-md:min-h-8 rounded-md text-xs font-medium bg-white text-slate-700 border border-slate-300 hover:border-blue-500 shrink-0 cursor-pointer"
            >
              <Settings className="w-3.5 h-3.5" />
              <span className="hidden md:inline">Settings</span>
            </button>
            <button
              type="button"
              data-testid="history-toggle-btn"
              onClick={() => {
                if (showHistory) {
                  setShowHistory(false);
                  exitVersionPreview();
                  setHistoryBlockFilter(null);
                } else {
                  setShowHistory(true);
                }
              }}
              title="View edit history overlay (Human & MCP Agent revisions)"
              className={`inline-flex items-center gap-1.5 px-2 py-1 max-md:min-h-8 rounded-md text-xs font-medium border shrink-0 cursor-pointer ${
                showHistory
                  ? 'bg-blue-600 text-white border-blue-600'
                  : 'bg-white text-slate-700 border-slate-300 hover:border-blue-500'
              }`}
            >
              <History className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">History</span>
              <span
                className={`px-1 py-0.5 rounded text-[10px] font-mono font-bold leading-none ${
                  showHistory ? 'bg-blue-500 text-white' : 'bg-slate-100 text-slate-700'
                }`}
              >
                v{snapshot.currentVersionNum}
              </span>
              {snapshot.latestVersionActor === 'agent' && !showHistory && (
                <span
                  title="Latest edit made by MCP Agent"
                  className="w-1.5 h-1.5 rounded-full bg-violet-500"
                />
              )}
            </button>
            <button
              type="button"
              data-testid="todos-toggle-btn"
              aria-pressed={showTodos}
              onClick={() => setShowTodos((v) => !v)}
              title="Project todo list"
              className={`inline-flex items-center gap-1.5 px-2 py-1 max-md:min-h-8 rounded-md text-xs font-medium border shrink-0 cursor-pointer ${
                showTodos
                  ? 'bg-blue-600 text-white border-blue-600'
                  : 'bg-white text-slate-700 border-slate-300 hover:border-blue-500'
              }`}
            >
              <ListChecks className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Todos</span>
              <span
                data-testid="todos-open-count"
                className={`min-w-4 px-1 rounded-full text-[10px] font-bold leading-4 text-center border ${
                  showTodos ? 'bg-white text-blue-700 border-white' : 'bg-amber-100 text-amber-700 border-amber-200'
                }`}
              >
                {openTodoCount}
              </span>
            </button>
          </div>
        </div>

        {/* Right: Folded MCP & Session Button pinned to right */}
        <div ref={mcpMenuRef} className="relative shrink-0 ml-auto">
          <button
            type="button"
            data-testid="mcp-menu-btn"
            aria-expanded={showMcpMenu}
            aria-haspopup="true"
            onClick={() => {
              setShowHotelPolicyMenu(false);
              setShowMcpMenu((v) => !v);
            }}
            title="Session ID & Connect MCP"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 max-md:min-h-8 rounded-md text-xs font-medium bg-slate-900 text-white hover:bg-slate-800 cursor-pointer shadow-xs"
          >
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${
                sseConnected ? 'bg-emerald-400' : 'bg-amber-400'
              }`}
              title={sseConnected ? 'Live SSE connected' : 'Reconnecting...'}
            />
            <Link2 className="w-3.5 h-3.5 text-slate-200 shrink-0" />
            <span className="max-md:hidden">MCP</span>
            <span className="hidden lg:inline text-slate-400 font-mono text-[11px]">·</span>
            <code className="hidden lg:inline font-mono text-[11px] text-slate-300 max-w-[92px] truncate">
              {sessionKey}
            </code>
            <ChevronDown
              className={`max-md:hidden w-3.5 h-3.5 text-slate-400 transition-transform ${
                showMcpMenu ? 'rotate-180' : ''
              }`}
            />
          </button>

          {showMcpMenu && (
            <div
              data-testid="mcp-menu-popover"
              className="absolute right-0 top-full mt-1.5 w-72 bg-white border border-slate-200 rounded-xl shadow-xl p-3 space-y-2.5 z-50"
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900">
                  {sseConnected ? (
                    <Wifi className="w-3.5 h-3.5 text-emerald-600" />
                  ) : (
                    <WifiOff className="w-3.5 h-3.5 text-amber-500" />
                  )}
                  <span>{sseConnected ? 'Session Connected' : 'Reconnecting…'}</span>
                </div>
                <span
                  className={`text-[11px] px-1.5 py-0.5 rounded font-medium border ${
                    sseConnected
                      ? 'text-emerald-700 bg-emerald-50 border-emerald-200'
                      : 'text-amber-700 bg-amber-50 border-amber-200'
                  }`}
                >
                  {sseConnected ? 'Live SSE' : 'Offline'}
                </span>
              </div>

              <div className="space-y-1">
                <div className="text-[11px] text-slate-500 font-medium">Session ID</div>
                <div className="flex items-center gap-1.5 bg-slate-50 border border-slate-200 rounded-lg px-2 py-1.5">
                  <code
                    data-testid="session-key-value"
                    className="flex-1 text-xs font-mono font-semibold text-slate-900 truncate"
                    title={sessionKey}
                  >
                    {sessionKey}
                  </code>
                  <button
                    type="button"
                    onClick={handleCopySession}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium bg-blue-600 text-white hover:bg-blue-700 cursor-pointer shrink-0"
                  >
                    {copiedSession ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                    {copiedSession ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>

              <button
                type="button"
                onClick={() => {
                  setShowMcpMenu(false);
                  setShowMcpModal(true);
                }}
                className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-900 text-white hover:bg-slate-800 cursor-pointer"
              >
                <Link2 className="w-3.5 h-3.5" />
                Connect MCP
              </button>
            </div>
          )}
        </div>
      </header>

      {/* Action Toolbar */}
      <div
        className={`shrink-0 px-3 py-1.5 bg-slate-50/70 border-b border-slate-200 flex items-center justify-between gap-2 overflow-x-auto ${
          mobileToolsOpen ? '' : 'max-md:hidden'
        }`}
      >
        <div className="flex items-center gap-1.5 shrink-0">
          {/* Split "add" button: Activity Block is the default; the menu holds the other ways to add. */}
          <div className="inline-flex items-stretch rounded-md overflow-hidden shadow-xs" data-testid="add-block-group">
            <button
              type="button"
              disabled={Boolean(previewVersion) || Boolean(draft)}
              onClick={() => {
                setShowAddMenu(false);
                setShowHistory(false);
                setEditorTarget({
                  type: 'new-block',
                  kind: 'activity',
                  dateStr: activeProject.dates[0] ?? '2026-05-14',
                  startMin: 540,
                });
                setEditorDrawerOpen(true);
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium whitespace-nowrap bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40 cursor-pointer border-0"
            >
              <Plus className="w-3.5 h-3.5" />
              Activity Block
            </button>
            <button
              type="button"
              data-testid="add-block-menu-btn"
              aria-label="More ways to add"
              aria-haspopup="menu"
              aria-expanded={showAddMenu}
              disabled={Boolean(previewVersion)}
              onClick={(e) => {
                const r = e.currentTarget.parentElement!.getBoundingClientRect();
                setAddMenuPos({ top: r.bottom + 4, left: r.left });
                setShowAddMenu((v) => !v);
              }}
              className={`relative inline-flex items-center px-1.5 py-1 text-white border-0 border-l border-white/30 disabled:opacity-40 cursor-pointer ${
                finderOpen ? 'bg-violet-600 hover:bg-violet-700' : 'bg-blue-600 hover:bg-blue-700'
              }`}
            >
              <ChevronDown className="w-3.5 h-3.5" />
            </button>
          </div>

          {showAddMenu && addMenuPos && (
            <div
              ref={addMenuRef}
              role="menu"
              data-testid="add-block-menu"
              style={{ position: 'fixed', top: addMenuPos.top, left: addMenuPos.left, zIndex: 80 }}
              className="w-64 rounded-lg border border-slate-200 bg-white shadow-xl py-1 text-xs"
            >
              <button
                type="button"
                role="menuitem"
                data-testid="add-transition-btn"
                disabled={Boolean(previewVersion) || Boolean(draft)}
                onClick={() => {
                  setShowAddMenu(false);
                  setShowHistory(false);
                  setEditorTarget({
                    type: 'new-block',
                    kind: 'transition',
                    dateStr: activeProject.dates[0] ?? '2026-05-14',
                    startMin: 660,
                  });
                  setEditorDrawerOpen(true);
                }}
                className="w-full flex items-start gap-2 px-3 py-2 text-left hover:bg-indigo-50 disabled:opacity-40 cursor-pointer bg-transparent border-0"
              >
                <Route className="w-4 h-4 mt-0.5 text-indigo-600 shrink-0" />
                <span>
                  <span className="block font-semibold text-slate-900">Transition Block</span>
                  <span className="block text-slate-500">Travel between two stops</span>
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="find-by-location-btn"
                disabled={Boolean(previewVersion)}
                onClick={() => {
                  setShowAddMenu(false);
                  if (finderOpen) {
                    setFinderOpen(false);
                    setDraft(null);
                    setFinderFit(null);
                    setCandidate((c) => (c && c.source === 'finder' ? null : c));
                  } else {
                    setFinderOpen(true);
                  }
                }}
                className="w-full flex items-start gap-2 px-3 py-2 text-left hover:bg-violet-50 disabled:opacity-40 cursor-pointer bg-transparent border-0"
              >
                <MapPinned className="w-4 h-4 mt-0.5 text-violet-600 shrink-0" />
                <span>
                  <span className="block font-semibold text-slate-900">
                    {finderOpen ? 'Close Find by Location' : 'Find by Location'}
                  </span>
                  <span className="block text-slate-500">Start from a place, see which day fits</span>
                </span>
              </button>
            </div>
          )}

          <button
            type="button"
            disabled={Boolean(previewVersion) || Boolean(draft)}
            onClick={handleAddDay}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium bg-white text-slate-700 border border-slate-300 hover:border-blue-500 disabled:opacity-40 cursor-pointer"
          >
            <CalendarPlus className="w-3.5 h-3.5" />
            Add Day
          </button>

          <span className="h-4 w-px bg-slate-300 mx-0.5" />

          <div className="inline-flex items-center rounded-md border border-slate-300 bg-white overflow-hidden">
            <button
              type="button"
              data-testid="undo-btn"
              disabled={!undoUi.canUndo || undoUi.busy || Boolean(previewVersion) || Boolean(draft)}
              onClick={() => void handleUndo()}
              title="Undo (Cmd/Ctrl+Z)"
              aria-label="Undo"
              className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 hover:text-blue-700 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer border-r border-slate-200"
            >
              <Undo2 className="w-3.5 h-3.5" />
              <span className="hidden lg:inline">Undo</span>
            </button>
            <button
              type="button"
              data-testid="redo-btn"
              disabled={!undoUi.canRedo || undoUi.busy || Boolean(previewVersion) || Boolean(draft)}
              onClick={() => void handleRedo()}
              title="Redo (Cmd/Ctrl+Shift+Z)"
              aria-label="Redo"
              className="inline-flex items-center px-1.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 hover:text-blue-700 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
            >
              <Redo2 className="w-3.5 h-3.5" />
            </button>
          </div>

          <span className="h-4 w-px bg-slate-300 mx-0.5" />

          <button
            type="button"
            onClick={() => setMultiSelectMode((v) => !v)}
            className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium border cursor-pointer ${
              multiSelectMode
                ? 'bg-emerald-600 text-white border-emerald-600'
                : 'bg-white text-slate-700 border-slate-300 hover:border-emerald-500'
            }`}
          >
            <Layers className="w-3.5 h-3.5" />
            Multi-Select Order: {multiSelectMode ? 'ON' : 'OFF'}
          </button>

          {session.displayTimezone !== activeProject.homeTimezone && (
            <span className="text-xs px-2 py-0.5 rounded bg-blue-50 text-blue-700 border border-blue-200 font-medium">
              Viewing in {dispShort} ({tzDiffHours >= 0 ? `+${tzDiffHours}` : tzDiffHours}h vs Home{' '}
              {getTimezoneShortName(activeProject.homeTimezone, tripRefMs)})
            </span>
          )}
        </div>

        <div className="text-xs text-slate-500 hidden xl:block truncate">
          Shift/Cmd+Click blocks to build ordered map route
        </div>
      </div>

      {/* Edge-to-Edge Full-Window Workspace (Zero outer gaps, 1px hairline divider) */}
      <main
        ref={splitContainerRef}
        style={{ '--left-pane-pct': `${leftPct}%` } as React.CSSProperties}
        className={`flex-1 min-h-0 flex flex-col md:flex-row items-stretch p-0 m-0 md:overflow-hidden bg-white ${
          isDraggingSplit || isDraggingDrawer ? 'select-none' : ''
        }`}
      >
        {/* LEFT PANE: Edge-to-edge Schedule Grid + Foldable Bottom Overlay Editor */}
        <section
          ref={schedulePaneRef}
          className={`w-full md:w-[var(--left-pane-pct)] lg:max-w-[calc(100%-261px)] md:shrink-0 min-w-0 bg-white flex flex-col h-[68dvh] min-h-[480px] md:min-h-0 md:h-full overflow-hidden relative ${
            isDraggingSplit ? 'pointer-events-none' : ''
          }`}
        >
          {/* Schedule Title Bar (Hosts Timezone Dropdown, Hotel Policy Gear Icon, Compact +/- Zoom) */}
          <div
            className={`shrink-0 px-3 py-1.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 bg-white z-40 ${
              mobileToolsOpen ? '' : 'max-md:hidden'
            }`}
          >
            <div className="min-w-0 flex items-center gap-2">
              <h2 className="text-sm font-semibold text-slate-900 truncate">
                {previewVersion ? previewVersion.snapshot.project.name : activeProject.name}
              </h2>
              <span className="text-[11px] px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 text-slate-600 shrink-0 font-medium">
                Home:{' '}
                {getTimezoneShortName(
                  previewVersion
                    ? previewVersion.snapshot.project.homeTimezone
                    : activeProject.homeTimezone,
                  tripRefMs
                )}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
              {/* Timezone Dropdown + Hotel Policy Gear Icon */}
              <div
                ref={hotelPolicyMenuRef}
                className="relative flex items-center gap-1 bg-slate-50 border border-slate-300 rounded-md px-2 py-0.5"
              >
                <Globe className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                <select
                  aria-label="Display Timezone"
                  value={session.displayTimezone}
                  onChange={(e) => {
                    const nextTz = e.target.value;
                    void runAction(async () => {
                      await patchSessionState(projectId, { displayTimezone: nextTz });
                      showToast(`Viewing in ${nextTz}`);
                    });
                  }}
                  className="bg-transparent text-xs font-semibold text-slate-900 focus:outline-none cursor-pointer max-w-[125px] sm:max-w-[140px]"
                >
                  {tzOptions.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </select>
                <span className="h-3.5 w-px bg-slate-300 mx-0.5" />
                <button
                  type="button"
                  data-testid="hotel-policy-gear-btn"
                  aria-label="Hotel timezone policy settings"
                  aria-haspopup="true"
                  aria-expanded={showHotelPolicyMenu}
                  onClick={() => {
                    setShowMcpMenu(false);
                    setShowHotelPolicyMenu((v) => !v);
                  }}
                  title={
                    session.hotelTzPolicy === 'follow-tz'
                      ? 'Hotel timezone policy: Shift with TZ'
                      : 'Hotel timezone policy: Pin to Dest Date'
                  }
                  className="p-0.5 rounded text-slate-600 hover:text-blue-600 hover:bg-white cursor-pointer flex items-center justify-center"
                >
                  <Settings className="w-3.5 h-3.5" />
                </button>

                {showHotelPolicyMenu && (
                  <div
                    data-testid="hotel-policy-popover"
                    className="absolute right-0 top-full mt-1.5 w-60 max-w-[calc(100vw-24px)] bg-white border border-slate-200 rounded-xl shadow-xl p-2 space-y-1.5 z-50"
                  >
                    <div className="text-[11px] font-semibold text-slate-900 px-1">
                      Hotel Timezone Policy
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setShowHotelPolicyMenu(false);
                        void runAction(async () => {
                          await patchSessionState(projectId, { hotelTzPolicy: 'follow-tz' });
                          showToast('Timed hotels shift with timezone');
                        });
                      }}
                      className={`w-full text-left px-2 py-1.5 rounded-lg text-xs border cursor-pointer ${
                        session.hotelTzPolicy === 'follow-tz'
                          ? 'border-blue-500 bg-blue-50 text-blue-900'
                          : 'border-slate-200 bg-white text-slate-800 hover:bg-slate-50'
                      }`}
                    >
                      <div className="font-semibold flex items-center justify-between">
                        <span>Shift with TZ</span>
                        {session.hotelTzPolicy === 'follow-tz' && (
                          <Check className="w-3.5 h-3.5 text-blue-600" />
                        )}
                      </div>
                      <div className="text-[11px] text-slate-500 mt-0.5">
                        Timed hotels follow display timezone
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowHotelPolicyMenu(false);
                        void runAction(async () => {
                          await patchSessionState(projectId, { hotelTzPolicy: 'pin-local' });
                          showToast('Hotels pinned to destination date');
                        });
                      }}
                      className={`w-full text-left px-2 py-1.5 rounded-lg text-xs border cursor-pointer ${
                        session.hotelTzPolicy === 'pin-local'
                          ? 'border-blue-500 bg-blue-50 text-blue-900'
                          : 'border-slate-200 bg-white text-slate-800 hover:bg-slate-50'
                      }`}
                    >
                      <div className="font-semibold flex items-center justify-between">
                        <span>Pin to Dest Date</span>
                        {session.hotelTzPolicy === 'pin-local' && (
                          <Check className="w-3.5 h-3.5 text-blue-600" />
                        )}
                      </div>
                      <div className="text-[11px] text-slate-500 mt-0.5">
                        Keep hotels locked to local trip date
                      </div>
                    </button>
                  </div>
                )}
              </div>

              {/* Compact Zoom Control: -, %, + only */}
              <div
                data-testid="schedule-zoom-controls"
                className="inline-flex items-center bg-slate-50 border border-slate-200 rounded-md p-0.5"
                title="Vertical schedule zoom (Ctrl/Cmd + Scroll, click % to reset)"
              >
                <button
                  type="button"
                  data-testid="zoom-out-btn"
                  aria-label="Zoom out schedule vertically"
                  onClick={() => setAndPersistZoomPct(scheduleZoomPct - 15)}
                  className="w-5 h-5 rounded bg-white border border-slate-200 hover:border-blue-500 text-xs font-bold text-slate-700 flex items-center justify-center cursor-pointer leading-none"
                >
                  −
                </button>
                <button
                  type="button"
                  data-testid="zoom-pct-label"
                  onClick={() => setAndPersistZoomPct(90)}
                  title="Click to reset zoom to 90%"
                  className="px-1.5 text-[11px] font-mono font-semibold text-slate-700 hover:text-blue-600 tabular-nums cursor-pointer"
                >
                  {scheduleZoomPct}%
                </button>
                <button
                  type="button"
                  data-testid="zoom-in-btn"
                  aria-label="Zoom in schedule vertically"
                  onClick={() => setAndPersistZoomPct(scheduleZoomPct + 15)}
                  className="w-5 h-5 rounded bg-white border border-slate-200 hover:border-blue-500 text-xs font-bold text-slate-700 flex items-center justify-center cursor-pointer leading-none"
                >
                  +
                </button>
              </div>

              <div className="text-[11px] text-slate-500 hidden 2xl:block tabular-nums">
                {(previewVersion ? previewVersion.snapshot.blocks : blocks).length} blocks ·{' '}
                {(previewVersion ? previewVersion.snapshot.project.dates : activeProject.dates).length}{' '}
                days
              </div>
            </div>
          </div>

          {/* Historical Version Preview Banner */}
          {previewVersion && (
            <div
              data-testid="history-preview-banner"
              className="px-3.5 py-2 border-b border-blue-200 bg-blue-50 flex flex-wrap items-center justify-between gap-2 text-xs"
            >
              <div className="flex flex-wrap items-center gap-2 text-blue-950">
                <Eye className="w-4 h-4 text-blue-600 shrink-0" />
                <span className="font-semibold">
                  Previewing v{previewVersion.versionNum}
                </span>
                <span
                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded font-semibold text-[11px] ${
                    previewVersion.actor === 'agent'
                      ? 'bg-violet-100 text-violet-800'
                      : 'bg-sky-100 text-sky-800'
                  }`}
                >
                  {previewVersion.actor === 'agent' ? (
                    <Bot className="w-3 h-3" />
                  ) : (
                    <User className="w-3 h-3" />
                  )}
                  {previewVersion.actor === 'agent' ? 'MCP Agent' : 'Human'}
                </span>
                <span className="text-blue-800/90 truncate max-w-[300px]">
                  {previewVersion.summary}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setShowPreviewDiff((v) => !v)}
                  className={`px-2 py-1 rounded-md text-xs font-medium border cursor-pointer ${
                    showPreviewDiff
                      ? 'bg-amber-100 text-amber-900 border-amber-300'
                      : 'bg-white text-slate-700 border-slate-300'
                  }`}
                >
                  Diff Overlay: {showPreviewDiff ? 'ON' : 'OFF'}
                </button>
                {previewVersion.versionNum !== snapshot.currentVersionNum && (
                  <button
                    type="button"
                    onClick={() => {
                      void runAction(async () => {
                        const res = await restoreVersionApi(activeProject.id,
                          previewVersion.id
                        );
                        exitVersionPreview();
                        setEditorTarget(null);
                        showToast(
                          `Restored v${previewVersion.versionNum} as new v${res.newVersion.versionNum}`
                        );
                      });
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-blue-600 text-white font-medium hover:bg-blue-700 cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                    Restore v{previewVersion.versionNum}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    void runAction(async () => {
                      const branched = await branchVersionApi(activeProject.id,
                        previewVersion.id
                      );
                      rememberProject({ id: branched.id, name: branched.name }, true);
                      onNavigate(projectPath(branched.id));
                    });
                  }}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-white border border-slate-300 text-slate-700 font-medium hover:border-blue-500 cursor-pointer"
                >
                  <GitBranch className="w-3 h-3" />
                  Branch
                </button>
                <button
                  type="button"
                  onClick={exitVersionPreview}
                  className="px-2 py-1 rounded-md bg-white border border-slate-300 text-slate-700 font-medium hover:bg-slate-100 cursor-pointer"
                >
                  Exit Preview
                </button>
              </div>
            </div>
          )}

          {/* Schedule Grid + Dedicated Floating Slide-Over Version History Overlay (anchored below title & preview banners) */}
          <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden">
            <ScheduleGrid
              project={
                previewVersion
                  ? { ...activeProject, ...previewVersion.snapshot.project }
                  : activeProject
              }
              blocks={
                previewVersion
                  ? previewVersion.snapshot.blocks
                  : draftBlock
                    ? [...blocks, draftBlock]
                    : blocks
              }
              hotels={previewVersion ? previewVersion.snapshot.hotels : hotels}
              todoCounts={previewVersion ? undefined : todoCounts}
              displayTimezone={session.displayTimezone}
              hotelTzPolicy={session.hotelTzPolicy}
              locked={Boolean(draft)}
              draftBlockId={draftBlock ? DRAFT_BLOCK_ID : null}
              selectedNodes={previewVersion ? [] : session.selectedNodes}
              editorTarget={previewVersion ? null : editorTarget}
              multiSelectMode={multiSelectMode}
              zoomPct={scheduleZoomPct}
              onChangeZoomPct={setAndPersistZoomPct}
              readOnly={Boolean(previewVersion)}
              previewDiff={previewVersion && showPreviewDiff ? previewVersion.diff : null}
              onSelectBlock={handleSelectBlock}
              onDoubleClickBlock={(blk) => {
                exitVersionPreview();
                setShowHistory(false);
                setEditorTarget({ type: 'block', id: blk.id });
                setEditorDrawerOpen(true);
              }}
              onSelectHotel={handleSelectHotel}
              onDoubleClickHotel={(htl) => {
                if (draftRef.current) return;
                exitVersionPreview();
                setShowHistory(false);
                setEditorTarget({ type: 'hotel', id: htl.id });
                setEditorDrawerOpen(true);
              }}
              onAddHotelClick={(slot: HotelSlot, localDate: string) => {
                if (draftRef.current) return;
                setShowHistory(false);
                setEditorTarget({ type: 'new-hotel', slot, localDate });
                setEditorDrawerOpen(true);
              }}
              onEmptySlotClick={(dateStr, hour) => {
                setShowHistory(false);
                setEditorTarget({
                  type: 'new-block',
                  kind: 'activity',
                  dateStr,
                  startMin: hour * 60,
                });
                setEditorDrawerOpen(true);
              }}
              onMoveBlock={handleMoveBlock}
              onResizeBlock={handleResizeBlock}
              onDeleteBlock={(id) => {
                void runAction(async () => {
                  await deleteBlockApi(projectId, id);
                  if (editorTarget?.type === 'block' && editorTarget.id === id) {
                    setEditorTarget(null);
                  }
                  if (activeTransitionId === id) {
                    setActiveTransitionId(null);
                  }
                  showToast('Block deleted');
                });
              }}
              onDeleteDate={handleDeleteDate}
            />

            {/* Dedicated Floating Slide-Over Version History Overlay (never overlaps preview banner actions) */}
            <div
              data-testid="history-overlay"
              aria-hidden={!showHistory}
              inert={!showHistory}
              className={`history-overlay-sheet absolute top-2.5 right-2.5 bottom-2.5 w-[360px] max-w-[calc(100%-20px)] z-35 bg-white/98 backdrop-blur-xs border border-slate-300 rounded-xl shadow-2xl flex flex-col overflow-hidden ${
                showHistory
                  ? 'translate-x-0 opacity-100 pointer-events-auto'
                  : 'translate-x-[calc(100%+24px)] opacity-0 pointer-events-none'
              }`}
            >
            <div className="shrink-0 px-3 py-2 border-b border-slate-200 bg-slate-50/95 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                <History className="w-3.5 h-3.5 text-violet-600 shrink-0" />
                <span className="text-xs font-semibold text-slate-900 truncate">
                  Version &amp; Edit History
                </span>
                <span className="px-1.5 py-0.5 rounded bg-slate-200/80 text-slate-700 font-mono text-[10px] font-bold shrink-0">
                  v{snapshot.currentVersionNum}
                </span>
              </div>
              <button
                type="button"
                aria-label="Close history overlay"
                onClick={() => {
                  setShowHistory(false);
                  exitVersionPreview();
                  setHistoryBlockFilter(null);
                }}
                className="w-6 h-6 rounded-md text-slate-400 hover:text-slate-700 hover:bg-slate-200/70 flex items-center justify-center cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto bg-white">
              <HistoryPanel
                embedded
                versions={versions}
                loading={loadingVersions}
                filter={historyFilter}
                blockFilter={historyBlockFilter}
                previewVersion={previewVersion}
                currentVersionNum={snapshot.currentVersionNum}
                onChangeFilter={setHistoryFilter}
                onClearBlockFilter={() => setHistoryBlockFilter(null)}
                onSelectVersion={handleSelectVersionPreview}
                onExitPreview={exitVersionPreview}
                onSaveCheckpoint={async (checkpointName, versionId) => {
                  await runAction(async () => {
                    const saved = await saveCheckpointApi(activeProject.id, {
                      checkpointName,
                      versionId,
                    });
                    await refreshVersions();
                    if (previewVersion && previewVersion.id === saved.id) {
                      setPreviewVersion({
                        ...previewVersion,
                        checkpointName: saved.checkpointName,
                      });
                    }
                    showToast(
                      saved.checkpointName
                        ? `Saved checkpoint "${saved.checkpointName}" on v${saved.versionNum}`
                        : `Cleared checkpoint on v${saved.versionNum}`
                    );
                  });
                }}
                onRestoreVersion={async (versionId) => {
                  await runAction(async () => {
                    const res = await restoreVersionApi(activeProject.id,
                      versionId
                    );
                    exitVersionPreview();
                    setEditorTarget(null);
                    await refreshVersions();
                    showToast(
                      `Restored v${res.restoredVersion.versionNum} as new v${res.newVersion.versionNum}`
                    );
                  });
                }}
                onBranchVersion={async (versionId) => {
                  await runAction(async () => {
                    const branched = await branchVersionApi(activeProject.id,
                      versionId
                    );
                    rememberProject({ id: branched.id, name: branched.name }, true);
                    onNavigate(projectPath(branched.id));
                  });
                }}
                onClose={() => {
                  setShowHistory(false);
                  exitVersionPreview();
                  setHistoryBlockFilter(null);
                }}
              />
            </div>
          </div>
          </div>

          {/* Project todo list: slide-over on desktop, bottom sheet (slides up) on phones */}
          <div className="todo-backdrop" data-open={showTodos} aria-hidden="true" onClick={() => setShowTodos(false)} />
          <div
            data-testid="todos-overlay"
            data-open={showTodos}
            aria-hidden={!showTodos}
            inert={!showTodos}
            className="todo-overlay-sheet bg-white/98 backdrop-blur-xs border border-slate-300 rounded-xl shadow-2xl flex flex-col overflow-hidden"
          >
            <TodoPanel
              todos={todos}
              blocks={blocks}
              displayTimezone={session.displayTimezone}
              actions={todoActions}
              focusedBlockId={editorTarget?.type === 'block' ? editorTarget.id : null}
              onOpenBlock={(blockId) => {
                const blk = blocks.find((b) => b.id === blockId);
                if (!blk) return;
                handleSelectBlock(blk, false);
                setEditorDrawerOpen(true);
                if (window.matchMedia('(max-width: 767px)').matches) setShowTodos(false);
              }}
              onClose={() => setShowTodos(false)}
            />
          </div>

          {/* Reserved 36px bottom strip so schedule scrollbars are never covered by the folded editor sheet */}
          <div className="shrink-0 h-9" aria-hidden="true" />

          {/* Animated GPU-Composited Bottom Editor Overlay Sheet */}
          <div
            ref={editorOverlayRef}
            data-testid="editor-overlay"
            style={{
              height: `${drawerHeight}px`,
              maxHeight: '85%',
              transform: editorDrawerOpen ? 'translateY(0)' : 'translateY(calc(100% - 36px))',
            }}
            className={`editor-drawer-shell editor-sheet-animated ${
              isDraggingDrawer ? 'editor-sheet-dragging' : ''
            } absolute inset-x-0 bottom-0 z-30 bg-white border-t border-slate-300 flex flex-col ${
              editorDrawerOpen
                ? 'shadow-[0_-10px_30px_rgba(15,23,42,0.16)]'
                : 'shadow-[0_-2px_8px_rgba(15,23,42,0.05)]'
            }`}
          >
            {/* Top-Edge Vertical Resize Handle (active when expanded) */}
            {editorDrawerOpen && (
              <div
                role="separator"
                tabIndex={0}
                aria-orientation="horizontal"
                aria-label="Resize editor overlay height"
                aria-valuemin={180}
                aria-valuemax={getMaxDrawerHeight()}
                aria-valuenow={Math.round(clampDrawerHeight(drawerHeight))}
                data-testid="editor-overlay-resizer"
                title="Drag vertically to resize editor height"
                onPointerDown={(e) => {
                  if (e.button !== 0) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const renderedH =
                    editorOverlayRef.current?.getBoundingClientRect().height ??
                    clampDrawerHeight(drawerHeight);
                  const startH = clampDrawerHeight(renderedH);
                  latestDrawerHeightRef.current = startH;
                  drawerDragStartRef.current = { y: e.clientY, h: startH };
                  isDraggingDrawerRef.current = true;
                  setDrawerHeight(startH);
                  setIsDraggingDrawer(true);
                  e.currentTarget.setPointerCapture(e.pointerId);
                }}
                onPointerMove={(e) => {
                  if (!isDraggingDrawerRef.current || !drawerDragStartRef.current) return;
                  const deltaY = drawerDragStartRef.current.y - e.clientY;
                  const nextH = clampDrawerHeight(drawerDragStartRef.current.h + deltaY);
                  latestDrawerHeightRef.current = nextH;
                  setDrawerHeight(nextH);
                }}
                onPointerUp={(e) => {
                  if (!isDraggingDrawerRef.current) return;
                  const finalH = latestDrawerHeightRef.current;
                  isDraggingDrawerRef.current = false;
                  drawerDragStartRef.current = null;
                  setIsDraggingDrawer(false);
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
                  setAndPersistDrawerHeight(finalH);
                }}
                onLostPointerCapture={() => {
                  if (!isDraggingDrawerRef.current) return;
                  const finalH = latestDrawerHeightRef.current;
                  isDraggingDrawerRef.current = false;
                  drawerDragStartRef.current = null;
                  setIsDraggingDrawer(false);
                  setAndPersistDrawerHeight(finalH);
                }}
                onPointerCancel={() => {
                  isDraggingDrawerRef.current = false;
                  drawerDragStartRef.current = null;
                  setIsDraggingDrawer(false);
                }}
                onKeyDown={(e) => {
                  const baseH = clampDrawerHeight(drawerHeight);
                  if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setAndPersistDrawerHeight(baseH + 28);
                  } else if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setAndPersistDrawerHeight(baseH - 28);
                  }
                }}
                className="absolute -top-1 inset-x-0 h-2.5 cursor-row-resize z-20 focus:outline-none"
              />
            )}

            {/* Compact 36px Dock / Overlay Header Bar with Centered Visual Pill & Small Rotating Chevron */}
            <button
              type="button"
              aria-expanded={editorDrawerOpen}
              data-testid="editor-dock-bar"
              onClick={() => setEditorDrawerOpen((v) => !v)}
              title={editorDrawerOpen ? 'Fold editor panel down' : 'Expand editor panel'}
              className="group relative h-9 w-full shrink-0 px-3 border-b border-slate-200 bg-slate-50/95 hover:bg-slate-100/90 transition-colors flex items-center justify-between gap-2 cursor-pointer select-none text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500"
            >
              {/* Centered subtle pill visual hint */}
              <span
                aria-hidden="true"
                className="pointer-events-none absolute top-1 left-1/2 -translate-x-1/2 w-7 group-hover:w-10 h-[3px] rounded-full bg-slate-300 group-hover:bg-blue-500 transition-all duration-200"
              />

              <span className="flex items-center gap-2 min-w-0">
                <span className={`w-2 h-2 rounded-full shrink-0 ${drawerMeta.dotClass}`} />
                <span className="text-xs font-semibold text-slate-900 shrink-0">
                  {drawerMeta.title}
                </span>
                <span className="text-slate-300 shrink-0">·</span>
                <span className="text-xs text-slate-600 truncate">{drawerMeta.summary}</span>
                {drawerMeta.isAgent && (
                  <span className="hidden sm:inline-flex text-[10px] px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 font-semibold shrink-0">
                    MCP
                  </span>
                )}
              </span>

              <span
                data-testid="editor-fold-btn"
                aria-hidden="true"
                className="w-[22px] h-[22px] rounded-md bg-white border border-slate-200 text-slate-500 group-hover:border-blue-500 group-hover:text-blue-600 group-hover:bg-blue-50 flex items-center justify-center shrink-0 transition-colors"
              >
                <ChevronUp
                  className={`w-3.5 h-3.5 transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                    editorDrawerOpen ? 'rotate-180' : 'rotate-0'
                  }`}
                />
              </span>
            </button>

            {/* Scrollable Overlay Body (Smooth fade + subtle lift on open; inert when folded so focus & shortcuts stay clean) */}
            <div
              aria-hidden={!editorDrawerOpen}
              inert={!editorDrawerOpen}
              className={`editor-sheet-body flex-1 min-h-0 overflow-y-auto bg-white ${
                editorDrawerOpen
                  ? 'opacity-100 translate-y-0 pointer-events-auto'
                  : 'opacity-0 translate-y-2 pointer-events-none'
              }`}
            >
              <EditPanel
                embedded
                project={activeProject}
                blocks={blocks}
                hotels={hotels}
                displayTimezone={session.displayTimezone}
                tripRefMs={tripRefMs}
                selectedNodes={session.selectedNodes}
                target={editorTarget}
                onChangeTarget={setEditorTarget}
                todos={todos}
                todoActions={todoActions}
                onOpenTodos={() => setShowTodos(true)}
                onOpenBlockHistory={(blk) => {
                  setHistoryFilter('all');
                  setHistoryBlockFilter({ id: blk.id, topic: blk.topic });
                  setShowHistory(true);
                }}
                onCreateBlock={async (input) => {
                  await runAction(async () => {
                    const created = await createBlockApi(activeProject.id, input);
                    setEditorTarget({ type: 'block', id: created.id });
                    setCandidate(null);
                    setActiveTransitionId(null);
                    if (created.kind === 'activity') {
                      await patchSessionState(projectId, {
                        selectedNodes: [...session.selectedNodes, `blk:${created.id}`],
                        activeBlockId: created.id,
                      });
                    } else {
                      await patchSessionState(projectId, { activeBlockId: created.id });
                    }
                    showToast(
                      created.kind === 'transition' ? 'Transition added' : 'Activity added'
                    );
                  });
                }}
                onUpdateBlock={async (blockId, patch) => {
                  await runAction(async () => {
                    await updateBlockApi(projectId, blockId, patch);
                    showToast('Saved changes');
                  });
                }}
                onDeleteBlock={async (blockId) => {
                  await runAction(async () => {
                    await deleteBlockApi(projectId, blockId);
                    setEditorTarget(null);
                    if (activeTransitionId === blockId) {
                      setActiveTransitionId(null);
                    }
                    showToast('Block deleted');
                  });
                }}
                onSaveHotel={async (input, applyToAllDays) => {
                  await runAction(async () => {
                    if (applyToAllDays) {
                      for (const d of activeProject.dates) {
                        await upsertHotelApi(activeProject.id, {
                          ...input,
                          localDate: d,
                        });
                      }
                      showToast(`Applied ${input.name} to all ${activeProject.dates.length} days`);
                    } else {
                      const saved = await upsertHotelApi(activeProject.id, input);
                      setEditorTarget({ type: 'hotel', id: saved.id });
                      showToast(`Saved ${input.slot} hotel: ${saved.name}`);
                    }
                  });
                }}
                onDeleteHotel={async (hotelId) => {
                  await runAction(async () => {
                    await deleteHotelApi(projectId, hotelId);
                    setEditorTarget(null);
                    showToast('Hotel removed');
                  });
                }}
                onToggleMapNode={(nodeKey) => toggleNodeInOrder(nodeKey, true)}
                onCandidate={setCandidate}
              />
            </div>
          </div>

          {finderOpen && !previewVersion && (
            <PlaceFinder
              project={activeProject}
              blocks={blocks}
              hotels={hotels}
              displayTimezone={session.displayTimezone}
              candidate={candidate}
              draft={draft}
              focusedDate={
                finderFit && finderFit.nodeKeys.join('|') === session.selectedNodes.join('|')
                  ? finderFit.dateStr
                  : null
              }
              onCandidate={setCandidate}
              onFocusDay={(fit) => {
                setFinderFit(fit);
                setActiveTransitionId(null);
                if (fit) updateSelectedNodes(fit.nodeKeys);
              }}
              onDraft={(fit, cand) => {
                setEditorTarget(null);
                setActiveTransitionId(null);
                setFinderFit(fit);
                updateSelectedNodes(fit.nodeKeys);
                setDraft({
                  fit,
                  label: cand.label,
                  address: cand.address,
                  lat: cand.lat,
                  lng: cand.lng,
                  startUtc: fit.suggestStartUtc,
                  endUtc: fit.suggestEndUtc,
                });
              }}
              onNudgeDraft={(deltaMin) =>
                setDraft((d) =>
                  d
                    ? {
                        ...d,
                        startUtc: d.startUtc + deltaMin * 60000,
                        endUtc: d.endUtc + deltaMin * 60000,
                      }
                    : d
                )
              }
              onResizeDraft={(deltaMin) =>
                setDraft((d) =>
                  d && d.endUtc + deltaMin * 60000 >= d.startUtc + 15 * 60000
                    ? { ...d, endUtc: d.endUtc + deltaMin * 60000 }
                    : d
                )
              }
              onRevert={() => {
                // Back to the search state: candidate, query and results stay as they were.
                setDraft(null);
                showToast('Draft reverted');
              }}
              onKeep={async () => {
                const d = draftRef.current;
                if (!d) return;
                await runAction(
                  async () => {
                    const created = await createBlockApi(activeProject.id, {
                      kind: 'activity',
                      startUtc: d.startUtc,
                      endUtc: d.endUtc,
                      topic: d.label,
                      location: d.label,
                      address: d.address,
                      lat: d.lat,
                      lng: d.lng,
                      category: 'other',
                    });
                    setDraft(null);
                    setFinderFit(null);
                    setCandidate(null);
                    setEditorTarget({ type: 'block', id: created.id });
                    showToast(`Saved "${d.label}" to ${d.fit.dateStr}`);
                  },
                  { allowDuringDraft: true }
                );
              }}
              onClose={() => {
                setDraft(null);
                setFinderOpen(false);
                setFinderFit(null);
                setCandidate((c) => (c && c.source === 'finder' ? null : c));
              }}
            />
          )}
        </section>

        {/* 1PX DRAGGABLE HAIRLINE DIVIDER */}
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="Resize schedule and map regions horizontally"
          aria-valuemin={20}
          aria-valuemax={78}
          aria-valuenow={Math.round(leftPct)}
          data-testid="split-resizer"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            latestLeftPctRef.current = leftPct;
            isDraggingSplitRef.current = true;
            setIsDraggingSplit(true);
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            if (!isDraggingSplitRef.current) return;
            const container = splitContainerRef.current;
            if (!container) return;
            const rect = container.getBoundingClientRect();
            const rawPct = ((e.clientX - rect.left) / rect.width) * 100;
            const clamped = clampLeftPct(rawPct, rect.width);
            latestLeftPctRef.current = clamped;
            setLeftPct(clamped);
          }}
          onPointerUp={(e) => {
            if (!isDraggingSplitRef.current) return;
            const finalPct = latestLeftPctRef.current;
            isDraggingSplitRef.current = false;
            setIsDraggingSplit(false);
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
            setAndPersistLeftPct(finalPct);
          }}
          onLostPointerCapture={() => {
            if (!isDraggingSplitRef.current) return;
            const finalPct = latestLeftPctRef.current;
            isDraggingSplitRef.current = false;
            setIsDraggingSplit(false);
            setAndPersistLeftPct(finalPct);
          }}
          onPointerCancel={() => {
            isDraggingSplitRef.current = false;
            setIsDraggingSplit(false);
          }}
          onDoubleClick={() => setAndPersistLeftPct(50)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') {
              e.preventDefault();
              setAndPersistLeftPct(leftPct - 4);
            } else if (e.key === 'ArrowRight') {
              e.preventDefault();
              setAndPersistLeftPct(leftPct + 4);
            }
          }}
          title="Drag horizontally to resize Map & Schedule (double-click for 50/50)"
          className={`split-divider hidden md:block focus:outline-none ${
            isDraggingSplit ? 'dragging' : ''
          }`}
        />

        {/* RIGHT PANE: Full-Height Expanded Map + Bottom-Docked Route Bar */}
        <aside
          data-testid="right-map-pane"
          className={`w-full md:flex-1 min-w-0 lg:min-w-[260px] md:h-full bg-white flex flex-col overflow-hidden ${
            isDraggingSplit ? 'pointer-events-none' : ''
          }`}
        >
          <MapPanel
            project={
              previewVersion
                ? { ...activeProject, ...previewVersion.snapshot.project }
                : activeProject
            }
            blocks={previewVersion ? previewVersion.snapshot.blocks : blocks}
            hotels={previewVersion ? previewVersion.snapshot.hotels : hotels}
            selectedNodes={previewVersion ? [] : session.selectedNodes}
            activeTransition={previewVersion ? null : activeTransition}
            candidate={previewVersion ? null : candidate}
            candidateLinks={
              previewVersion
                ? []
                : draft
                  ? draft.fit.neighbors
                  : finderFit && finderFit.nodeKeys.join('|') === session.selectedNodes.join('|')
                    ? finderFit.neighbors
                    : []
            }
            candidateIsDraft={Boolean(draft)}
            readOnly={Boolean(previewVersion)}
            travelMode={travelMode}
            mapWidthPct={Math.round(100 - leftPct)}
            onResizeMapWidthPct={(mapPct) => setAndPersistLeftPct(100 - mapPct)}
            onChangeTravelMode={setTravelMode}
            onUpdateSelectedNodes={
              previewVersion
                ? () => {}
                : (nextNodes) => {
                    setActiveTransitionId(null);
                    updateSelectedNodes(nextNodes);
                  }
            }
          />
        </aside>
      </main>

      {showProjectSettings && (
        <ProjectSettingsModal
          project={activeProject}
          onUpdateProject={async (patch) =>
            runAction(async () => {
              await updateProjectApi(activeProject.id, patch);
              showToast('Project settings updated');
            })
          }
          onDeleteProject={async () =>
            runAction(async () => {
              await deleteProjectApi(activeProject.id);
              forgetProject(activeProject.id);
              onNavigate('/');
            })
          }
          onClose={() => setShowProjectSettings(false)}
        />
      )}

      {showMcpModal && (
        <McpConnectModal
          sessionId={sessionKey}
          activeProject={activeProject}
          onClose={() => setShowMcpModal(false)}
        />
      )}

      {toast && (
        <div className="fixed bottom-4 right-4 z-50 px-3.5 py-2 rounded-lg bg-slate-900 text-white text-xs font-medium shadow-lg">
          {toast}
        </div>
      )}
    </div>
  );
}

export default function App() {
  const isPhone = useIsPhone();
  const [path, setPath] = useState(() => window.location.pathname + window.location.search);
  const legacyKey = useMemo(
    () => new URLSearchParams(window.location.search).get('session'),
    []
  );

  useEffect(() => {
    const onPop = () => setPath(window.location.pathname + window.location.search);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const navigate = useCallback((to: string, replace = false) => {
    if (replace) window.history.replaceState({}, '', to);
    else window.history.pushState({}, '', to);
    setPath(window.location.pathname + window.location.search);
  }, []);

  // Old `/?session=<key>` links: swap for a project URL + brand-new session, delete the old key.
  const [legacyState, setLegacyState] = useState<'idle' | 'working' | 'failed'>(
    legacyKey ? 'working' : 'idle'
  );
  useEffect(() => {
    if (!legacyKey) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await claimLegacySession(legacyKey);
        for (const p of res.projects) rememberProject(p, false);
        if (!cancelled) navigate(projectPath(res.projectId), true);
      } catch {
        if (!cancelled) {
          setLegacyState('failed');
          navigate('/', true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [legacyKey, navigate]);

  const projectId = getProjectIdFromLocation();
  if (legacyKey && legacyState === 'working' && !projectId) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 text-slate-600 text-sm">
        <div className="flex items-center gap-2.5">
          <TripCanvasIcon className="w-6 h-6 shrink-0" />
          <span>Migrating your old TripCanvas link…</span>
        </div>
      </div>
    );
  }
  void path;
  if (projectId && isPhone) return <PhoneBoundary key={projectId} projectId={projectId} />;
  if (projectId) return <ProjectView key={projectId} projectId={projectId} onNavigate={navigate} />;
  return <Landing onNavigate={navigate} legacyFailed={legacyState === 'failed'} />;
}
