import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, MessageSquare, Share2, WifiOff, X } from 'lucide-react';
import { buildAgentPrompt, mcpBaseUrl, mcpUrlForSession } from './agentSession';

export interface AgentSees {
  selection: string | null;
  onScreen: string;
  tripNow: string;
}

interface Props {
  sessionId: string | null;
  projectId: string;
  offline: boolean;
  /** The phone started a new session since the id was last shown: an agent with the old id lost access. */
  renewed: boolean;
  sees: AgentSees;
  onClose: () => void;
  /** The user copied or shared this id. */
  onCopied: (sessionId: string) => void;
  /** How long ago an agent last used this session (null: never). */
  agentSeenAgoMs: number | null;
  location: { on: boolean; state: 'off' | 'granted' | 'denied' | 'unavailable'; set: (on: boolean) => void };
  /** Mints a new session id; the old one stops working. */
  onReset: () => Promise<void>;
}

const AGENT_LIVE_MS = 5 * 60_000;

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

function locationLine(l: Props['location']): string {
  if (!l.on) return 'Off. Your position is not sent.';
  if (l.state === 'granted') return 'On. The agent gets your position while this app is open.';
  if (l.state === 'denied') return 'Blocked in the browser. The agent will use your schedule and what’s on screen instead.';
  if (l.state === 'unavailable') return 'No position right now. The agent will use your schedule and what’s on screen instead.';
  return 'Asking the browser…';
}

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Insecure context or a refused permission: fall back to a selection copy.
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

