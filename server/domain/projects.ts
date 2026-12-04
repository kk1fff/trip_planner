import type { Project } from '../../shared/types.js';
import {
  ISO_DATE_RE,
  addDaysIso,
  getTodayDateStr,
  normalizeTimezone,
} from '../../shared/timezone.js';

export interface ProjectFields {
  name: string;
  description: string;
  homeTimezone: string;
  dates: string[];
}

export interface NewProjectInput {
  name?: string;
  description?: string;
  homeTimezone?: string;
  startDate?: string;
  numDays?: number;
  dates?: string[];
}

export interface ProjectPatch {
  name?: string;
  description?: string;
  homeTimezone?: string;
  dates?: string[];
}

function cleanDates(dates: string[]): string[] {
  return Array.from(new Set(dates.filter((d) => ISO_DATE_RE.test(d)))).sort();
}

export function buildNewProject(input: NewProjectInput): ProjectFields {
  const homeTimezone = normalizeTimezone(input.homeTimezone, 'Asia/Tokyo');
  let dates: string[] = [];

  if (input.dates && input.dates.length > 0) {
    dates = cleanDates(input.dates);
  } else {
    const start =
      input.startDate && ISO_DATE_RE.test(input.startDate)
        ? input.startDate
        : getTodayDateStr(homeTimezone);
    const numDays = Math.max(1, Math.min(30, Math.round(input.numDays ?? 3)));
    for (let i = 0; i < numDays; i++) dates.push(addDaysIso(start, i));
  }
  if (dates.length === 0) {
    const start = getTodayDateStr(homeTimezone);
    dates = [start, addDaysIso(start, 1), addDaysIso(start, 2)];
  }
  return {
    name: input.name?.trim() || 'Untitled Trip',
    description: input.description?.trim() ?? '',
    homeTimezone,
    dates,
  };
}

export function applyProjectPatch(current: Project, patch: ProjectPatch): ProjectFields {
  const name = patch.name !== undefined ? patch.name.trim() || current.name : current.name;
  const description = patch.description !== undefined ? patch.description : current.description;
  const homeTimezone =
    patch.homeTimezone !== undefined
      ? normalizeTimezone(patch.homeTimezone, current.homeTimezone)
      : current.homeTimezone;
  let dates = current.dates;
  if (patch.dates !== undefined) {
    if (!Array.isArray(patch.dates)) {
      throw new Error('dates must be an array of YYYY-MM-DD strings.');
    }
    const cleaned = cleanDates(patch.dates);
    if (cleaned.length > 0) dates = cleaned;
  }
  return { name, description, homeTimezone, dates };
}
