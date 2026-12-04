import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, FolderKey, KeyRound, Link2, Terminal, X } from 'lucide-react';
import type { Project } from '../../shared/types';

interface McpConnectModalProps {
  sessionId: string;
  activeProject: Project;
  onClose: () => void;
}

type ConnectMode = 'project' | 'session';

export const McpConnectModal: React.FC<McpConnectModalProps> = ({
  sessionId,
  activeProject,
  onClose,
}) => {
  const [mode, setMode] = useState<ConnectMode>('session');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    };
  }, [onClose]);

  const origin = window.location.origin;
  const mcpBaseUrl =
    window.location.port === '5173' ? 'http://localhost:3001/mcp' : `${origin}/mcp`;

  const scopedMcpUrl =
    mode === 'project'
      ? `${mcpBaseUrl}?project=${encodeURIComponent(activeProject.id)}`
      : `${mcpBaseUrl}?session=${encodeURIComponent(sessionId)}`;

  const mcpConfigJson = JSON.stringify(
    {
      mcpServers: {
        'trip-planner': {
          url: scopedMcpUrl,
        },
      },
    },
    null,
    2
  );

  const promptHint =
    mode === 'project'
      ? `Use the trip-planner MCP server with projectId "${activeProject.id}". Inspect the trip via get_project_plan to help plan or augment blocks and transitions.`
      : `Use the trip-planner MCP server with sessionId "${sessionId}". Inspect my trip via get_active_context (and call get_map_snapshot whenever I draw or circle areas on the map) to help plan or augment my selected blocks and transitions.`;

  const copyText = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // ignore clipboard errors in headless environments
    }
    setCopiedKey(id);
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedKey(null), 1800);
  };

  return (
    <div
      data-testid="mcp-connect-modal"
      className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="bg-white border border-slate-200 rounded-2xl shadow-2xl max-w-xl w-full overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Link2 className="w-4 h-4 text-blue-600" />
            <h3 className="font-semibold text-sm text-slate-900">Connect an AI Agent via MCP</h3>
          </div>
          <button
            type="button"
            aria-label="Close MCP connect modal"
            onClick={onClose}
            className="p-1 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 text-xs text-slate-700 max-h-[82vh] overflow-y-auto">
          {/* Mode Switcher: Project-Direct vs Session-Scoped Active-Project */}
          <div
            role="tablist"
            aria-label="MCP connection scope mode"
            className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-slate-100 border border-slate-200"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'project'}
              data-testid="mcp-tab-project"
              onClick={() => setMode('project')}
              className={`inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg font-semibold cursor-pointer transition ${
                mode === 'project'
                  ? 'bg-white text-blue-700 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <FolderKey className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">Project only</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'session'}
              data-testid="mcp-tab-session"
              onClick={() => setMode('session')}
              className={`inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg font-semibold cursor-pointer transition ${
                mode === 'session'
                  ? 'bg-white text-blue-700 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <KeyRound className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">With my session</span>
            </button>
          </div>

          {mode === 'project' ? (
            <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-900 leading-relaxed">
              <strong>Project only:</strong> the agent can read and edit{' '}
              <strong>{activeProject.name}</strong> (<code>{activeProject.id}</code>) and edits
              live-sync to every open browser. It <strong>cannot see what you are doing</strong>{' '}
              (selection, focused block, map drawings). Anyone with this project ID can edit the
              project, so treat it like a share link.
            </div>
          ) : (
            <div className="p-2.5 rounded-lg bg-blue-50 border border-blue-200 text-blue-900 leading-relaxed">
              <strong>With my session:</strong> the session is tied to this project, so the agent
              knows the project <em>and</em> sees your selection, focused block and map drawings.
              The session stays valid for a few days after you close the browser, but only{' '}
              <strong>your browser activity</strong> keeps it alive — agent calls never extend it.
            </div>
          )}

          <div className="space-y-1.5">
            <div className="font-semibold text-slate-900">
              {mode === 'project' ? '1. Project ID' : '1. Session ID'}
            </div>
            <div className="flex items-center gap-2">
              <code className="flex-1 px-3 py-2 rounded-lg bg-slate-100 border border-slate-200 font-mono text-sm font-semibold text-slate-900 truncate">
                {mode === 'project' ? activeProject.id : sessionId}
              </code>
              <button
                type="button"
                onClick={() =>
                  copyText('key', mode === 'project' ? activeProject.id : sessionId)
                }
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-blue-600 text-white font-medium hover:bg-blue-700 cursor-pointer shrink-0"
              >
                {copiedKey === 'key' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedKey === 'key' ? 'Copied' : mode === 'project' ? 'Copy Project ID' : 'Copy Session ID'}
              </button>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="font-semibold text-slate-900">2. MCP Server Endpoint (Streamable HTTP)</div>
            <div className="flex items-center gap-2">
              <code className="flex-1 px-3 py-2 rounded-lg bg-slate-100 border border-slate-200 font-mono text-xs text-slate-800 truncate">
                {scopedMcpUrl}
              </code>
              <button
                type="button"
                onClick={() => copyText('url', scopedMcpUrl)}
                className="inline-flex items-center gap-1 px-3 py-2 rounded-lg bg-slate-900 text-white font-medium hover:bg-slate-800 cursor-pointer shrink-0"
              >
                {copiedKey === 'url' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedKey === 'url' ? 'Copied' : 'Copy URL'}
              </button>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-slate-900 flex items-center gap-1.5">
                <Terminal className="w-3.5 h-3.5 text-slate-500" />
                MCP Client Config Snippet
              </span>
              <button
                type="button"
                onClick={() => copyText('cfg', mcpConfigJson)}
                className="text-blue-600 hover:underline font-medium cursor-pointer"
              >
                {copiedKey === 'cfg' ? 'Copied JSON!' : 'Copy JSON'}
              </button>
            </div>
            <pre className="p-3 rounded-lg bg-slate-900 text-slate-100 font-mono text-xs overflow-x-auto m-0">
              {mcpConfigJson}
            </pre>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-slate-900">Quick Agent Prompt</span>
              <button
                type="button"
                onClick={() => copyText('prompt', promptHint)}
                className="text-blue-600 hover:underline font-medium cursor-pointer"
              >
                {copiedKey === 'prompt' ? 'Copied!' : 'Copy Prompt'}
              </button>
            </div>
            <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 text-slate-800">
              {promptHint}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
