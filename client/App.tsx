import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot,
  CalendarPlus,
  Check,
  Copy,
  Eye,
  GitBranch,
  Globe,
  History,
  Layers,
  Link2,
  Plus,
  RefreshCw,
  RotateCcw,
  Route,
  Settings,
  User,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type {
  AppSnapshot,
  DayHotel,
  HotelSlot,
  ProjectVersionDetail,
  ProjectVersionSummary,
  TravelMode,
  TripBlock,
} from '../shared/types';
import {
  COMMON_TIMEZONES,
  addDaysIso,
  formatMinutes,
  getTimezoneOffsetMinutes,
  getTimezoneShortName,
  utcMsToZonedParts,
  zonedLocalToUtcMs,
} from '../shared/timezone';
import {
  branchVersionApi,
  createBlockApi,
  createProjectApi,
  deleteBlockApi,
  deleteHotelApi,
  deleteProjectApi,
  fetchSnapshot,
  generateSessionKey,
  getInitialSessionKey,
  getVersionDetailApi,
  listVersionsApi,
  patchSessionState,
  restoreVersionApi,
  sanitizeClientSessionKey,
  saveCheckpointApi,
  subscribeSessionEvents,
  syncUrlSession,
  updateBlockApi,
  updateProjectApi,
  upsertHotelApi,
} from './api';
import { ScheduleGrid, type EditorTarget } from './components/ScheduleGrid';
import { MapPanel } from './components/MapPanel';
import { EditPanel } from './components/EditPanel';
import { HistoryPanel, type HistoryFilter } from './components/HistoryPanel';
import { McpConnectModal } from './components/McpConnectModal';

