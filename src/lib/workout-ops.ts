import type { SetType } from "@/lib/db/schema";
import type { FullWorkout } from "@/lib/queries/workout";
import { recordsSomething, sumSetTotals } from "@/lib/workout-totals";

/* -------------------------------------------------------------------------- *
 * The live workout as a document, and the changes that can be made to it.
 *
 * Pure, like `lib/chart.ts` and `lib/set-input.ts`: the workout screen, the
 * outbox, the sync endpoint and vitest all import it. What the screen shows is
 * always
 *
 *     the last state the server confirmed  +  the changes it hasn't taken yet
 *
 * and `applyOp` is the only thing that does that sum — for a tap, and for
 * rebuilding the same screen after a reload with no signal — so the two can't
 * come to different answers.
 *
 * Every change carries *absolute* values ("reps is 8", never "one more rep")
 * and names its rows by ids minted here on the phone, which is what lets an
 * edit refer to a set the server hasn't heard of yet.
 * -------------------------------------------------------------------------- */

export type LiveSet = {
  id: string;
  position: number;
  setType: SetType;
  weightKg: number | null;
  reps: number | null;
  seconds: number | null;
  distanceM: number | null;
  /** What it felt like, rated by the lifter. */
  rpe: number | null;
  /** What the routine prescribed. Rendered as `→8`, never as a rating. */
  targetRpe: number | null;
  /** Rest after this set, overriding the exercise's. Null inherits. */
  restSeconds: number | null;
  completed: boolean;
  /** Epoch ms. Which exercise was worked last is read off it after a reload. */
  completedAt: number | null;
};

export type LivePrevious = {
  weightKg: number | null;
  reps: number | null;
  seconds: number | null;
  setType: string;
};

export type LiveBlock = {
  id: string;
  exerciseId: string;
  name: string;
  primaryMuscle: string;
  equipment: string;
  trackingType: string;
  notes: string | null;
  restSeconds: number | null;
  supersetGroup: string | null;
  intervalWorkSeconds: number | null;
  intervalRestSeconds: number | null;
  previous: LivePrevious[];
  sets: LiveSet[];
};

export type LiveDoc = {
  name: string;
  note: string | null;
  blocks: LiveBlock[];
};

/** What a block needs to know about its movement. */
export type LiveExercise = {
  id: string;
  name: string;
  primaryMuscle: string;
  equipment: string;
  trackingType: string;
};

export type SetValues = {
  weightKg?: number | null;
  reps?: number | null;
  seconds?: number | null;
  distanceM?: number | null;
  rpe?: number | null;
  restSeconds?: number | null;
  setType?: SetType;
  completed?: boolean;
};

export type BlockSettings = {
  restSeconds?: number | null;
  notes?: string | null;
  supersetGroup?: string | null;
  intervalWorkSeconds?: number | null;
  intervalRestSeconds?: number | null;
};

/** Same meanings as `UnfinishedSetsMode` in `lib/actions/workout.ts`. */
export type UnfinishedMode = "delete" | "complete" | "keep";

export type FinishOptions = {
  shareToFeed: boolean;
  caption: string | null;
  photoUrl: string | null;
  unfinishedSets: UnfinishedMode;
  tzOffsetMinutes: number | null;
};

/** `at` is when it happened on the phone, in epoch ms. */
export type WorkoutOp =
  | { t: "set.patch"; at: number; setIds: string[]; patch: SetValues }
  | {
      t: "set.add";
      at: number;
      blockId: string;
      setId: string;
      values: Pick<
        LiveSet,
        "weightKg" | "reps" | "seconds" | "distanceM" | "targetRpe" | "restSeconds"
      >;
    }
  | { t: "set.remove"; at: number; setId: string }
  | {
      t: "block.add";
      at: number;
      items: {
        blockId: string;
        setId: string;
        restSeconds: number | null;
        exercise: LiveExercise;
      }[];
    }
  | { t: "block.remove"; at: number; blockId: string }
  | {
      t: "block.replace";
      at: number;
      blockId: string;
      exercise: LiveExercise;
      keepValues: boolean;
    }
  | { t: "block.settings"; at: number; blockId: string; patch: BlockSettings }
  | { t: "block.order"; at: number; blockIds: string[] }
  | { t: "meta"; at: number; patch: { name?: string; note?: string | null } }
  | { t: "finish"; at: number; options: FinishOptions }
  | { t: "discard"; at: number };

