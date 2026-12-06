/**
 * The bottom sheet. Levels: 0 folded (nothing selected, nothing on screen), 1 peek bar,
 * 2 map open, 3 details open (map shrunk to a strip). Going deeper is always one step at a time.
 */
export type SheetLevel = 0 | 1 | 2 | 3;

export interface SheetState {
  /** Selected node key, or null. */
  sel: string | null;
  level: SheetLevel;
}

export type SheetAction =
  /** Tap an item in the list: the selected one folds everything, another one selects. */
  | { type: 'tap'; key: string }
  /** Choose an item without toggling (map pin, prev/next). */
  | { type: 'select'; key: string }
  | { type: 'up' }
  | { type: 'down' }
  /** The title in the peek bar: peek <-> map, details -> map. */
  | { type: 'toggleMap' }
  | { type: 'fold' }
  /** Put back a state that was saved earlier (already passed through normalizeSheet). */
  | { type: 'restore'; state: SheetState };

export const FOLDED: SheetState = { sel: null, level: 0 };

/** Makes any (possibly restored) state consistent. */
export function normalizeSheet(sel: string | null | undefined, level: unknown, exists: (key: string) => boolean = () => true): SheetState {
  if (!sel || !exists(sel)) return FOLDED;
  const n = typeof level === 'number' && Number.isInteger(level) ? level : 1;
  return { sel, level: Math.min(3, Math.max(1, n)) as SheetLevel };
}

export function sheetReducer(state: SheetState, action: SheetAction): SheetState {
  switch (action.type) {
    case 'tap':
      if (state.sel === action.key) return FOLDED;
      return { sel: action.key, level: state.level === 0 ? 1 : state.level };
    case 'select':
      return { sel: action.key, level: state.level === 0 ? 1 : state.level };
    case 'up':
      if (state.sel === null) return state;
      return { sel: state.sel, level: Math.min(3, state.level + 1) as SheetLevel };
    case 'down':
      if (state.sel === null) return FOLDED;
      if (state.level <= 1) return FOLDED;
      return { sel: state.sel, level: (state.level - 1) as SheetLevel };
    case 'toggleMap':
      if (state.sel === null) return state;
      return { sel: state.sel, level: state.level === 2 ? 1 : 2 };
    case 'fold':
      return FOLDED;
    case 'restore':
      return action.state;
  }
}

/** What the "down" control looks like at this level. */
export function downControl(level: SheetLevel): 'close' | 'collapse' {
  return level <= 1 ? 'close' : 'collapse';
}

/** Interpret a vertical swipe on the bar (dy < 0 is upward). Returns null when too small. */
export function swipeAction(dy: number, threshold = 24): SheetAction | null {
  if (dy <= -threshold) return { type: 'up' };
  if (dy >= threshold) return { type: 'down' };
  return null;
}