export default function App() {
  const browserTz = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Tokyo';
    } catch {
      return 'Asia/Tokyo';
    }
  }, []);

  const [sessionId, setSessionId] = useState<string>(() => getInitialSessionKey());
  const [snapshot, setSnapshot] = useState<AppSnapshot | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const [travelMode, setTravelMode] = useState<TravelMode>('transit');
  const [editorTarget, setEditorTarget] = useState<EditorTarget>(null);
  const [showMcpModal, setShowMcpModal] = useState(false);
  const [copiedSession, setCopiedSession] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  // Version History & Preview State
  const [showHistory, setShowHistory] = useState(false);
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
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const setAndPersistLeftPct = useCallback((next: number) => {
    const clamped = Math.max(20, Math.min(78, next));
    setLeftPct(clamped);
    try {
      localStorage.setItem('tripcanvas_split_left_pct', String(Math.round(clamped)));
    } catch {
      // ignore
    }
  }, []);

  const setAndPersistZoomPct = useCallback((next: number) => {
    const snapped = Math.max(45, Math.min(200, Math.round(next / 5) * 5));
    setScheduleZoomPct(snapped);
    try {
      localStorage.setItem('tripcanvas_schedule_zoom_pct', String(snapped));
    } catch {
      // ignore
    }
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2600);
  }, []);

  const runAction = useCallback(
    async (fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (err) {
        showToast(`Error: ${(err as Error).message}`);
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

  // Load initial snapshot & subscribe to per-session SSE
  useEffect(() => {
    syncUrlSession(sessionId);
    let cancelled = false;

    const applySnapshot = (snap: AppSnapshot, reason?: string) => {
      if (cancelled) return;
      if (snap.session.sessionId !== sessionId) {
        setSessionId(snap.session.sessionId);
      }
      setSnapshot(snap);
      if (reason === 'ui:checkpoint') {
        setHistoryRefreshTick((t) => t + 1);
      }
      if (reason && reason.startsWith('mcp:')) {
        showToast(`MCP Agent updated workspace (${reason.slice(4)})`);
      }
    };

    fetchSnapshot(sessionId, browserTz)
      .then((snap) => applySnapshot(snap))
      .catch((err) => showToast(`Failed to load session: ${(err as Error).message}`));

    const unsub = subscribeSessionEvents(
      sessionId,
      browserTz,
      applySnapshot,
      (ok) => {
        if (!cancelled) setSseConnected(ok);
      }
    );

    return () => {
      cancelled = true;
      unsub();
    };
  }, [sessionId, browserTz, showToast]);

  // Refresh version list whenever history is open, project changes, filter changes, or a new version arrives via SSE
  const activeProjectIdForHistory = snapshot?.activeProject.id ?? null;
  const currentVersionNumForHistory = snapshot?.currentVersionNum ?? 0;

  const refreshVersions = useCallback(async () => {
    if (!activeProjectIdForHistory) return;
    const reqId = ++versionsReqIdRef.current;
    setLoadingVersions(true);
    try {
      const list = await listVersionsApi(sessionId, activeProjectIdForHistory, {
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
  }, [sessionId, activeProjectIdForHistory, historyFilter, historyBlockFilter, showToast]);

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
  }, [activeProjectIdForHistory, sessionId]);

  const exitVersionPreview = useCallback(() => {
    previewReqIdRef.current += 1;
    setPreviewVersion(null);
  }, []);

  const handleSelectVersionPreview = useCallback(
    (versionId: string) => {
      if (!activeProjectIdForHistory) return;
      const reqId = ++previewReqIdRef.current;
      void runAction(async () => {
        const detail = await getVersionDetailApi(sessionId, activeProjectIdForHistory, versionId);
        if (reqId === previewReqIdRef.current) {
          setPreviewVersion(detail);
        }
      });
    },
    [sessionId, activeProjectIdForHistory, runAction]
  );

  // Sync global cursor while dragging split pane
  useEffect(() => {
    if (!isDraggingSplit) return;
    document.body.style.cursor = 'col-resize';
    return () => {
      document.body.style.cursor = '';
    };
  }, [isDraggingSplit]);

  const handleCopySession = async () => {
    try {
      await navigator.clipboard.writeText(sessionId);
    } catch {
      // ignore
    }
    setCopiedSession(true);
    showToast(`Copied Session Key: ${sessionId}`);
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedSession(false), 1800);
  };

  const handleNewSession = () => {
    const fresh = generateSessionKey();
    setEditorTarget(null);
    setSnapshot(null);
    setSessionId(fresh);
    showToast(`Started new isolated session ${fresh}`);
  };

  const handleSwitchSession = (nextId: string) => {
    const clean = sanitizeClientSessionKey(nextId);
    if (!clean) return;
    setEditorTarget(null);
    setSnapshot(null);
    setSessionId(clean);
    showToast(`Switched to session ${clean}`);
  };

  const updateSelectedNodes = useCallback(
    (nextNodes: string[], activeBlockId?: string | null) => {
      void runAction(async () => {
        await patchSessionState(sessionId, {
          selectedNodes: nextNodes,
          ...(activeBlockId !== undefined ? { activeBlockId } : {}),
        });
      });
    },
    [sessionId, runAction]
  );

  // Never render stale snapshot from a previous session while switching
  if (!snapshot || snapshot.session.sessionId !== sessionId) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 text-slate-600 text-sm">
        Connecting to TripCanvas session{' '}
        <code className="ml-1.5 font-mono font-semibold">{sessionId}</code>…
      </div>
    );
  }

  const { session, projects, activeProject, blocks, hotels } = snapshot;

  const tzOptions = COMMON_TIMEZONES.some((t) => t.id === session.displayTimezone)
    ? COMMON_TIMEZONES
    : [{ id: session.displayTimezone, label: session.displayTimezone }, ...COMMON_TIMEZONES];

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
    const cur = session.selectedNodes;
    const next = additive
      ? cur.includes(nodeKey)
        ? cur.filter((k) => k !== nodeKey)
        : [...cur, nodeKey]
      : [nodeKey];
    updateSelectedNodes(next, activeBlockId);
  };

  const handleSelectBlock = (block: TripBlock, additive: boolean) => {
    setEditorTarget({ type: 'block', id: block.id });
    if (block.kind === 'activity') {
      toggleNodeInOrder(`blk:${block.id}`, additive, block.id);
    } else {
      void runAction(async () => {
        await patchSessionState(sessionId, { activeBlockId: block.id });
      });
    }
  };

  const handleSelectHotel = (hotel: DayHotel, additive: boolean) => {
    if (!additive) {
      setEditorTarget({ type: 'hotel', id: hotel.id });
    }
    toggleNodeInOrder(`hotel:${hotel.id}`, additive);
  };

  const handleMoveBlock = (blockId: string, newStartUtc: number, newEndUtc: number) => {
    const blk = blocks.find((b) => b.id === blockId);
    if (!blk) return;
    void runAction(async () => {
      await updateBlockApi(sessionId, blockId, {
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

  const handleAddDay = () => {
    void runAction(async () => {
      const last = activeProject.dates[activeProject.dates.length - 1];
      const next = last ? addDaysIso(last, 1) : '2026-05-14';
      await updateProjectApi(sessionId, activeProject.id, {
        dates: [...activeProject.dates, next],
      });
      showToast(`Added day ${next}`);
    });
  };

  const handleDeleteDate = (dateStr: string) => {
    const remaining = activeProject.dates.filter((d) => d !== dateStr);
    if (remaining.length === 0) return;
    void runAction(async () => {
      await updateProjectApi(sessionId, activeProject.id, { dates: remaining });
      showToast(`Removed date ${dateStr}`);
    });
  };

  const handleCreateNewProject = () => {
    void runAction(async () => {
      const created = await createProjectApi(sessionId, {
        name: `Untitled Trip #${projects.length + 1}`,
        description: 'Blank trip plan — add blocks or let your MCP agent design it.',
        homeTimezone: session.displayTimezone,
        numDays: 3,
      });
      setEditorTarget({ type: 'project' });
      showToast(`Created blank project "${created.name}"`);
    });
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      {/* Top Header */}
      <header className="bg-white border-b border-slate-200 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          <div className="flex items-center gap-2 pr-3 border-r border-slate-200">
            <div className="w-7 h-7 rounded-lg bg-blue-600 text-white flex items-center justify-center font-bold text-sm shadow-xs">
              T
            </div>
            <div>
              <div className="font-semibold text-sm leading-tight text-slate-900">TripCanvas</div>
              <div className="text-[11px] text-slate-500 leading-tight">MCP Trip Planner</div>
            </div>
          </div>

          {/* Project Switcher */}
          <div className="flex flex-wrap items-center gap-1.5">
            <select
              aria-label="Active Project"
              value={activeProject.id}
              onChange={(e) => {
                const nextProjId = e.target.value;
                setEditorTarget(null);
                void runAction(async () => {
                  await patchSessionState(sessionId, { activeProjectId: nextProjId });
                });
              }}
              className="bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-900"
            >
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={handleCreateNewProject}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-slate-100 text-slate-800 border border-slate-300 hover:bg-slate-200 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              New Project
            </button>
            <button
              type="button"
              onClick={() => {
                setShowHistory(false);
                setPreviewVersion(null);
                setEditorTarget({ type: 'project' });
              }}
              className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs font-medium bg-white text-slate-700 border border-slate-300 hover:border-blue-500 cursor-pointer"
            >
              <Settings className="w-3.5 h-3.5" />
              Settings
            </button>
            <button
              type="button"
              data-testid="history-toggle-btn"
              onClick={() => {
                setShowHistory((prev) => {
                  const next = !prev;
                  if (!next) {
                    setPreviewVersion(null);
                    setHistoryBlockFilter(null);
                  }
                  return next;
                });
              }}
              title="View edit history (Human & MCP Agent revisions)"
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border cursor-pointer ${
                showHistory
                  ? 'bg-blue-600 text-white border-blue-600'
                  : 'bg-white text-slate-700 border-slate-300 hover:border-blue-500'
              }`}
            >
              <History className="w-3.5 h-3.5" />
              <span>History</span>
              <span
                className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-bold ${
                  showHistory
                    ? 'bg-blue-500 text-white'
                    : 'bg-slate-100 text-slate-700'
                }`}
              >
                v{snapshot.currentVersionNum}
              </span>
              {snapshot.latestVersionActor === 'agent' && !showHistory && (
                <span
                  title="Latest edit made by MCP Agent"
                  className="w-2 h-2 rounded-full bg-violet-500"
                />
              )}
            </button>
          </div>

          {/* Display Timezone + Hotel Boundary Policy */}
          <div className="flex flex-wrap items-center gap-1.5 bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1">
            <Globe className="w-3.5 h-3.5 text-blue-600 shrink-0" />
            <select
              aria-label="Display Timezone"
              value={session.displayTimezone}
              onChange={(e) => {
                const nextTz = e.target.value;
                void runAction(async () => {
                  await patchSessionState(sessionId, { displayTimezone: nextTz });
                  showToast(`Viewing in ${nextTz}`);
                });
              }}
              className="bg-transparent text-xs font-semibold text-slate-900 focus:outline-none cursor-pointer"
            >
              {tzOptions.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
            <span className="h-3.5 w-px bg-slate-300" />
            <button
              type="button"
              onClick={() => {
                const next = session.hotelTzPolicy === 'follow-tz' ? 'pin-local' : 'follow-tz';
                void runAction(async () => {
                  await patchSessionState(sessionId, { hotelTzPolicy: next });
                  showToast(
                    next === 'follow-tz'
                      ? 'Timed hotels shift with timezone'
                      : 'Hotels pinned to destination date'
                  );
                });
              }}
              title="Toggle how Start/End hotels handle timezone day-boundary changes"
              className="px-2 py-0.5 rounded text-[11px] font-medium bg-white border border-slate-300 text-slate-700 hover:border-blue-500 cursor-pointer"
            >
              {session.hotelTzPolicy === 'follow-tz'
                ? 'Hotels: Shift with TZ'
                : 'Hotels: Pin to Dest Date'}
            </button>
          </div>
        </div>

        {/* Right: Session Key Pill + MCP Connect */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1">
            {sseConnected ? (
              <span title="Live SSE connected" className="inline-flex">
                <Wifi className="w-3.5 h-3.5 text-emerald-600" />
              </span>
            ) : (
              <span title="Reconnecting..." className="inline-flex">
                <WifiOff className="w-3.5 h-3.5 text-amber-500" />
              </span>
            )}
            <span className="text-xs text-slate-500">Session:</span>
            <code
              data-testid="session-key-value"
              className="text-xs font-mono font-semibold text-slate-900 max-w-[140px] truncate"
              title={sessionId}
            >
              {sessionId}
            </code>
            <button
              type="button"
              onClick={handleCopySession}
              className="ml-1 inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium bg-blue-600 text-white hover:bg-blue-700 cursor-pointer"
            >
              {copiedSession ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
              {copiedSession ? 'Copied' : 'Copy'}
            </button>
            <button
              type="button"
              onClick={handleNewSession}
              title="Start a brand-new isolated session"
              className="p-1 rounded text-slate-500 hover:text-slate-900 hover:bg-slate-200 cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => setShowMcpModal(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-900 text-white hover:bg-slate-800 cursor-pointer"
          >
            <Link2 className="w-3.5 h-3.5" />
            Connect MCP
          </button>
        </div>
      </header>

      {/* Action Toolbar */}
      <div className="px-4 py-2 bg-white border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={Boolean(previewVersion)}
            onClick={() => {
              setShowHistory(false);
              setEditorTarget({
                type: 'new-block',
                kind: 'activity',
                dateStr: activeProject.dates[0] ?? '2026-05-14',
                startMin: 540,
              });
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            Activity Block
          </button>

          <button
            type="button"
            disabled={Boolean(previewVersion)}
            onClick={() => {
              setShowHistory(false);
              setEditorTarget({
                type: 'new-block',
                kind: 'transition',
                dateStr: activeProject.dates[0] ?? '2026-05-14',
                startMin: 660,
              });
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-indigo-50 text-indigo-700 border border-dashed border-indigo-400 hover:bg-indigo-100 disabled:opacity-40 cursor-pointer"
          >
            <Route className="w-3.5 h-3.5" />
            Transition Block
          </button>

          <button
            type="button"
            disabled={Boolean(previewVersion)}
            onClick={handleAddDay}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white text-slate-700 border border-slate-300 hover:border-blue-500 disabled:opacity-40 cursor-pointer"
          >
            <CalendarPlus className="w-3.5 h-3.5" />
            Add Day
          </button>

          <span className="h-4 w-px bg-slate-300 mx-1" />

          <button
            type="button"
            onClick={() => setMultiSelectMode((v) => !v)}
            className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium border cursor-pointer ${
              multiSelectMode
                ? 'bg-emerald-600 text-white border-emerald-600'
                : 'bg-white text-slate-700 border-slate-300 hover:border-emerald-500'
            }`}
          >
            <Layers className="w-3.5 h-3.5" />
            Multi-Select Order: {multiSelectMode ? 'ON' : 'OFF'}
          </button>

          {session.displayTimezone !== activeProject.homeTimezone && (
            <span className="text-xs px-2.5 py-1 rounded-md bg-blue-50 text-blue-700 border border-blue-200 font-medium">
              Viewing in {getTimezoneShortName(session.displayTimezone, tripRefMs)} (
              {tzDiffHours >= 0 ? `+${tzDiffHours}` : tzDiffHours}h vs Home{' '}
              {getTimezoneShortName(activeProject.homeTimezone, tripRefMs)})
            </span>
          )}
        </div>

        <div className="text-xs text-slate-500 hidden md:block">
          Drag center divider to resize · Shift/Cmd+Click blocks to build ordered map route
        </div>
      </div>

      {/* Resizable Main Workspace */}
      <main
        ref={splitContainerRef}
        style={{ '--left-pane-pct': `${leftPct}%` } as React.CSSProperties}
        className={`flex-1 p-3 flex flex-col md:flex-row items-stretch gap-3 md:gap-0 min-h-0 ${
          isDraggingSplit ? 'select-none' : ''
        }`}
      >
        {/* LEFT PANE: Horizontally Scrollable Schedule Grid */}
        <section
          className={`w-full md:w-[calc(var(--left-pane-pct)-7px)] md:shrink-0 min-w-0 bg-white border border-slate-200 rounded-xl overflow-hidden shadow-xs flex flex-col max-h-[calc(100vh-140px)] ${
            isDraggingSplit ? 'pointer-events-none' : ''
          }`}
        >
          <div className="px-3.5 py-2 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 bg-white">
            <div className="min-w-0 flex items-center gap-2">
              <h2 className="text-sm font-semibold text-slate-900 truncate">
                {previewVersion ? previewVersion.snapshot.project.name : activeProject.name}
              </h2>
              <span className="text-[11px] px-2 py-0.5 rounded-full bg-slate-100 border border-slate-200 text-slate-600 shrink-0">
                Home:{' '}
                {getTimezoneShortName(
                  previewVersion
                    ? previewVersion.snapshot.project.homeTimezone
                    : activeProject.homeTimezone,
                  tripRefMs
                )}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <div
                data-testid="schedule-zoom-controls"
                className="flex items-center gap-1 bg-slate-50 border border-slate-200 rounded-lg px-2 py-0.5"
                title="Vertical schedule zoom (or Ctrl/Cmd + Scroll)"
              >
                <span className="text-[11px] text-slate-500 font-medium">Zoom</span>
                <button
                  type="button"
                  data-testid="zoom-out-btn"
                  aria-label="Zoom out schedule vertically"
                  onClick={() => setAndPersistZoomPct(scheduleZoomPct - 15)}
                  className="w-5 h-5 rounded bg-white border border-slate-200 hover:border-blue-500 text-xs font-bold text-slate-700 flex items-center justify-center cursor-pointer"
                >
                  −
                </button>
                <input
                  type="range"
                  data-testid="zoom-slider"
                  aria-label="Vertical schedule zoom percentage"
                  min={45}
                  max={200}
                  step={5}
                  value={scheduleZoomPct}
                  onChange={(e) => setAndPersistZoomPct(Number(e.target.value))}
                  className="w-16 sm:w-20 accent-blue-600 cursor-pointer"
                />
                <button
                  type="button"
                  data-testid="zoom-in-btn"
                  aria-label="Zoom in schedule vertically"
                  onClick={() => setAndPersistZoomPct(scheduleZoomPct + 15)}
                  className="w-5 h-5 rounded bg-white border border-slate-200 hover:border-blue-500 text-xs font-bold text-slate-700 flex items-center justify-center cursor-pointer"
                >
                  +
                </button>
                <span
                  data-testid="zoom-pct-label"
                  className="text-[11px] font-mono font-semibold text-slate-700 w-9 text-right tabular-nums"
                >
                  {scheduleZoomPct}%
                </span>
                {scheduleZoomPct !== 90 && (
                  <button
                    type="button"
                    data-testid="zoom-reset-btn"
                    onClick={() => setAndPersistZoomPct(90)}
                    className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-white border border-slate-200 text-slate-600 hover:border-blue-500 cursor-pointer"
                  >
                    Reset
                  </button>
                )}
              </div>
              <div className="text-xs text-slate-500">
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
                        const res = await restoreVersionApi(
                          sessionId,
                          activeProject.id,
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
                      const branched = await branchVersionApi(
                        sessionId,
                        activeProject.id,
                        previewVersion.id
                      );
                      exitVersionPreview();
                      setEditorTarget(null);
                      setShowHistory(false);
                      showToast(`Branched into "${branched.name}"`);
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

          <ScheduleGrid
            project={
              previewVersion
                ? { ...activeProject, ...previewVersion.snapshot.project }
                : activeProject
            }
            blocks={previewVersion ? previewVersion.snapshot.blocks : blocks}
            hotels={previewVersion ? previewVersion.snapshot.hotels : hotels}
            displayTimezone={session.displayTimezone}
            hotelTzPolicy={session.hotelTzPolicy}
            selectedNodes={previewVersion ? [] : session.selectedNodes}
            editorTarget={previewVersion ? null : editorTarget}
            multiSelectMode={multiSelectMode}
            zoomPct={scheduleZoomPct}
            onChangeZoomPct={setAndPersistZoomPct}
            readOnly={Boolean(previewVersion)}
            previewDiff={previewVersion && showPreviewDiff ? previewVersion.diff : null}
            onSelectBlock={handleSelectBlock}
            onSelectHotel={handleSelectHotel}
            onAddHotelClick={(slot: HotelSlot, localDate: string) =>
              setEditorTarget({ type: 'new-hotel', slot, localDate })
            }
            onEmptySlotClick={(dateStr, hour) =>
              setEditorTarget({
                type: 'new-block',
                kind: 'activity',
                dateStr,
                startMin: hour * 60,
              })
            }
            onMoveBlock={handleMoveBlock}
            onDeleteBlock={(id) => {
              void runAction(async () => {
                await deleteBlockApi(sessionId, id);
                if (editorTarget?.type === 'block' && editorTarget.id === id) {
                  setEditorTarget(null);
                }
                showToast('Block deleted');
              });
            }}
            onDeleteDate={handleDeleteDate}
          />
        </section>

        {/* DRAGGABLE HORIZONTAL RESIZE HANDLE */}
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
            e.currentTarget.setPointerCapture(e.pointerId);
            setIsDraggingSplit(true);
          }}
          onPointerMove={(e) => {
            if (!isDraggingSplit) return;
            const container = splitContainerRef.current;
            if (!container) return;
            const rect = container.getBoundingClientRect();
            const pct = ((e.clientX - rect.left) / rect.width) * 100;
            setLeftPct(Math.max(20, Math.min(78, pct)));
          }}
          onPointerUp={(e) => {
            if (!isDraggingSplit) return;
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
            setIsDraggingSplit(false);
            setAndPersistLeftPct(leftPct);
          }}
          onLostPointerCapture={() => setIsDraggingSplit(false)}
          onPointerCancel={() => setIsDraggingSplit(false)}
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
          className={`resizer-handle hidden md:flex focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
            isDraggingSplit ? 'dragging' : ''
          }`}
        >
          <div className="resizer-bar" />
        </div>

        {/* RIGHT PANE: Horizontally Resizable Map + Unified Edit Interface */}
        <aside
          data-testid="right-map-pane"
          className={`w-full md:flex-1 min-w-0 lg:min-w-[260px] space-y-3 overflow-y-auto max-h-[calc(100vh-140px)] ${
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
            travelMode={travelMode}
            mapWidthPct={Math.round(100 - leftPct)}
            onResizeMapWidthPct={(mapPct) => setAndPersistLeftPct(100 - mapPct)}
            onChangeTravelMode={setTravelMode}
            onUpdateSelectedNodes={previewVersion ? () => {} : updateSelectedNodes}
          />

          {showHistory ? (
            <HistoryPanel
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
                  const saved = await saveCheckpointApi(sessionId, activeProject.id, {
                    checkpointName,
                    versionId,
                  });
                  await refreshVersions();
                  if (previewVersion && previewVersion.id === saved.id) {
                    setPreviewVersion({ ...previewVersion, checkpointName: saved.checkpointName });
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
                  const res = await restoreVersionApi(sessionId, activeProject.id, versionId);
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
                  const branched = await branchVersionApi(sessionId, activeProject.id, versionId);
                  exitVersionPreview();
                  setEditorTarget(null);
                  setShowHistory(false);
                  showToast(`Branched into "${branched.name}"`);
                });
              }}
              onClose={() => {
                setShowHistory(false);
                exitVersionPreview();
                setHistoryBlockFilter(null);
              }}
            />
          ) : (
            <EditPanel
              project={activeProject}
              projectsCount={projects.length}
              blocks={blocks}
              hotels={hotels}
              displayTimezone={session.displayTimezone}
              tripRefMs={tripRefMs}
              selectedNodes={session.selectedNodes}
              target={editorTarget}
              onChangeTarget={setEditorTarget}
              onOpenBlockHistory={(blk) => {
                setHistoryFilter('all');
                setHistoryBlockFilter({ id: blk.id, topic: blk.topic });
                setShowHistory(true);
              }}
            onCreateBlock={async (input) => {
              await runAction(async () => {
                const created = await createBlockApi(sessionId, activeProject.id, input);
                setEditorTarget({ type: 'block', id: created.id });
                if (created.kind === 'activity') {
                  await patchSessionState(sessionId, {
                    selectedNodes: [...session.selectedNodes, `blk:${created.id}`],
                    activeBlockId: created.id,
                  });
                } else {
                  await patchSessionState(sessionId, { activeBlockId: created.id });
                }
                showToast(created.kind === 'transition' ? 'Transition added' : 'Activity added');
              });
            }}
            onUpdateBlock={async (blockId, patch) => {
              await runAction(async () => {
                await updateBlockApi(sessionId, blockId, patch);
                showToast('Saved changes');
              });
            }}
            onDeleteBlock={async (blockId) => {
              await runAction(async () => {
                await deleteBlockApi(sessionId, blockId);
                setEditorTarget(null);
                showToast('Block deleted');
              });
            }}
            onSaveHotel={async (input, applyToAllDays) => {
              await runAction(async () => {
                if (applyToAllDays) {
                  for (const d of activeProject.dates) {
                    await upsertHotelApi(sessionId, activeProject.id, { ...input, localDate: d });
                  }
                  showToast(`Applied ${input.name} to all ${activeProject.dates.length} days`);
                } else {
                  const saved = await upsertHotelApi(sessionId, activeProject.id, input);
                  setEditorTarget({ type: 'hotel', id: saved.id });
                  showToast(`Saved ${input.slot} hotel: ${saved.name}`);
                }
              });
            }}
            onDeleteHotel={async (hotelId) => {
              await runAction(async () => {
                await deleteHotelApi(sessionId, hotelId);
                setEditorTarget(null);
                showToast('Hotel removed');
              });
            }}
            onUpdateProject={async (patch) => {
              await runAction(async () => {
                await updateProjectApi(sessionId, activeProject.id, patch);
                showToast('Project settings updated');
              });
            }}
            onDeleteProject={async () => {
              await runAction(async () => {
                await deleteProjectApi(sessionId, activeProject.id);
                setEditorTarget(null);
                showToast('Project deleted');
              });
            }}
              onToggleMapNode={(nodeKey) => toggleNodeInOrder(nodeKey, true)}
            />
          )}
        </aside>
      </main>

      {showMcpModal && (
        <McpConnectModal
          sessionId={sessionId}
          onClose={() => setShowMcpModal(false)}
          onSwitchSession={handleSwitchSession}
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