export type SequencedOp = { seq: number; op: WorkoutOp };

/** A change the server won't take, whatever happens next. */
export type SyncRefusal = { seq: number; error: string };

export type SyncSnapshot = { revision: number; doc: LiveDoc };

/** One batch may not hold the workout's row lock for long. */
export const MAX_BATCH = 50;

/* -------------------------------------------------------------------------- */
/* Applying                                                                    */
/* -------------------------------------------------------------------------- */

function mapBlock(
  doc: LiveDoc,
  blockId: string,
  fn: (b: LiveBlock) => LiveBlock,
): LiveDoc {
  return {
    ...doc,
    blocks: doc.blocks.map((b) => (b.id === blockId ? fn(b) : b)),
  };
}

/**
 * Whether the logged values may survive a swap. The two movements have to be
 * measured the same way: an `assist_reps` load means the opposite of a
 * `weight_reps` one. The server asks this same question and its answer wins.
 */
export function canKeepValues(fromTracking: string, toTracking: string) {
  return fromTracking === toTracking;
}

function patchSet(s: LiveSet, patch: SetValues, at: number): LiveSet {
  const { completed, ...values } = patch;
  const next: LiveSet = { ...s };
  for (const [k, v] of Object.entries(values)) {
    if (v !== undefined) (next as Record<string, unknown>)[k] = v;
  }
  if (completed !== undefined) {
    next.completed = completed;
    // The first tick is when the set was done; ticking it again isn't.
    next.completedAt = completed ? (s.completedAt ?? at) : null;
  }
  return next;
}

/**
 * Applying the same change twice leaves the same document, and a change to a
 * row that isn't there does nothing. Both happen: a reply can be lost after
 * the server saved, and another device can remove what this one is editing.
 */