function CopyRow({ label, value, testId, hint, onCopied }: { label: string; value: string; testId: string; hint?: string; onCopied?: () => void }) {
  const [done, setDone] = useState(false);
  return (
    <div className="mt-2.5 rounded-xl border border-slate-200 p-2.5">
      <h4 className="m-0 mb-1 text-[11px] font-bold uppercase tracking-wider text-slate-500">{label}</h4>
      <div className="flex items-center gap-2">
        <code data-testid={`${testId}-value`} className="min-w-0 flex-1 break-all rounded-md bg-slate-100 px-2 py-1.5 text-[11.5px] text-slate-800">{value}</code>
        <button
          type="button"
          data-testid={`${testId}-copy`}
          onClick={async () => {
            if (await copy(value)) {
              onCopied?.();
              setDone(true);
              window.setTimeout(() => setDone(false), 1800);
            }
          }}
          className="inline-flex h-10 shrink-0 items-center gap-1 rounded-lg border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-700 cursor-pointer"
        >
          {done ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
          {done ? 'Copied' : 'Copy'}
        </button>
      </div>
      {hint && <p className="m-0 mt-1.5 text-[11.5px] text-slate-500">{hint}</p>}
    </div>
  );
}

/** "Talk to an agent": gives the user the session id (and a ready prompt) to paste into an agent. */
export function AgentSheet({ sessionId, projectId, offline, renewed, sees, onClose, onCopied, agentSeenAgoMs, location, onReset }: Props) {
  const [copied, setCopied] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState('');
  const live = agentSeenAgoMs !== null && agentSeenAgoMs < AGENT_LIVE_MS;
  const closeRef = useRef<HTMLButtonElement | null>(null);

  // The parent re-renders often (clock, live updates): keep the latest onClose in a ref so the
  // effects below run once and never pull focus back to the close button.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onCloseRef.current();
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      // Hand focus back to what opened the sheet (if it is still on the page).
      if (opener && document.contains(opener)) opener.focus({ preventScroll: true });
    };
  }, []);

  const base = mcpBaseUrl();
  const prompt = sessionId ? buildAgentPrompt(sessionId, base) : '';
  const canShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  return (
    <div className="absolute inset-0 z-[80] flex flex-col justify-end" data-testid="agent-sheet-root">
      <div className="absolute inset-0 bg-slate-900/40" onClick={onClose} aria-hidden />
      <section
        role="dialog"
        aria-modal="true"
        aria-label="Talk to an agent"
        data-testid="agent-sheet"
        className="relative max-h-[88%] overflow-y-auto rounded-t-2xl bg-white pb-[env(safe-area-inset-bottom)] shadow-2xl"
      >
        <div className="flex h-12 items-center gap-2 px-3.5">
          <MessageSquare className="w-4 h-4 text-slate-600" />
          <b className="flex-1 text-[15px]">Talk to an agent</b>
          <button ref={closeRef} type="button" aria-label="Close" data-testid="agent-close" onClick={onClose} className="grid h-10 w-10 place-items-center rounded-lg border-0 bg-transparent text-slate-600 cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="px-3.5 pb-4">
          <p className="m-0 text-[12.5px] text-slate-600">
            Paste this into your AI agent (any agent with the TripCanvas connector). It will see what you’re looking at, what you’ve tapped and where you are in the trip, and can help plan or change it.
          </p>

          <button
            type="button"
            data-testid="agent-copy-prompt"
            disabled={!sessionId}
            onClick={async () => {
              if (await copy(prompt)) {
                if (sessionId) onCopied(sessionId);
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1800);
              }
            }}
            className="mt-3 flex h-12 w-full items-center justify-center gap-2 rounded-xl border-0 bg-blue-600 text-sm font-bold text-white cursor-pointer disabled:cursor-default disabled:opacity-50"
          >
            {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
            <span>{copied ? 'Copied: paste it into your agent' : 'Copy prompt for my agent'}</span>
          </button>
          <span role="status" aria-live="polite" className="sr-only">{copied ? 'Prompt copied' : ''}</span>

          <div
            data-testid="agent-status"
            data-live={live ? 'true' : 'false'}
            className={`mt-2.5 flex items-center gap-2 rounded-xl px-3 py-2 text-[12px] ${live ? 'bg-emerald-50 text-emerald-800' : 'bg-slate-100 text-slate-600'}`}
          >
            <i aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${live ? 'bg-emerald-500' : 'bg-slate-400'}`} />
            <span>
              {agentSeenAgoMs === null ? 'No agent connected yet' : live ? `Agent connected · last looked ${ago(agentSeenAgoMs)}` : `Last agent activity ${ago(agentSeenAgoMs)}`}
            </span>
          </div>

          {!sessionId && (
            <p data-testid="agent-no-session" className="mt-2.5 rounded-lg bg-slate-100 p-2.5 text-[12px] text-slate-600">
              This phone has no live session yet. Go online once and open the trip; then the id appears here.
            </p>
          )}
          {offline && (
            <p data-testid="agent-offline" className="mt-2.5 flex gap-1.5 rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-[12px] text-amber-800">
              <WifiOff className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span><b>You’re offline.</b> You can still copy the id, but the agent can’t see this phone until it’s back online.</span>
            </p>
          )}
          {renewed && (
            <p data-testid="agent-renewed" className="mt-2.5 rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-[12px] text-amber-800">
              <b>Session renewed.</b> This phone started a new session, so the id changed. Copy it again: an agent holding the old one can no longer see you.
            </p>
          )}

          {sessionId && (
            <>
              <CopyRow label="Session id" value={sessionId} onCopied={() => onCopied(sessionId)} testId="agent-session-id" hint="Gives the agent live context from this phone. It stays valid while you keep using the app (about 30 days)." />
              <CopyRow label="MCP address" value={mcpUrlForSession(sessionId, base)} onCopied={() => onCopied(sessionId)} testId="agent-mcp-url" hint="For agents that are set up with an address instead of a prompt." />
              {canShare && (
                <button
                  type="button"
                  data-testid="agent-share"
                  onClick={() => {
                    onCopied(sessionId);
                    void navigator.share({ title: 'TripCanvas session', text: prompt }).catch(() => {});
                  }}
                  className="mt-2.5 inline-flex h-10 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-700 cursor-pointer"
                >
                  <Share2 className="w-3.5 h-3.5" />
                  Share…
                </button>
              )}
              <details className="mt-2.5 rounded-xl border border-slate-200 p-2.5" data-testid="agent-advanced">
                <summary className="cursor-pointer text-[12px] font-semibold text-slate-600">Advanced: project id only</summary>
                <CopyRow label="Project id" value={projectId} testId="agent-project-id" hint="Lets an agent read and edit the plan, but it cannot see this screen." />
              </details>
            </>
          )}

          <div className="mt-3 rounded-xl border border-slate-200 p-2.5" data-testid="agent-sees">
            <h4 className="m-0 mb-1 text-[11px] font-bold uppercase tracking-wider text-slate-500">What the agent can see</h4>
            <ul className="m-0 list-none p-0 text-[12.5px] text-slate-800">
              <li className="py-1">The trip: days, blocks, hotels, places, todos</li>
              <li className="py-1">What you’ve tapped<small data-testid="sees-selection" className="block text-[11.5px] text-slate-500">{sees.selection ?? 'Nothing selected'}</small></li>
              <li className="py-1">What’s on screen<small data-testid="sees-screen" className="block text-[11.5px] text-slate-500">{sees.onScreen}</small></li>
              <li className="py-1">Where you are in the trip<small data-testid="sees-now" className="block text-[11.5px] text-slate-500">{sees.tripNow}</small></li>
            </ul>
            <div className="mt-2 flex items-center gap-3 border-t border-slate-100 pt-2">
              <div className="min-w-0 flex-1 text-[12.5px]">
                Share my location
                <small data-testid="location-line" className="block text-[11.5px] text-slate-500">{locationLine(location)}</small>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={location.on}
                aria-label="Share my location"
                data-testid="location-switch"
                onClick={() => location.set(!location.on)}
                className={`relative h-7 w-12 shrink-0 rounded-full border-0 cursor-pointer ${location.on ? 'bg-blue-600' : 'bg-slate-300'}`}
              >
                <i aria-hidden className={`absolute top-0.5 h-6 w-6 rounded-full bg-white shadow transition-[left] ${location.on ? 'left-[22px]' : 'left-0.5'}`} />
              </button>
            </div>
          </div>
          <p className="m-0 mt-3 text-[11.5px] text-slate-500">
            The agent can edit the trip for you and will check with you before it changes anything. Anyone who has the session id can see this while it’s valid.
          </p>
          <button
            type="button"
            data-testid="agent-reset"
            disabled={resetting || !sessionId}
            onClick={async () => {
              if (!window.confirm('Reset the session id? Every agent that has the current id is disconnected, and this phone gets a new one.')) return;
              setResetting(true);
              setResetError('');
              try {
                await onReset();
              } catch {
                setResetError('Could not reset. Check your connection and try again.');
              } finally {
                setResetting(false);
              }
            }}
            className="mt-2 border-0 bg-transparent p-0 text-[12px] font-semibold text-blue-700 underline cursor-pointer disabled:opacity-50"
          >
            Reset session id
          </button>
          {resetError && <p role="alert" className="m-0 mt-1 text-[11.5px] text-red-600">{resetError}</p>}
        </div>
      </section>
    </div>
  );
}
