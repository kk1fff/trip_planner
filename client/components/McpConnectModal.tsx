import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, FolderKey, KeyRound, Link2, Terminal, X } from 'lucide-react';
import type { Project } from '../../shared/types';
import { sanitizeClientSessionKey } from '../api';

interface McpConnectModalProps {
  sessionId: string;
  activeProject: Project;
  onClose: () => void;
  onSwitchSession: (nextSessionId: string) => void;
}

type ConnectMode = 'project-direct' | 'session-active';

export const McpConnectModal: React.FC<McpConnectModalProps> = ({
  sessionId,
  activeProject,
  onClose,
  onSwitchSession,
}) => {
  const [mode, setMode] = useState<ConnectMode>('project-direct');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [joinInput, setJoinInput] = useState('');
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
    mode === 'project-direct'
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
    mode === 'project-direct'
      ? `Use the trip-planner MCP server with projectId "${activeProject.id}" (no sessionId needed). Inspect the trip via get_active_context or get_project_plan (and call get_map_snapshot whenever I draw or circle areas on the map) to help plan or augment blocks and transitions.`
      : `Use the trip-planner MCP server with sessionId "${sessionId}". Inspect my active project via get_active_context (and call get_map_snapshot whenever I draw or circle areas on the map) to help plan or augment my selected blocks and transitions.`;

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
              aria-selected={mode === 'project-direct'}
              data-testid="mcp-tab-project-direct"
              onClick={() => setMode('project-direct')}
              className={`inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg font-semibold cursor-pointer transition ${
                mode === 'project-direct'
                  ? 'bg-white text-blue-700 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <FolderKey className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">Direct Project (No Session ID)</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'session-active'}
              data-testid="mcp-tab-session-active"
              onClick={() => setMode('session-active')}
              className={`inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg font-semibold cursor-pointer transition ${
                mode === 'session-active'
                  ? 'bg-white text-blue-700 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <KeyRound className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">Session (Active Project Only)</span>
            </button>
          </div>

          {mode === 'project-direct' ? (
            <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-900 leading-relaxed">
              <strong>Project-Direct Mode:</strong> Connects an agent straight to{' '}
              <strong>{activeProject.name}</strong> (<code>{activeProject.id}</code>) with{' '}
              <strong>no Session ID required</strong>. Edits still live-sync to your browser while
              keeping your session key and other projects completely hidden.
            </div>
          ) : (
            <div className="p-2.5 rounded-lg bg-blue-50 border border-blue-200 text-blue-900 leading-relaxed">
              <strong>Active-Project Session Mode:</strong> Uses your Session Key and automatically
              follows whichever project you currently have open, while{' '}
              <strong>limiting the agent strictly to that active project</strong> (your other
              projects remain hidden).
            </div>
          )}

          <div className="space-y-1.5">
            <div className="font-semibold text-slate-900">
              {mode === 'project-direct' ? '1. Target Project ID' : '1. Your Isolated Session Key'}
            </div>
            <div className="flex items-center gap-2">
              <code className="flex-1 px-3 py-2 rounded-lg bg-slate-100 border border-slate-200 font-mono text-sm font-semibold text-slate-900 truncate">
                {mode === 'project-direct' ? activeProject.id : sessionId}
              </code>
              <button
                type="button"
                onClick={() =>
                  copyText('key', mode === 'project-direct' ? activeProject.id : sessionId)
                }
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-blue-600 text-white font-medium hover:bg-blue-700 cursor-pointer shrink-0"
              >
                {copiedKey === 'key' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedKey === 'key' ? 'Copied' : mode === 'project-direct' ? 'Copy Project ID' : 'Copy Key'}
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

          <div className="pt-2 border-t border-slate-200 space-y-1.5">
            <div className="font-semibold text-slate-900">Open Existing Session Key</div>
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                const clean = sanitizeClientSessionKey(joinInput);
                if (clean) {
                  onSwitchSession(clean);
                  onClose();
                }
              }}
            >
              <input
                type="text"
                value={joinInput}
                onChange={(e) => setJoinInput(e.target.value)}
                placeholder="Paste another session key (e.g. sess_...)"
                className="flex-1 px-3 py-1.5 rounded-lg border border-slate-300 text-xs focus:outline-none focus:border-blue-500"
              />
              <button
                type="submit"
                className="px-3 py-1.5 rounded-lg bg-slate-100 border border-slate-300 text-slate-800 font-medium hover:bg-slate-200 cursor-pointer"
              >
                Switch Session
              </button>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
};
