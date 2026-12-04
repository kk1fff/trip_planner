import React, { useEffect, useState } from 'react';
import { Calendar, Plus, Settings, Trash2, X } from 'lucide-react';
import type { Project } from '../../shared/types';
import { COMMON_TIMEZONES, addDaysIso, formatNiceDate } from '../../shared/timezone';

interface ProjectSettingsModalProps {
  project: Project;
  projectsCount: number;
  onUpdateProject: (patch: {
    name?: string;
    description?: string;
    homeTimezone?: string;
    dates?: string[];
  }) => Promise<boolean>;
  onDeleteProject: () => Promise<boolean>;
  onClose: () => void;
}

export const ProjectSettingsModal: React.FC<ProjectSettingsModalProps> = ({
  project,
  projectsCount,
  onUpdateProject,
  onDeleteProject,
  onClose,
}) => {
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description);
  const [homeTimezone, setHomeTimezone] = useState(project.homeTimezone);
  const [newDateVal, setNewDateVal] = useState(() => {
    const last = project.dates[project.dates.length - 1];
    return last ? addDaysIso(last, 1) : '';
  });
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Only re-hydrate editable text/timezone fields when switching projects — never wipe unsaved typing on SSE updates or date clicks
  useEffect(() => {
    setName(project.name);
    setDescription(project.description);
    setHomeTimezone(project.homeTimezone);
    setConfirmDelete(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id]);

  // Keep the "Add Date" picker defaulted to the day after the latest date
  const datesKey = project.dates.join(',');
  useEffect(() => {
    const last = project.dates[project.dates.length - 1];
    setNewDateVal(last ? addDaysIso(last, 1) : '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, datesKey]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const tzOptions = COMMON_TIMEZONES.some((t) => t.id === homeTimezone)
    ? COMMON_TIMEZONES
    : [{ id: homeTimezone, label: homeTimezone }, ...COMMON_TIMEZONES];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || saving) return;
    setSaving(true);
    try {
      const ok = await onUpdateProject({
        name: name.trim(),
        description,
        homeTimezone,
      });
      if (ok) onClose();
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      const ok = await onDeleteProject();
      if (ok) onClose();
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div
      data-testid="project-settings-modal"
      className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="bg-white border border-slate-200 rounded-2xl shadow-2xl max-w-lg w-full overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Settings className="w-4 h-4 text-blue-600 shrink-0" />
            <h3 className="font-semibold text-sm text-slate-900 truncate">Project Settings</h3>
            <span className="text-[11px] font-mono text-slate-400 shrink-0">{project.id}</span>
          </div>
          <button
            type="button"
            aria-label="Close project settings"
            onClick={onClose}
            className="p-1 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form className="p-5 space-y-4 text-xs" onSubmit={handleSubmit}>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-500 font-medium mb-1">Trip Name</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs focus:outline-none focus:border-blue-500"
              />
            </div>
            <div>
              <label className="block text-slate-500 font-medium mb-1">
                Destination / Home Timezone
              </label>
              <select
                value={homeTimezone}
                onChange={(e) => setHomeTimezone(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs bg-white focus:outline-none focus:border-blue-500"
              >
                {tzOptions.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className="block text-slate-500 font-medium mb-1">Description</label>
            <textarea
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Short trip overview..."
              className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs focus:outline-none focus:border-blue-500"
            />
          </div>

          <div className="space-y-2 pt-1 border-t border-slate-100">
            <div className="flex items-center justify-between">
              <label className="text-slate-700 font-semibold inline-flex items-center gap-1.5">
                <Calendar className="w-3.5 h-3.5 text-slate-400" />
                Trip Dates ({project.dates.length})
              </label>
            </div>
            <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
              {project.dates.map((d, idx) => (
                <span
                  key={d}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-50 border border-slate-200 text-slate-700 text-[11px]"
                >
                  <span className="font-semibold text-slate-500">D{idx + 1}</span>
                  <span>{formatNiceDate(d)}</span>
                  {project.dates.length > 1 && (
                    <button
                      type="button"
                      aria-label={`Remove ${d}`}
                      onClick={() =>
                        void onUpdateProject({
                          dates: project.dates.filter((x) => x !== d),
                        })
                      }
                      className="text-slate-400 hover:text-rose-600 cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </span>
              ))}
            </div>
            <div className="flex gap-1.5">
              <input
                type="date"
                value={newDateVal}
                onChange={(e) => setNewDateVal(e.target.value)}
                className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs focus:outline-none focus:border-blue-500"
              />
              <button
                type="button"
                onClick={async () => {
                  if (newDateVal && !project.dates.includes(newDateVal)) {
                    await onUpdateProject({
                      dates: [...project.dates, newDateVal].sort(),
                    });
                  }
                }}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-slate-100 border border-slate-300 text-slate-700 font-medium hover:bg-slate-200 cursor-pointer shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                Add Date
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-200">
            {projectsCount > 1 ? (
              confirmDelete ? (
                <div className="inline-flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="confirm-delete-project-btn"
                    disabled={deleting}
                    onClick={() => void handleConfirmDelete()}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-rose-600 text-white font-semibold hover:bg-rose-700 disabled:opacity-50 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    {deleting ? 'Deleting…' : 'Confirm Delete'}
                  </button>
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => setConfirmDelete(false)}
                    className="px-2 py-1.5 rounded-lg border border-slate-300 text-slate-600 hover:bg-slate-50 cursor-pointer"
                  >
                    Keep
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  data-testid="delete-project-btn"
                  onClick={() => setConfirmDelete(true)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-rose-200 text-rose-600 hover:bg-rose-50 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Delete Project
                </button>
              )
            ) : (
              <span className="text-[11px] text-slate-400">
                Keep at least one project in this workspace.
              </span>
            )}
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-3 py-1.5 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving || deleting}
                className="px-3.5 py-1.5 rounded-lg bg-blue-600 text-white font-medium hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
              >
                {saving ? 'Saving…' : 'Save Settings'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
