import type { Todo } from '../../shared/types.js';

/** Typed errors the store raises. Callers never inspect driver error codes. */

export class StoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** The write's precondition no longer holds (stale or unknown base version). */
export class ConflictError extends StoreError {
  constructor(
    message: string,
    public readonly currentVersion: number
  ) {
    super(message);
  }
}

export class NotFoundError extends StoreError {}

/** Input violated a domain rule (bad coordinates, missing name, ...). */
export class ValidationError extends StoreError {}

/** The database cannot be reached or is not ready. */
export class StoreUnavailableError extends StoreError {}

/** A todo changed since the version the caller based its write on; `current` is what it is now. */
export class TodoConflictError extends ConflictError {
  constructor(public readonly current: Todo) {
    super('This todo was changed by someone else since you loaded it.', current.version);
  }
}
