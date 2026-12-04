import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Coffee,
  ExternalLink,
  GripVertical,
  Landmark,
  MapPin,
  Plus,
  ShoppingBag,
  Ticket,
  Trash2,
  Utensils,
} from 'lucide-react';
import type { BlockPlace, PlaceType } from '../../shared/types';
import { buildGoogleMapsPlaceUrl } from '../../shared/timezone';
import { geocodeApi } from '../api';
import { PLACE_TYPES, setHoveredPlace } from '../placesStore';

export const PLACE_ICONS: Record<PlaceType, React.ComponentType<{ className?: string }>> = {
  restaurant: Utensils,
  cafe: Coffee,
  shop: ShoppingBag,
  activity: Ticket,
  sight: Landmark,
  other: MapPin,
};

/** Click-to-edit text: plain text until clicked, then an input; commits on blur / Enter. */
const InlineText: React.FC<{
  value: string;
  placeholder: string;
  onCommit: (v: string) => void;
  className?: string;
  testId?: string;
}> = ({ value, placeholder, onCommit, className = '', testId }) => {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const finish = (save: boolean) => {
    setEditing(false);
    if (save && draft !== value) onCommit(draft);
  };
  if (editing) {
    return (
      <input
        autoFocus
        data-testid={testId}
        value={draft}
        placeholder={placeholder}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => finish(true)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') finish(true);
          if (e.key === 'Escape') {
            setDraft(value);
            finish(false);
          }
        }}
        className={`w-full min-w-0 px-1 py-0.5 rounded border border-blue-400 text-xs bg-white outline-none ${className}`}
      />
    );
  }
  return (
    <button
      type="button"
      title="Click to edit"
      onClick={() => {
        setDraft(value);
        setEditing(true);
      }}
      className={`block w-full min-w-0 text-left truncate px-1 py-0.5 rounded border border-transparent hover:border-slate-200 hover:bg-white cursor-text bg-transparent text-xs ${
        value ? '' : 'text-slate-400 italic'
      } ${className}`}
    >
      {value || placeholder}
    </button>
  );
};