export function applyOp(doc: LiveDoc, op: WorkoutOp): LiveDoc {
  switch (op.t) {
    case "set.patch": {
      const ids = new Set(op.setIds);
      return {
        ...doc,
        blocks: doc.blocks.map((b) =>
          b.sets.some((s) => ids.has(s.id))
            ? {
                ...b,
                sets: b.sets.map((s) =>
                  ids.has(s.id) ? patchSet(s, op.patch, op.at) : s,
                ),
              }
            : b,
        ),
      };
    }

    case "set.add":
      return mapBlock(doc, op.blockId, (b) =>
        b.sets.some((s) => s.id === op.setId)
          ? b
          : {
              ...b,
              sets: [
                ...b.sets,
                {
                  ...op.values,
                  id: op.setId,
                  position: b.sets.length,
                  setType: "normal",
                  // Never copied: an appended set hasn't been performed, so it
                  // can't already have felt like anything.
                  rpe: null,
                  completed: false,
                  completedAt: null,
                },
              ],
            },
      );

    case "set.remove":
      return {
        ...doc,
        blocks: doc.blocks.map((b) =>
          b.sets.some((s) => s.id === op.setId)
            ? {
                ...b,
                sets: b.sets
                  .filter((s) => s.id !== op.setId)
                  .map((s, i) => (s.position === i ? s : { ...s, position: i })),
              }
            : b,
        ),
      };

    case "block.add": {
      const have = new Set(doc.blocks.map((b) => b.id));
      return {
        ...doc,
        blocks: [
          ...doc.blocks,
          ...op.items
            .filter((i) => !have.has(i.blockId))
            .map((i): LiveBlock => ({
              id: i.blockId,
              exerciseId: i.exercise.id,
              name: i.exercise.name,
              primaryMuscle: i.exercise.primaryMuscle,
              equipment: i.exercise.equipment,
              trackingType: i.exercise.trackingType,
              notes: null,
              restSeconds: i.restSeconds,
              supersetGroup: null,
              intervalWorkSeconds: null,
              intervalRestSeconds: null,
              // Only the server knows; its snapshot fills this in.
              previous: [],
              sets: [
                {
                  id: i.setId,
                  position: 0,
                  setType: "normal",
                  weightKg: null,
                  reps: null,
                  seconds: null,
                  distanceM: null,
                  rpe: null,
                  targetRpe: null,
                  restSeconds: null,
                  completed: false,
                  completedAt: null,
                },
              ],
            })),
        ],
      };
    }

    case "block.remove":
      return { ...doc, blocks: doc.blocks.filter((b) => b.id !== op.blockId) };

    case "block.replace":
      return mapBlock(doc, op.blockId, (b) => {
        const keep =
          op.keepValues && canKeepValues(b.trackingType, op.exercise.trackingType);
        return {
          ...b,
          exerciseId: op.exercise.id,
          name: op.exercise.name,
          primaryMuscle: op.exercise.primaryMuscle,
          equipment: op.exercise.equipment,
          trackingType: op.exercise.trackingType,
          notes: null,
          intervalWorkSeconds: null,
          intervalRestSeconds: null,
          previous: b.exerciseId === op.exercise.id ? b.previous : [],
          sets: keep
            ? b.sets
            : b.sets.map((s) => ({
                ...s,
                weightKg: null,
                reps: null,
                seconds: null,
                distanceM: null,
                rpe: null,
                targetRpe: null,
                completed: false,
                completedAt: null,
              })),
        };
      });

    case "block.settings":
      return mapBlock(doc, op.blockId, (b) => {
        const next = { ...b };
        for (const [k, v] of Object.entries(op.patch)) {
          if (v !== undefined) (next as Record<string, unknown>)[k] = v;
        }
        // Rest here means the whole exercise, so the per-set overrides under
        // it go — or one of them would quietly keep winning.
        if (op.patch.restSeconds !== undefined) {
          next.sets = b.sets.map((s) =>
            s.restSeconds == null ? s : { ...s, restSeconds: null },
          );
        }
        return next;
      });

    case "block.order": {
      const byId = new Map(doc.blocks.map((b) => [b.id, b]));
      const named = op.blockIds.flatMap((id) => byId.get(id) ?? []);
      const listed = new Set(op.blockIds);
      // Anything this order doesn't mention (added on another device since)
      // keeps its place at the end rather than vanishing.
      return {
        ...doc,
        blocks: [...named, ...doc.blocks.filter((b) => !listed.has(b.id))],
      };
    }

    case "meta":
      return {
        ...doc,
        ...(op.patch.name !== undefined ? { name: op.patch.name } : {}),
        ...(op.patch.note !== undefined ? { note: op.patch.note } : {}),
      };

    // Neither changes what was lifted; ending is the outbox's business.
    case "finish":
    case "discard":
      return doc;
  }
}

export function applyOps(doc: LiveDoc, ops: readonly WorkoutOp[]): LiveDoc {
  return ops.reduce(applyOp, doc);
}

/* -------------------------------------------------------------------------- */
/* Merging                                                                     */
/* -------------------------------------------------------------------------- */

const sameIds = (a: string[], b: string[]) =>
  a.length === b.length && a.every((id, i) => id === b[i]);

/**
 * Fold `next` into `last` when the pair is indistinguishable from one change,
 * or return null. Only ever offered the *last* queued change, and only while
 * it has never been sent: reaching further back would reorder changes that
 * depend on each other, and rewriting one the server may already have would
 * leave the two sides believing different things under one number.
 */
export function mergeOps(last: WorkoutOp, next: WorkoutOp): WorkoutOp | null {
  if (last.t === "set.patch" && next.t === "set.patch") {
    if (!sameIds(last.setIds, next.setIds)) return null;
    // A tick carries its own time, so ticks stay separate changes.
    if (last.patch.completed !== undefined || next.patch.completed !== undefined) {
      return null;
    }
    return { ...next, patch: { ...last.patch, ...stripUndefined(next.patch) } };
  }
  if (last.t === "meta" && next.t === "meta") {
    return { ...next, patch: { ...last.patch, ...stripUndefined(next.patch) } };
  }
  if (last.t === "block.order" && next.t === "block.order") return next;
  if (
    last.t === "block.settings" &&
    next.t === "block.settings" &&
    last.blockId === next.blockId
  ) {
    return { ...next, patch: { ...last.patch, ...stripUndefined(next.patch) } };
  }
  return null;
}

