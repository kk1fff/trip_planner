import React, { useState } from 'react';
import { FolderOpen, Plus, X } from 'lucide-react';
import { TripCanvasIcon } from './TripCanvasIcon';
import {
  createProjectApi,
  forgetProject,
  getRecentProjects,
  projectPath,
  rememberProject,
} from '../api';

interface LandingProps {
  onNavigate: (path: string, replace?: boolean) => void;
  legacyFailed?: boolean;
}

/** `/` — there is no user, so this just lists projects this browser opened recently. */
export const Landing: React.FC<LandingProps> = ({ onNavigate, legacyFailed }) => {
  const [recent, setRecent] = useState(() => getRecentProjects());
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleCreate = async () => {
    setCreating(true);
    setError(null);
    try {
      let tz = 'Asia/Tokyo';
      try {
        tz = Intl.DateTimeFormat().resolvedOptions().timeZone || tz;
      } catch {
        // keep default
      }
      const created = await createProjectApi({
        name: 'Untitled Trip',
        description: 'Blank trip plan — add blocks or let your MCP agent design it.',
        homeTimezone: tz,
        numDays: 3,
      });
      rememberProject({ id: created.id, name: created.name }, true);
      onNavigate(projectPath(created.id));
    } catch (err) {
      setError((err as Error).message);
      setCreating(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex items-start justify-center p-6 pt-16">
      <div className="w-full max-w-lg space-y-5">
        <div className="flex items-center gap-2.5">
          <TripCanvasIcon className="w-8 h-8 shrink-0" />
          <h1 className="text-lg font-semibold text-slate-900">TripCanvas</h1>
        </div>

        {legacyFailed && (
          <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 text-xs">
            That old session link is no longer valid (it may already have been migrated). Open your
            project from the list below.
          </div>
        )}

        <button
          type="button"
          data-testid="landing-new-project"
          disabled={creating}
          onClick={() => void handleCreate()}
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-900 text-white text-sm font-medium hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
        >
          <Plus className="w-4 h-4" />
          {creating ? 'Creating…' : 'New project'}
        </button>
        {error && <p className="text-xs text-rose-600">{error}</p>}

        <div className="space-y-1.5">
          <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-wide">
            Recently opened in this browser
          </h2>
          {recent.length === 0 ? (
            <p className="text-sm text-slate-500">
              Nothing yet. Create a project, or open a project link someone shared with you.
            </p>
          ) : (
            <ul className="space-y-1.5">
              {recent.map((p) => (
                <li
                  key={p.id}
                  className="flex items-center gap-2 bg-white border border-slate-200 rounded-lg px-3 py-2"
                >
                  <FolderOpen className="w-4 h-4 text-slate-400 shrink-0" />
                  <button
                    type="button"
                    onClick={() => onNavigate(projectPath(p.id))}
                    className="flex-1 min-w-0 text-left text-sm font-medium text-slate-900 truncate cursor-pointer hover:text-blue-700"
                  >
                    {p.name}
                  </button>
                  <button
                    type="button"
                    aria-label={`Remove ${p.name} from this list`}
                    title="Remove from this list (does not delete the project)"
                    onClick={() => {
                      forgetProject(p.id);
                      setRecent(getRecentProjects());
                    }}
                    className="p-1 rounded text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
};
