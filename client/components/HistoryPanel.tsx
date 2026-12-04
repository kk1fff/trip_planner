import React, { useState } from 'react';
import {
  Bookmark,
  Bot,
  GitBranch,
  History,
  RotateCcw,
  User,
  X,
} from 'lucide-react';
import type {
  ProjectVersionDetail,
  ProjectVersionSummary,
  VersionActor,
} from '../../shared/types';

export type HistoryFilter = 'all' | 'agent' | 'user' | 'checkpoints';

interface HistoryPanelProps {
  versions: ProjectVersionSummary[];
  loading: boolean;
  filter: HistoryFilter;
  blockFilter: { id: string; topic: string } | null;
  previewVersion: ProjectVersionDetail | null;
  currentVersionNum: number;
  onChangeFilter: (filter: HistoryFilter) => void;
  onClearBlockFilter: () => void;
  onSelectVersion: (versionId: string) => void;
  onExitPreview: () => void;
  onSaveCheckpoint: (checkpointName: string | null, versionId?: string) => Promise<void>;
  onRestoreVersion: (versionId: string) => Promise<void>;
  onBranchVersion: (versionId: string) => Promise<void>;
  onClose: () => void;
  embedded?: boolean;
}

function formatActionLabel(action: string): string {
  const map: Record<string, string> = {
    create_project: 'Created project',
    'mcp:create_project': 'MCP created project',
    update_project: 'Edited project settings',
    create_block: 'Added activity',
    create_transition: 'Added transition',
    update_block: 'Edited block',
    move_block: 'Moved block',
    resize_block: 'Resized block',
    delete_block: 'Deleted block',
    set_day_hotel: 'Updated day hotel',
    delete_day_hotel: 'Removed day hotel',
    restore_version: 'Restored version',
    undo: 'Undo',
    redo: 'Redo',
    branch_version: 'Branched project',
    initial_snapshot: 'Initial snapshot',
    'mcp:create_block': 'MCP create_block',
    'mcp:augment_block': 'MCP augment_block',
    'mcp:delete_block': 'MCP delete_block',
    'mcp:set_day_hotel': 'MCP set_day_hotel',
    'mcp:remove_day_hotel': 'MCP remove_day_hotel',
    'mcp:build_full_plan': 'MCP build_full_plan',
    'mcp:restore_version': 'MCP restore_version',
  };
  return map[action] ?? action.replace(/_/g, ' ');
}

