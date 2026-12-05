import React, { useEffect, useRef, useState } from 'react';
import { Bot, Check, GripVertical, Link2, Pencil, Trash2, User } from 'lucide-react';
import type { TodoPlacement } from '../../shared/todoKeys';
import type { Todo, TripBlock } from '../../shared/types';
import { blockOf, placementForDrop } from '../todos';

/** Everything a todo list can do. Implemented once in App (optimistic, versioned per todo). */
export interface TodoActions {
  /** Resolves true when the todo was added (false = it failed and the typed text should be kept). */
  create(title: string, blockId: string | null): Promise<boolean>;
  toggle(todo: Todo): void;
  update(todo: Todo, patch: { title?: string; blockId?: string | null }): void;
  remove(todo: Todo): void;
  move(todo: Todo, placement: TodoPlacement): void;
}

/** Same colours as the schedule blocks, for the little dot next to a block name. */
export const CATEGORY_DOT: Record<string, string> = {
  sightseeing: 'bg-blue-600',
  food: 'bg-amber-600',
  activity: 'bg-violet-600',
  hotel: 'bg-rose-600',
  other: 'bg-slate-500',
};
export const blockDotClass = (b: TripBlock): string =>
  b.kind === 'transition' ? 'bg-indigo-600' : (CATEGORY_DOT[b.category] ?? 'bg-slate-500');

function timeAgo(iso: string | null, now = Date.now()): string {
  if (!iso) return '';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function scrollParentOf(el: HTMLElement | null): HTMLElement | null {
  for (let p = el?.parentElement ?? null; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && p.scrollHeight > p.clientHeight) return p;
  }
  return null;
}

interface DragState {
  id: string;
  row: HTMLElement;
  y0: number;
  items: HTMLElement[];
  scroller: HTMLElement | null;
  scroll0: number;
  target: HTMLElement | null;
  after: boolean;
}

interface TodoRowsProps {
  /** The rows to show, in display order. Reordering is relative to this list. */
  todos: Todo[];
  blocks: TripBlock[];
  /** Show which block each todo belongs to (hidden inside a block's own section or group). */
  showBlockLink: boolean;
  actions: TodoActions;
  onOpenBlock?: (blockId: string) => void;
  emptyText?: string;
}

