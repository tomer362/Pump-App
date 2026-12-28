import type { ExerciseBatch } from "@/lib/actions/exercise-search";
import {
  EXERCISE_RANKED_LIMIT,
  EXERCISE_RECENT_LIMIT,
  IMPORTED_HINT_LIMIT,
} from "@/lib/pagination";
import { RECENT_BONUS, rankMatches } from "@/lib/exercise-match";
import { tokenizeQuery } from "@/lib/exercise-search-terms";
import type {
  ExerciseFilters,
  ExerciseListItem,
  OfflineLibraryRow,
} from "@/lib/queries/exercise";

/* -------------------------------------------------------------------------- *
 * The exercise library, on this phone.
 *
 * The machine you wanted is taken and there is no signal: swapping the exercise
 * has to work anyway. So opening a workout keeps a slim copy of what this
 * lifter can pick from — names and what they need to be searched and logged,
 * no instructions — and the picker reads it when the server can't be reached.
 *
 * Searched by the same matcher the server uses, so the same words find the same
 * lifts in the same order.
 * -------------------------------------------------------------------------- */

const KEY = "pump.library";
const DAY_MS = 86_400_000;

type Stored = {
  v: 1;
  userId: string;
  at: number;
  rows: OfflineLibraryRow[];
};

let cached: Stored | null | undefined;

function read(): Stored | null {
  if (cached !== undefined) return cached;
  try {
    const s = JSON.parse(window.localStorage.getItem(KEY) ?? "null") as Stored | null;
    cached = s?.v === 1 && Array.isArray(s.rows) ? s : null;
  } catch {
    cached = null;
  }
  return cached;
}

/** At most daily, and only from the workout screen: it exists for that picker. */
export async function refreshOfflineLibrary(
  userId: string,
  fetchRows: () => Promise<OfflineLibraryRow[]>,
) {
  const have = read();
  if (have?.userId === userId && Date.now() - have.at < DAY_MS) return;
  const rows = await fetchRows();
  if (!rows.length) return;
  cached = { v: 1, userId, at: Date.now(), rows };
  try {
    window.localStorage.setItem(KEY, JSON.stringify(cached));
  } catch {
    /* No room. It still works for as long as the page is open. */
  }
}

export function clearOfflineLibrary() {
  cached = null;
  try {
    window.localStorage.removeItem(KEY);
  } catch {
    /* Nothing was stored, then. */
  }
}

const toItem = (r: OfflineLibraryRow): ExerciseListItem => ({
  id: r.id,
  name: r.name,
  primaryMuscle: r.primaryMuscle,
  equipment: r.equipment,
  trackingType: r.trackingType,
  isCustom: r.isCustom,
  isArchived: false,
  isImported: r.isImported,
  lastPerformedAt: r.lastPerformedAt == null ? null : new Date(r.lastPerformedAt),
});

/** What the search action would have answered. Pure; see the tests. */
export function searchLibrary(
  rows: OfflineLibraryRow[],
  filters: ExerciseFilters,
): ExerciseBatch {
  const inFilters = rows.filter(
    (r) =>
      (!filters.muscle || filters.muscle === "all" || r.primaryMuscle === filters.muscle) &&
      (!filters.equipment || filters.equipment === "all" || r.equipment === filters.equipment),
  );
  const tokens = tokenizeQuery(filters.query ?? "");
  const narrowed = tokens.length > 0 || inFilters.length < rows.length;
  const hidden = narrowed ? inFilters.filter((r) => r.isImported) : [];

  if (tokens.length === 0) {
    return {
      items: inFilters.filter((r) => !r.isImported).map(toItem),
      cursor: null,
      recent: inFilters
        .filter((r) => r.lastPerformedAt != null)
        .sort((a, b) => b.lastPerformedAt! - a.lastPerformedAt!)
        .slice(0, EXERCISE_RECENT_LIMIT)
        .map(toItem),
      imported: hidden.slice(0, IMPORTED_HINT_LIMIT + 1).map(toItem),
    };
  }

  const ranked = (pool: OfflineLibraryRow[], limit: number) =>
    rankMatches(tokens, pool, {
      limit,
      boost: (r) => (r.lastPerformedAt == null ? 0 : RECENT_BONUS),
    }).map(({ row, match }) => ({
      ...toItem(row),
      matchScore: match.score,
      ...(match.ranges.length ? { matchRanges: match.ranges } : null),
    }));
  return {
    // Something trained is findable whatever routine it arrived with.
    items: ranked(
      inFilters.filter((r) => !r.isImported || r.lastPerformedAt != null),
      EXERCISE_RANKED_LIMIT,
    ),
    cursor: null,
    recent: [],
    imported: ranked(hidden, IMPORTED_HINT_LIMIT + 1),
  };
}

/** Null when there is no copy, or the question is about managing the library
 *  rather than picking from it. */
export function searchOfflineLibrary(filters: ExerciseFilters): ExerciseBatch | null {
  if ((filters.scope ?? "available") !== "available") return null;
  const s = read();
  return s ? searchLibrary(s.rows, filters) : null;
}

/** Stand-ins for the curated alternatives, which stay on the server: the same
 *  muscle, logged the same way, most trained first. */
export function similarOffline(exerciseId: string, limit = 8): ExerciseListItem[] {
  const rows = read()?.rows ?? [];
  const source = rows.find((r) => r.id === exerciseId);
  if (!source) return [];
  return rows
    .filter(
      (r) =>
        r.id !== exerciseId &&
        !r.isImported &&
        r.primaryMuscle === source.primaryMuscle &&
        r.trackingType === source.trackingType,
    )
    .slice(0, limit)
    .map(toItem);
}
