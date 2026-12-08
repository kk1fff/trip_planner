import React, { useEffect, useState } from 'react';
import { Link2, ListChecks, X } from 'lucide-react';
import type { Todo, TripBlock } from '../../shared/types';
import { filterTodos, groupTodos, type TodoFilter, type TodoGrouping } from '../todos';
import { AddTodo, TodoRows, blockDotClass, type TodoActions } from './TodoList';

/** The project-level todo list (a slide-over on desktop, a bottom sheet on phones). */
export const TodoPanel: React.FC<{
  todos: Todo[];
  blocks: TripBlock[];
  displayTimezone: string;
  actions: TodoActions;
  /** The block being edited, pre-selected as the link target for new todos. */
  focusedBlockId: string | null;
  onOpenBlock: (blockId: string) => void;
  onClose: () => void;
}> = ({ todos, blocks, displayTimezone, actions, focusedBlockId, onOpenBlock, onClose }) => {
  const [filter, setFilter] = useState<TodoFilter>('open');
  const [grouping, setGrouping] = useState<TodoGrouping>('block');
  const [linkBlock, setLinkBlock] = useState<string>(focusedBlockId ?? '');

  // Follow the block being edited, unless that block is gone.
  useEffect(() => {
    setLinkBlock(focusedBlockId ?? '');
  }, [focusedBlockId]);
  // A chosen block that has since been deleted falls back to project-wide.
  const effectiveLink = blocks.some((b) => b.id === linkBlock) ? linkBlock : '';

  const done = todos.filter((t) => t.done).length;
  const pct = todos.length ? Math.round((done / todos.length) * 100) : 0;
  const visible = filterTodos(todos, filter);
  const groups = groupTodos(visible, blocks, grouping, displayTimezone);

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="shrink-0 px-3.5 py-2.5 border-b border-slate-200 flex items-center gap-2">
        <ListChecks className="w-4 h-4 text-amber-600 shrink-0" />
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-slate-900 leading-tight m-0">Todos</h3>
          <p className="text-[11px] text-slate-500 leading-tight m-0">Project-wide or linked to a block · drag ⋮⋮ to reorder</p>
        </div>
        <button
          type="button"
          aria-label="Close todos"
          data-testid="todos-close"
          onClick={onClose}
          className="w-7 h-7 rounded-md text-slate-400 hover:text-slate-700 hover:bg-slate-100 flex items-center justify-center cursor-pointer bg-transparent border-0"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="shrink-0 px-3.5 py-2.5 border-b border-slate-100 text-xs">
        <div className="flex items-center justify-between mb-1">
          <b data-testid="todos-summary">
            {done} of {todos.length} done
          </b>
          <span className="text-slate-500">{pct}%</span>
        </div>
        <div className="h-1.5 rounded-full bg-slate-200 overflow-hidden">
          <div className="h-full bg-emerald-600 transition-[width]" style={{ width: `${pct}%` }} />
        </div>
        <div className="flex flex-wrap items-center gap-2 mt-2.5">
          <div className="inline-flex border border-slate-300 rounded-lg overflow-hidden" role="tablist" aria-label="Filter todos">
            {(['open', 'done', 'all'] as const).map((f) => (
              <button
                key={f}
                type="button"
                role="tab"
                aria-selected={filter === f}
                data-testid={`todo-filter-${f}`}
                onClick={() => setFilter(f)}
                className={`px-2.5 py-1 font-medium capitalize cursor-pointer border-0 ${
                  filter === f ? 'bg-slate-900 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'
                }`}
              >
                {f}
              </button>
            ))}
          </div>
          <span className="flex-1" />
          <label className="text-slate-500" htmlFor="todo-group">
            Group by
          </label>
          <select
            id="todo-group"
            data-testid="todo-group"
            value={grouping}
            onChange={(e) => setGrouping(e.target.value as TodoGrouping)}
            className="px-2 py-1 rounded-lg border border-slate-300 bg-white"
          >
            <option value="block">Block</option>
            <option value="day">Day</option>
            <option value="none">None</option>
          </select>
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-2 py-2" data-testid="todo-panel-list">
        {groups.length === 0 ? (
          <div className="px-3 py-6 text-center text-xs text-slate-400">
            {todos.length === 0 ? 'No todos yet. Add one below, or ask your agent to.' : filter === 'open' ? 'Nothing left to do 🎉' : 'Nothing here.'}
          </div>
        ) : (
          groups.map((g) => (
            <div key={g.key} className="mb-2" data-testid={`todo-group-${g.key}`}>
              {g.label && (
                <div className="flex items-center gap-1.5 px-1.5 py-1 text-[11px] font-semibold text-slate-600">
                  {g.block ? <span className={`w-2 h-2 rounded-full shrink-0 ${blockDotClass(g.block)}`} /> : g.key === 'project' ? <Link2 className="w-3 h-3" /> : null}
                  <span className="truncate">{g.label}</span>
                  <span className="text-slate-400 font-medium">{g.todos.length}</span>
                </div>
              )}
              <TodoRows
                todos={g.todos}
                blocks={blocks}
                showBlockLink={grouping !== 'block'}
                actions={actions}
                onOpenBlock={onOpenBlock}
              />
            </div>
          ))
        )}
      </div>

      <div className="shrink-0 px-3.5 py-2.5 border-t border-slate-200 bg-slate-50 space-y-1.5 text-xs">
        <AddTodo placeholder="Add a todo…" onAdd={(title) => actions.create(title, effectiveLink || null)} testId="todo-add" />
        <div className="flex items-center gap-1.5">
          <Link2 className="w-3.5 h-3.5 text-slate-500 shrink-0" />
          <label htmlFor="todo-link" className="text-slate-500 shrink-0">
            Link to block
          </label>
          <select
            id="todo-link"
            data-testid="todo-link"
            value={effectiveLink}
            onChange={(e) => setLinkBlock(e.target.value)}
            className="flex-1 min-w-0 px-2 py-1.5 rounded-lg border border-slate-300 bg-white"
          >
            <option value="">Not linked (project-wide)</option>
            {blocks.map((b) => (
              <option key={b.id} value={b.id}>
                {b.topic}
              </option>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
};
