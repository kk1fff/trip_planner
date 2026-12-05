import React from 'react';
import { ListChecks } from 'lucide-react';
import type { Todo, TripBlock } from '../../shared/types';
import { AddTodo, TodoRows, type TodoActions } from './TodoList';

/** The "Todos for this block" section of the block editor. */
export const BlockTodos: React.FC<{
  block: TripBlock;
  blocks: TripBlock[];
  todos: Todo[];
  actions: TodoActions;
  onOpenAll: () => void;
}> = ({ block, blocks, todos, actions, onOpenAll }) => {
  const mine = todos.filter((t) => t.blockId === block.id);
  const open = mine.filter((t) => !t.done).length;
  return (
    <section data-testid="block-todos" className="mx-3 mb-3 rounded-xl border border-amber-200 bg-amber-50/30">
      <div className="flex items-center gap-1.5 px-2.5 py-1.5 border-b border-amber-100 text-xs font-semibold text-slate-900">
        <ListChecks className="w-3.5 h-3.5 text-amber-600" />
        Todos for this block
        <span className="px-1.5 rounded-full bg-amber-100 text-amber-700 border border-amber-200 text-[10px] font-bold leading-4">
          {open} open
        </span>
        <span className="flex-1" />
        <button
          type="button"
          onClick={onOpenAll}
          className="px-1.5 py-px rounded-md bg-blue-50 text-blue-700 hover:bg-blue-100 text-[11px] font-medium cursor-pointer border-0"
        >
          View all in project →
        </button>
      </div>
      <div className="p-1.5 space-y-1.5">
        <TodoRows
          todos={mine}
          blocks={blocks}
          showBlockLink={false}
          actions={actions}
          emptyText="No todos for this block yet."
        />
        <AddTodo placeholder="Add a todo for this block…" onAdd={(title) => actions.create(title, block.id)} testId="block-todo-add" />
      </div>
    </section>
  );
};