function formatTimestamp(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return dt.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function ActorBadge({ actor }: { actor: VersionActor }) {
  if (actor === 'agent') {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-violet-100 text-violet-800 font-semibold text-[11px]">
        <Bot className="w-3 h-3" />
        Agent
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-sky-100 text-sky-800 font-semibold text-[11px]">
      <User className="w-3 h-3" />
      You
    </span>
  );
}

export const HistoryPanel: React.FC<HistoryPanelProps> = ({
  versions,
  loading,
  filter,
  blockFilter,
  previewVersion,
  currentVersionNum,
  onChangeFilter,
  onClearBlockFilter,
  onSelectVersion,
  onExitPreview,
  onSaveCheckpoint,
  onRestoreVersion,
  onBranchVersion,
  onClose,
  embedded = false,
}) => {
  const [checkpointInput, setCheckpointInput] = useState('');
  const [savingCp, setSavingCp] = useState(false);

  const handleSaveCheckpointSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = checkpointInput.trim();
    if (!cleaned) return;
    setSavingCp(true);
    try {
      await onSaveCheckpoint(cleaned, previewVersion?.id);
      setCheckpointInput('');
    } finally {
      setSavingCp(false);
    }
  };

  return (
    <div
      className={
        embedded
          ? 'bg-white'
          : 'bg-white border border-slate-200 rounded-xl overflow-hidden shadow-xs'
      }
      data-testid="history-panel"
    >
      {/* Header */}
      {!embedded && (
        <div className="px-3.5 py-2.5 border-b border-slate-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <History className="w-4 h-4 text-blue-600 shrink-0" />
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-slate-900 leading-tight">
                Version &amp; Edit History
              </h3>
              <p className="text-[11px] text-slate-500 leading-tight">
                Click any version to preview diff, restore, or branch
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            title="Close history panel"
            aria-label="Close history panel"
            className="p-1 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <div className="p-3 space-y-2.5 text-xs">
        {/* Save / Label Checkpoint Form */}
        <form onSubmit={handleSaveCheckpointSubmit} className="flex gap-1.5">
          <input
            type="text"
            value={checkpointInput}
            onChange={(e) => setCheckpointInput(e.target.value)}
            placeholder={
              previewVersion
                ? `Name checkpoint for v${previewVersion.versionNum}...`
                : `Name checkpoint for current v${currentVersionNum}...`
            }
            className="flex-1 px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs focus:outline-none focus:border-blue-500"
          />
          <button
            type="submit"
            disabled={savingCp || !checkpointInput.trim()}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-amber-500 text-white font-medium hover:bg-amber-600 disabled:opacity-40 cursor-pointer shrink-0"
          >
            <Bookmark className="w-3.5 h-3.5" />
            Save
          </button>
        </form>

        {/* Filter Pills */}
        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              { id: 'all', label: 'All' },
              { id: 'agent', label: 'Agent (MCP)' },
              { id: 'user', label: 'Human' },
              { id: 'checkpoints', label: 'Checkpoints' },
            ] as Array<{ id: HistoryFilter; label: string }>
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              data-testid={`history-filter-${f.id}`}
              onClick={() => onChangeFilter(f.id)}
              className={`px-2 py-1 rounded-md text-xs font-medium border cursor-pointer ${
                filter === f.id
                  ? 'bg-slate-900 text-white border-slate-900'
                  : 'bg-slate-50 text-slate-600 border-slate-200 hover:text-slate-900'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>

        {/* Per-block filter badge */}
        {blockFilter && (
          <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-blue-50 border border-blue-200 text-blue-800">
            <span className="truncate">
              Showing edits for block: <strong>{blockFilter.topic}</strong>
            </span>
            <button
              type="button"
              onClick={onClearBlockFilter}
              className="text-blue-600 hover:underline font-medium shrink-0 cursor-pointer"
            >
              Show All
            </button>
          </div>
        )}

        {/* Selected Version Detailed Field Diff + Actions */}
        {previewVersion && (
          <div
            className="rounded-lg border border-blue-300 bg-blue-50/60 p-2.5 space-y-2"
            data-testid="version-detail-box"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="font-mono font-bold text-blue-900">
                  v{previewVersion.versionNum}
                </span>
                <ActorBadge actor={previewVersion.actor} />
                {previewVersion.versionNum === currentVersionNum && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 font-semibold">
                    Latest
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={onExitPreview}
                className="text-[11px] text-slate-500 hover:text-slate-800 cursor-pointer"
              >
                Exit Preview
              </button>
            </div>

            <div className="text-slate-800 font-medium">{previewVersion.summary}</div>

            {/* Structured Field-Level Diffs */}
            {(previewVersion.diff.blocks.length > 0 ||
              previewVersion.diff.hotels.length > 0 ||
              previewVersion.diff.projectChanges.length > 0) && (
              <div className="space-y-1 max-h-[160px] overflow-y-auto pr-1">
                {previewVersion.diff.projectChanges.map((ch, idx) => (
                  <div
                    key={`p_${idx}`}
                    className="px-2 py-1 rounded bg-white border border-slate-200 text-[11px]"
                  >
                    <span className="font-semibold text-amber-700">Project {ch.field}:</span>{' '}
                    <span className="line-through text-slate-400">{ch.before}</span> →{' '}
                    <span className="text-slate-800">{ch.after}</span>
                  </div>
                ))}
                {previewVersion.diff.blocks.map((bd) => (
                  <div
                    key={`b_${bd.id}_${bd.status}`}
                    className="px-2 py-1 rounded bg-white border border-slate-200 text-[11px] space-y-0.5"
                  >
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`px-1 rounded font-semibold ${
                          bd.status === 'added'
                            ? 'bg-emerald-100 text-emerald-800'
                            : bd.status === 'removed'
                              ? 'bg-rose-100 text-rose-800'
                              : 'bg-amber-100 text-amber-800'
                        }`}
                      >
                        {bd.status === 'added'
                          ? '+ Added'
                          : bd.status === 'removed'
                            ? '- Removed'
                            : '~ Edited'}
                      </span>
                      <span className="font-semibold text-slate-900 truncate">{bd.topic}</span>
                    </div>
                    {bd.changes?.map((c, idx) => (
                      <div key={idx} className="text-slate-600 pl-2">
                        <span className="font-medium">{c.field}:</span>{' '}
                        <span className="line-through text-slate-400">{c.before}</span> →{' '}
                        <span className="text-slate-900">{c.after}</span>
                      </div>
                    ))}
                  </div>
                ))}
                {previewVersion.diff.hotels.map((hd) => (
                  <div
                    key={`h_${hd.id}_${hd.status}`}
                    className="px-2 py-1 rounded bg-white border border-slate-200 text-[11px] space-y-0.5"
                  >
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`px-1 rounded font-semibold ${
                          hd.status === 'added'
                            ? 'bg-emerald-100 text-emerald-800'
                            : hd.status === 'removed'
                              ? 'bg-rose-100 text-rose-800'
                              : 'bg-amber-100 text-amber-800'
                        }`}
                      >
                        {hd.status === 'added'
                          ? '+ Hotel'
                          : hd.status === 'removed'
                            ? '- Hotel'
                            : '~ Hotel'}
                      </span>
                      <span className="font-semibold text-slate-900 truncate">
                        {hd.name} ({hd.slot}, {hd.localDate})
                      </span>
                    </div>
                    {hd.changes?.map((c, idx) => (
                      <div key={idx} className="text-slate-600 pl-2">
                        <span className="font-medium">{c.field}:</span>{' '}
                        <span className="line-through text-slate-400">{c.before}</span> →{' '}
                        <span className="text-slate-900">{c.after}</span>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            )}

            {/* Action Buttons: Restore + Branch */}
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              {previewVersion.versionNum !== currentVersionNum && (
                <button
                  type="button"
                  data-testid="restore-version-btn"
                  onClick={() => onRestoreVersion(previewVersion.id)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-blue-600 text-white font-medium hover:bg-blue-700 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  Restore v{previewVersion.versionNum}
                </button>
              )}
              <button
                type="button"
                data-testid="branch-version-btn"
                onClick={() => onBranchVersion(previewVersion.id)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white border border-slate-300 text-slate-700 font-medium hover:border-blue-500 cursor-pointer"
              >
                <GitBranch className="w-3.5 h-3.5" />
                Branch as New Project
              </button>
            </div>
          </div>
        )}

        {/* Version Timeline List */}
        <div
          className={
            embedded
              ? 'editor-grid-two'
              : 'space-y-1.5 max-h-[340px] overflow-y-auto pr-0.5'
          }
        >
          {loading ? (
            <div className="col-span-full text-center py-6 text-slate-400">
              Loading edit history…
            </div>
          ) : versions.length === 0 ? (
            <div className="col-span-full text-center py-6 text-slate-400">
              No revisions match this filter yet.
            </div>
          ) : (
            versions.map((v) => {
              const isSelected = previewVersion?.id === v.id;
              const isCurrent = v.versionNum === currentVersionNum;
              return (
                <div
                  key={v.id}
                  role="button"
                  tabIndex={0}
                  data-testid={`version-item-v${v.versionNum}`}
                  onClick={() => onSelectVersion(v.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectVersion(v.id);
                    }
                  }}
                  className={`rounded-lg border p-2.5 cursor-pointer transition ${
                    isSelected
                      ? 'border-blue-500 bg-blue-50/70 ring-1 ring-blue-500/30'
                      : 'border-slate-200 bg-white hover:border-slate-400'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="font-mono font-bold text-slate-900">v{v.versionNum}</span>
                      <ActorBadge actor={v.actor} />
                      <span className="text-[11px] text-slate-500 truncate">
                        {formatActionLabel(v.action)}
                      </span>
                    </div>
                    <span className="text-[11px] text-slate-400 shrink-0">
                      {formatTimestamp(v.createdAt)}
                    </span>
                  </div>

                  {v.checkpointName && (
                    <div className="mt-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 font-medium text-[11px]">
                      <Bookmark className="w-3 h-3" />
                      <span>{v.checkpointName}</span>
                    </div>
                  )}

                  <div className="mt-1 text-slate-700 leading-snug">{v.summary}</div>

                  <div className="mt-1.5 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1 text-[11px] font-mono">
                      {v.addedCount > 0 && (
                        <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200">
                          +{v.addedCount}
                        </span>
                      )}
                      {v.modifiedCount > 0 && (
                        <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200">
                          ~{v.modifiedCount}
                        </span>
                      )}
                      {v.removedCount > 0 && (
                        <span className="px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200">
                          -{v.removedCount}
                        </span>
                      )}
                    </div>
                    {isCurrent && (
                      <span className="text-[10px] font-semibold text-emerald-700">Current</span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