/** A reorderable list of todos: drag the handle (or focus it and press ↑/↓), check, edit, delete. */
export const TodoRows: React.FC<TodoRowsProps> = ({ todos, blocks, showBlockLink, actions, onOpenBlock, emptyText }) => {
  const rowsRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftBlock, setDraftBlock] = useState('');
  const focusAfterMove = useRef<string | null>(null);
  const ids = todos.map((t) => t.id);

  useEffect(() => {
    if (!focusAfterMove.current) return;
    const id = focusAfterMove.current;
    focusAfterMove.current = null;
    rowsRef.current?.querySelector<HTMLElement>(`[data-todo-row="${id}"] [data-grip]`)?.focus();
  });

  const clearDragStyles = (d: DragState) => {
    d.row.classList.remove('todo-row-dragging');
    d.row.style.transform = '';
    d.items.forEach((r) => r.classList.remove('todo-drop-before', 'todo-drop-after'));
    document.body.classList.remove('todo-dnd');
  };

  useEffect(
    () => () => {
      if (dragRef.current) clearDragStyles(dragRef.current);
      dragRef.current = null;
    },
    []
  );

  const startDrag = (e: React.PointerEvent<HTMLElement>, todo: Todo) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const row = e.currentTarget.closest<HTMLElement>('[data-todo-row]');
    const container = rowsRef.current;
    if (!row || !container) return;
    e.preventDefault();
    const scroller = scrollParentOf(container);
    dragRef.current = {
      id: todo.id,
      row,
      y0: e.clientY,
      items: [...container.querySelectorAll<HTMLElement>('[data-todo-row]')].filter((r) => r !== row),
      scroller,
      scroll0: scroller?.scrollTop ?? 0,
      target: null,
      after: false,
    };
    row.classList.add('todo-row-dragging');
    document.body.classList.add('todo-dnd');
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const moveDrag = (e: React.PointerEvent<HTMLElement>) => {
    const d = dragRef.current;
    if (!d) return;
    if (d.scroller) {
      const r = d.scroller.getBoundingClientRect();
      if (e.clientY < r.top + 28) d.scroller.scrollTop -= 10;
      else if (e.clientY > r.bottom - 28) d.scroller.scrollTop += 10;
    }
    d.row.style.transform = `translateY(${e.clientY - d.y0 + ((d.scroller?.scrollTop ?? 0) - d.scroll0)}px)`;
    let target: HTMLElement | null = null;
    let after = false;
    for (const r of d.items) {
      const b = r.getBoundingClientRect();
      target = r;
      if (e.clientY < b.top + b.height / 2) {
        after = false;
        break;
      }
      after = true;
    }
    d.items.forEach((r) => r.classList.remove('todo-drop-before', 'todo-drop-after'));
    target?.classList.add(after ? 'todo-drop-after' : 'todo-drop-before');
    d.target = target;
    d.after = after;
  };

  const endDrag = (commit: boolean) => {
    const d = dragRef.current;
    if (!d) return;
    dragRef.current = null;
    clearDragStyles(d);
    if (!commit || !d.target) return;
    const placement = placementForDrop(ids, d.id, d.target.dataset.todoRow ?? '', d.after);
    const todo = todos.find((t) => t.id === d.id);
    if (placement && todo) actions.move(todo, placement);
  };

  const keyMove = (e: React.KeyboardEvent, todo: Todo) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    const i = ids.indexOf(todo.id);
    const j = e.key === 'ArrowUp' ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= ids.length) return;
    focusAfterMove.current = todo.id;
    actions.move(todo, e.key === 'ArrowUp' ? { beforeId: ids[j] } : { afterId: ids[j] });
  };

  const startEdit = (t: Todo) => {
    setEditingId(t.id);
    setDraftTitle(t.title);
    setDraftBlock(blockOf(t, blocks)?.id ?? '');
  };
  const saveEdit = (t: Todo) => {
    const title = draftTitle.trim();
    const blockId = draftBlock || null;
    const patch: { title?: string; blockId?: string | null } = {};
    if (title && title !== t.title) patch.title = title;
    if (blockId !== (blockOf(t, blocks)?.id ?? null)) patch.blockId = blockId;
    setEditingId(null);
    if (Object.keys(patch).length) actions.update(t, patch);
  };

  if (!todos.length) return emptyText ? <div className="px-3 py-3 text-center text-xs text-slate-400">{emptyText}</div> : null;

  return (
    <div ref={rowsRef} className="relative" data-testid="todo-rows">
      {todos.map((t) => {
        const block = blockOf(t, blocks);
        if (editingId === t.id) {
          return (
            <div key={t.id} data-todo-row={t.id} className="relative rounded-lg bg-white ring-1 ring-blue-200 p-2 my-0.5">
              <input
                autoFocus
                data-testid="todo-edit-title"
                value={draftTitle}
                maxLength={200}
                onChange={(e) => setDraftTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') saveEdit(t);
                  if (e.key === 'Escape') setEditingId(null);
                }}
                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs"
              />
              <div className="flex items-center gap-1.5 mt-1.5">
                <Link2 className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                <select
                  data-testid="todo-edit-block"
                  value={draftBlock}
                  onChange={(e) => setDraftBlock(e.target.value)}
                  className="flex-1 min-w-0 px-2 py-1.5 rounded-lg border border-slate-300 text-xs bg-white"
                >
                  <option value="">Not linked (project-wide)</option>
                  {blocks.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.topic}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex gap-1.5 mt-2">
                <button
                  type="button"
                  data-testid="todo-edit-save"
                  onClick={() => saveEdit(t)}
                  className="px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-medium hover:bg-blue-700 cursor-pointer"
                >
                  Save
                </button>
                <button
                  type="button"
                  onClick={() => setEditingId(null)}
                  className="px-3 py-1.5 rounded-lg bg-slate-100 border border-slate-300 text-slate-700 text-xs font-medium hover:bg-slate-200 cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            </div>
          );
        }
        return (
          <div
            key={t.id}
            data-todo-row={t.id}
            data-testid={`todo-${t.id}`}
            data-done={t.done}
            className="group relative flex items-start gap-2 px-1.5 py-1.5 rounded-lg hover:bg-slate-50"
          >
            <button
              type="button"
              data-grip
              data-testid="todo-grip"
              aria-label={`Reorder “${t.title}” (drag, or press up/down arrow)`}
              title="Drag to reorder (or ↑/↓ when focused)"
              onPointerDown={(e) => startDrag(e, t)}
              onPointerMove={moveDrag}
              onPointerUp={() => endDrag(true)}
              onPointerCancel={() => endDrag(false)}
              onLostPointerCapture={() => endDrag(false)}
              onKeyDown={(e) => keyMove(e, t)}
              className="todo-grip shrink-0 mt-0.5 -ml-1 -mr-0.5 w-5 h-5 flex items-center justify-center rounded text-slate-300 hover:text-slate-500 focus-visible:text-blue-600 cursor-grab touch-none bg-transparent border-0 p-0"
            >
              <GripVertical className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              role="checkbox"
              aria-checked={t.done}
              aria-label={`${t.done ? 'Mark open' : 'Mark done'}: ${t.title}`}
              title={t.done ? 'Revert to open' : 'Mark done'}
              data-testid="todo-toggle"
              onClick={() => actions.toggle(t)}
              className={`shrink-0 mt-0.5 w-4 h-4 rounded-[5px] border-[1.5px] flex items-center justify-center cursor-pointer p-0 ${
                t.done ? 'bg-emerald-600 border-emerald-600 text-white' : 'bg-white border-slate-400 hover:border-blue-600'
              }`}
            >
              {t.done && <Check className="w-3 h-3" strokeWidth={3} />}
            </button>
            <div className="min-w-0 flex-1 text-xs">
              <div className={`leading-snug break-words ${t.done ? 'line-through text-slate-400' : 'text-slate-900'}`}>{t.title}</div>
              <div className="flex flex-wrap items-center gap-1.5 mt-0.5 text-[11px] text-slate-500">
                {showBlockLink &&
                  (block ? (
                    <button
                      type="button"
                      onClick={() => onOpenBlock?.(block.id)}
                      className="inline-flex items-center gap-1 max-w-full px-1.5 py-px rounded-md bg-blue-50 text-blue-700 hover:bg-blue-100 font-medium cursor-pointer border-0"
                    >
                      <span className={`w-2 h-2 rounded-full shrink-0 ${blockDotClass(block)}`} />
                      <span className="truncate">{block.topic}</span>
                    </button>
                  ) : (
                    <span className="inline-flex items-center gap-1 px-1.5 py-px rounded-md bg-slate-100 text-slate-500">
                      <Link2 className="w-3 h-3" />
                      Project-wide
                    </span>
                  ))}
                {t.done ? (
                  <>
                    <span
                      className={`inline-flex items-center gap-1 px-1.5 py-px rounded-md font-semibold ${
                        t.doneBy === 'agent' ? 'bg-violet-100 text-violet-800' : 'bg-sky-100 text-sky-800'
                      }`}
                    >
                      {t.doneBy === 'agent' ? <Bot className="w-3 h-3" /> : <User className="w-3 h-3" />}
                      Done by {t.doneBy === 'agent' ? 'Claude' : 'you'}
                    </span>
                    <span>{timeAgo(t.doneAt)}</span>
                  </>
                ) : (
                  t.createdBy === 'agent' && (
                    <span className="inline-flex items-center gap-1 px-1.5 py-px rounded-md bg-violet-100 text-violet-800 font-semibold">
                      <Bot className="w-3 h-3" />
                      Added by Claude
                    </span>
                  )
                )}
              </div>
            </div>
            <div className="flex items-center gap-0.5 shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(pointer:coarse)]:opacity-100">
              <button
                type="button"
                title="Edit title or change block"
                aria-label={`Edit “${t.title}”`}
                data-testid="todo-edit"
                onClick={() => startEdit(t)}
                className="p-1 rounded-md text-slate-400 hover:text-slate-700 hover:bg-slate-200 cursor-pointer bg-transparent border-0"
              >
                <Pencil className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                title="Delete"
                aria-label={`Delete “${t.title}”`}
                data-testid="todo-delete"
                onClick={() => actions.remove(t)}
                className="p-1 rounded-md text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer bg-transparent border-0"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
};

/** One-line "add a todo" input used by the block section and the project panel. */
export const AddTodo: React.FC<{
  placeholder: string;
  onAdd: (title: string) => Promise<boolean> | boolean;
  testId?: string;
}> = ({ placeholder, onAdd, testId = 'todo-add' }) => {
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    const v = title.trim();
    if (!v || busy) return;
    setBusy(true);
    try {
      if (!(await onAdd(v))) return;
      setTitle('');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex gap-1.5">
      <input
        data-testid={`${testId}-input`}
        value={title}
        maxLength={200}
        placeholder={placeholder}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void submit();
          }
        }}
        className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs bg-white"
      />
      <button
        type="button"
        data-testid={`${testId}-btn`}
        disabled={!title.trim() || busy}
        onClick={() => void submit()}
        className="px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-medium hover:bg-blue-700 disabled:opacity-40 cursor-pointer"
      >
        Add
      </button>
    </div>
  );
};