function newPlaceId() {
  return `pl_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

/** Compact one-row-per-place list attached to an activity block. Saves through onChange. */
export const BlockPlaces: React.FC<{
  places: BlockPlace[];
  /** Block location/address, used as geocoding context for place lookups. */
  context?: string;
  onChange: (next: BlockPlace[]) => void | Promise<void>;
}> = ({ places, context = '', onChange }) => {
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const latest = useRef(places);
  latest.current = places;
  useEffect(() => () => setHoveredPlace(null), []);

  const commit = (next: BlockPlace[]) => {
    latest.current = next;
    void onChange(next);
  };
  const patch = (id: string, p: Partial<BlockPlace>) =>
    commit(latest.current.map((x) => (x.id === id ? { ...x, ...p } : x)));

  // After a title/address edit, (re)pin the place on the map via geocoding.
  const locate = async (id: string) => {
    const pl = latest.current.find((x) => x.id === id);
    if (!pl) return;
    const q = [pl.title, pl.address || context].filter(Boolean).join(', ');
    if (!q.trim()) return;
    try {
      const r = await geocodeApi(q);
      if (r.length > 0) patch(id, { lat: r[0].lat, lng: r[0].lng });
    } catch {
      /* geocoding is best-effort */
    }
  };
  const move = (from: number, to: number) => {
    if (to < 0 || to >= places.length || from === to) return;
    const next = places.slice();
    const [it] = next.splice(from, 1);
    next.splice(to, 0, it);
    commit(next);
  };

  return (
    <div
      data-testid="block-places"
      className="border-t border-slate-100 px-3 py-3 text-xs"
      onMouseLeave={() => setHoveredPlace(null)}
    >
      <div className="flex items-center justify-between mb-2">
        <div>
          <span className="font-semibold text-slate-800">Places here</span>
          <span className="ml-1.5 text-slate-400">{places.length}</span>
          <div className="text-[11px] text-slate-400">
            Shown on the map while this block is the only one selected. Hover a row to find it.
          </div>
        </div>
        <button
          type="button"
          data-testid="add-place-btn"
          onClick={() => {
            const np: BlockPlace = {
              id: newPlaceId(),
              type: 'shop',
              title: '',
              address: '',
              lat: null,
              lng: null,
            };
            commit([...places, np]);
            setOpenId(np.id);
          }}
          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-dashed border-amber-400 bg-amber-50 text-amber-800 hover:bg-amber-100 cursor-pointer"
        >
          <Plus className="w-3 h-3" />
          Add place
        </button>
      </div>

      {places.length === 0 && (
        <div className="rounded-lg border border-dashed border-slate-200 p-3 text-slate-400 text-center">
          No places yet — add stores, restaurants or things to do at this stop.
        </div>
      )}

      <ol className="m-0 p-0 list-none rounded-lg border border-slate-200 divide-y divide-slate-100 overflow-hidden">
        {places.map((pl, i) => {
          const Icon = PLACE_ICONS[pl.type] ?? MapPin;
          const meta = PLACE_TYPES.find((t) => t.id === pl.type) ?? PLACE_TYPES[5];
          const open = openId === pl.id;
          return (
            <li
              key={pl.id}
              data-testid="place-row"
              onMouseEnter={() => setHoveredPlace(pl.id)}
              onDragOver={(e) => {
                if (!dragId) return;
                e.preventDefault();
                if (overId !== pl.id) setOverId(pl.id);
              }}
              onDrop={(e) => {
                e.preventDefault();
                move(
                  places.findIndex((x) => x.id === dragId),
                  i
                );
                setDragId(null);
                setOverId(null);
              }}
              className={`bg-white hover:bg-amber-50/60 ${
                overId === pl.id && dragId && dragId !== pl.id ? 'bg-amber-50' : ''
              } ${dragId === pl.id ? 'opacity-40' : ''}`}
            >
              <div className="flex items-center gap-1 px-1 py-1">
                <span
                  draggable
                  title="Drag to reorder"
                  onDragStart={(e) => {
                    setDragId(pl.id);
                    e.dataTransfer.effectAllowed = 'move';
                  }}
                  onDragEnd={() => {
                    setDragId(null);
                    setOverId(null);
                  }}
                  className="text-slate-400 hover:text-slate-600 cursor-grab shrink-0 flex"
                >
                  <GripVertical className="w-3.5 h-3.5" />
                </span>
                <button
                  type="button"
                  data-testid="place-type-btn"
                  title={`${meta.label} — click for details`}
                  aria-expanded={open}
                  onClick={() => setOpenId(open ? null : pl.id)}
                  className={`shrink-0 w-6 h-6 rounded-md flex items-center justify-center cursor-pointer border ${
                    open
                      ? 'bg-amber-500 text-white border-amber-500'
                      : 'bg-amber-100 text-amber-700 border-amber-200 hover:bg-amber-200'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                </button>
                <div className="basis-5/12 min-w-0">
                  <InlineText
                    value={pl.title}
                    placeholder="Title"
                    onCommit={(v) => {
                      patch(pl.id, { title: v });
                      void locate(pl.id);
                    }}
                    className="font-medium text-slate-900"
                    testId="place-title-input"
                  />
                </div>
                <div className="basis-5/12 min-w-0 text-slate-500">
                  <InlineText
                    value={pl.address}
                    placeholder="Address"
                    onCommit={(v) => {
                      patch(pl.id, { address: v });
                      void locate(pl.id);
                    }}
                    testId="place-address-input"
                  />
                </div>
                <a
                  href={buildGoogleMapsPlaceUrl(
                    pl.lat !== null && pl.lng !== null && !pl.address && !pl.title
                      ? `${pl.lat},${pl.lng}`
                      : [pl.title, pl.address].filter(Boolean).join(' ')
                  )}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="Open in Google Maps"
                  className="shrink-0 p-1 rounded text-slate-500 hover:text-blue-600 hover:bg-slate-100 no-underline flex"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              </div>

              {open && (
                <div
                  data-testid="place-detail"
                  className="flex flex-wrap items-center gap-1.5 pl-9 pr-2 pb-2 pt-0.5"
                >
                  <span className="text-slate-400">Type</span>
                  {PLACE_TYPES.map((t) => {
                    const TI = PLACE_ICONS[t.id];
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => patch(pl.id, { type: t.id })}
                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border cursor-pointer ${
                          pl.type === t.id
                            ? 'bg-amber-500 text-white border-amber-500'
                            : 'bg-white text-slate-600 border-slate-200 hover:border-amber-400'
                        }`}
                      >
                        <TI className="w-3 h-3" />
                        {t.label}
                      </button>
                    );
                  })}
                  <span className="flex-1" />
                  <button
                    type="button"
                    title="Move up"
                    disabled={i === 0}
                    onClick={() => move(i, i - 1)}
                    className="p-0.5 text-slate-500 hover:text-slate-800 disabled:opacity-30 cursor-pointer bg-transparent border-0"
                  >
                    <ChevronUp className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    title="Move down"
                    disabled={i === places.length - 1}
                    onClick={() => move(i, i + 1)}
                    className="p-0.5 text-slate-500 hover:text-slate-800 disabled:opacity-30 cursor-pointer bg-transparent border-0"
                  >
                    <ChevronDown className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => commit(places.filter((x) => x.id !== pl.id))}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-rose-200 text-rose-600 hover:bg-rose-50 cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                    Remove
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
};
