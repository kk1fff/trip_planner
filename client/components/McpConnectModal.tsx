import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, Link2, Terminal, X } from 'lucide-react';
import { sanitizeClientSessionKey } from '../api';

interface McpConnectModalProps {
  sessionId: string;
  onClose: () => void;
  onSwitchSession: (nextSessionId: string) => void;
}

export const McpConnectModal: React.FC<McpConnectModalProps> = ({
  sessionId,
  onClose,
  onSwitchSession,
}) => {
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
  const scopedMcpUrl = `${mcpBaseUrl}?session=${encodeURIComponent(sessionId)}`;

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

  const promptHint = `Use the trip-planner MCP server with sessionId "${sessionId}". Inspect my active context via get_active_context (and call get_map_snapshot whenever I draw or circle areas on the map) to help plan or augment my selected blocks and transitions.`;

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
            onClick={onClose}
            className="p-1 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 text-xs text-slate-700">
          <div className="space-y-1.5">
            <div className="font-semibold text-slate-900">1. Your Isolated Session Key</div>
            <p className="text-slate-500">
              Share this key with your AI agent so it targets your exact workspace, active project,
              and selected map stops without affecting other users.
            </p>
            <div className="flex items-center gap-2">
              <code className="flex-1 px-3 py-2 rounded-lg bg-slate-100 border border-slate-200 font-mono text-sm font-semibold text-slate-900 truncate">
                {sessionId}
              </code>
              <button
                type="button"
                onClick={() => copyText('key', sessionId)}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-blue-600 text-white font-medium hover:bg-blue-700 cursor-pointer shrink-0"
              >
                {copiedKey === 'key' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedKey === 'key' ? 'Copied' : 'Copy Key'}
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
            <div className="p-2.5 rounded-lg bg-blue-50 border border-blue-200 text-slate-800">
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
