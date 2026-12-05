import * as m001 from './001_init.js';
import * as m002 from './002_todos.js';

/**
 * Ordered migrations. They are TypeScript modules (not .sql files) so they ship inside the
 * compiled output without a copy step. Never edit an applied migration; add a new one.
 */
export const MIGRATIONS: Array<{ id: string; sql: string }> = [m001, m002];