function stripUndefined<T extends object>(o: T): T {
  return Object.fromEntries(
    Object.entries(o).filter(([, v]) => v !== undefined),
  ) as T;
}

/* -------------------------------------------------------------------------- */
/* From the server's row shape                                                 */
/* -------------------------------------------------------------------------- */

export function docFromWorkout(
  w: Pick<FullWorkout, "name" | "note" | "exercises">,
): LiveDoc {
  return {
    name: w.name,
    note: w.note,
    blocks: w.exercises.map((e) => ({
      id: e.id,
      exerciseId: e.exerciseId,
      name: e.name,
      primaryMuscle: e.primaryMuscle,
      equipment: e.equipment,
      trackingType: e.trackingType,
      notes: e.notes,
      restSeconds: e.restSeconds,
      supersetGroup: e.supersetGroup,
      intervalWorkSeconds: e.intervalWorkSeconds,
      intervalRestSeconds: e.intervalRestSeconds,
      previous: e.previous.map((p) => ({
        weightKg: p.weightKg,
        reps: p.reps,
        seconds: p.seconds,
        setType: p.setType,
      })),
      sets: e.sets.map((s) => ({
        id: s.id,
        position: s.position,
        setType: s.setType,
        weightKg: s.weightKg,
        reps: s.reps,
        seconds: s.seconds,
        distanceM: s.distanceM,
        rpe: s.rpe,
        targetRpe: s.targetRpe,
        restSeconds: s.restSeconds,
        completed: s.completedAt != null,
        completedAt: s.completedAt?.getTime() ?? null,
      })),
    })),
  };
}

/* -------------------------------------------------------------------------- */
/* Finishing without the server                                                */
/* -------------------------------------------------------------------------- */

export type LocalSummary = {
  durationSeconds: number;
  totalVolumeKg: number;
  totalSets: number;
  totalReps: number;
};

/**
 * The figures a finish can state with no signal: everything that is a sum over
 * this session. Records and achievements compare against history the phone
 * doesn't hold, so they are left for the server rather than guessed at.
 */
export function localSummary(
  doc: LiveDoc,
  startedAt: number,
  endedAt: number,
  mode: UnfinishedMode,
): LocalSummary {
  const counted = doc.blocks.flatMap((b) =>
    b.sets
      .filter(
        (s) =>
          s.completed || (mode === "complete" && recordsSomething(s)),
      )
      .map((s) => ({
        setType: s.setType,
        weightKg: s.weightKg,
        reps: s.reps,
        trackingType: b.trackingType,
        completedAt: new Date(s.completedAt ?? endedAt),
      })),
  );
  return {
    durationSeconds: Math.max(1, Math.round((endedAt - startedAt) / 1000)),
    ...sumSetTotals(counted),
  };
}

/* -------------------------------------------------------------------------- */
/* The wire                                                                    */
/* -------------------------------------------------------------------------- */

/** The server's own summary, structurally `FinishSummary`. */
export type SyncedSummary = LocalSummary & {
  workoutId: string;
  prs: {
    exerciseName: string;
    kind: "1rm" | "weight" | "volume" | "reps";
    value: number;
    reps: number | null;
    weightKg: number | null;
  }[];
  unlockedAchievements: {
    key: string;
    title: string;
    description: string;
    icon: string;
  }[];
};

export type SyncResponse =
  | {
      v: 1;
      status: "ok";
      /** Everything up to here has been dealt with, refusals included. */
      lastSeq: number;
      revision: number;
      refused: SyncRefusal[];
      /** Present whenever the phone couldn't work out the new state itself. */
      snapshot: SyncSnapshot | null;
    }
  | {
      v: 1;
      status: "finished";
      /** Null when it was finished elsewhere, and this phone didn't ask to. */
      summary: SyncedSummary | null;
      /** Changes that arrived too late to count. */
      lost: number;
    }
  /** Discarded — here, or on another device. */
  | { v: 1; status: "gone"; lost: number }
  | { v: 1; status: "signed_out" }
  /** Somebody else is signed in on this phone now. */
  | { v: 1; status: "wrong_user" };
