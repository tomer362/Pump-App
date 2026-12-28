import "server-only";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { z } from "zod";
import type { db } from "@/lib/db";
import {
  coopParticipant,
  exercise,
  workout,
  workoutExercise,
  workoutSet,
} from "@/lib/db/schema";
import { canKeepValues } from "@/lib/workout-ops";
import type { blockSettingsSchema, setPatchSchema } from "@/lib/workout-op-schema";
import { isAssistedTracking, scoringLoadSql } from "@/lib/tracking";
import { estimate1RM } from "@/lib/utils";

/* -------------------------------------------------------------------------- *
 * Every write that can happen to a live workout, once.
 *
 * Two callers: the sync endpoint, which replays a phone's queue through these,
 * and the server actions in `actions/workout.ts`. Not a `"use server"` module —
 * these take a workout id on trust, and every export of one of those is a
 * public endpoint. The contract is that the caller holds the workout's row
 * lock (`lockWorkout`), which is what proves ownership, serialises against
 * `finishWorkout`, and makes the read-then-write in here safe.
 *
 * Everything is scoped to `workoutId` as well as to its own id, so an id from
 * another workout — or another lifter — simply isn't there.
 * -------------------------------------------------------------------------- */

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * `gone` is a row that isn't there: removed on another device, or hanging off
 * a change that was itself refused. The lifter has nothing to do about it, so
 * it is told apart from a refusal they should hear about.
 */
export type Outcome = { ok: true } | { ok: false; error: string; gone?: true };

const DONE: Outcome = { ok: true };
const gone = (error: string): Outcome => ({ ok: false, error, gone: true });

export async function lockWorkout(tx: Tx, userId: string, workoutId: string) {
  const [w] = await tx
    .select()
    .from(workout)
    .where(and(eq(workout.id, workoutId), eq(workout.userId, userId)))
    .limit(1)
    .for("update");
  return w ?? null;
}

export async function bumpRevision(tx: Tx, workoutId: string) {
  const [row] = await tx
    .update(workout)
    .set({ revision: sql`${workout.revision} + 1` })
    .where(eq(workout.id, workoutId))
    .returning({ revision: workout.revision });
  return row?.revision ?? 0;
}

/** The blocks of this workout, as a condition on `workout_set`. */
const inWorkout = (workoutId: string) => sql`${workoutSet.workoutExerciseId} IN (
  SELECT id FROM workout_exercise WHERE workout_id = ${workoutId}::uuid
)`;

async function hasBlock(tx: Tx, workoutId: string, blockId: string) {
  const [row] = await tx
    .select({ id: workoutExercise.id })
    .from(workoutExercise)
    .where(
      and(eq(workoutExercise.id, blockId), eq(workoutExercise.workoutId, workoutId)),
    )
    .limit(1);
  return row != null;
}

/** Built-ins plus the lifter's own; a stranger's custom id resolves to nothing. */
const visibleTo = (userId: string) =>
  or(isNull(exercise.ownerId), eq(exercise.ownerId, userId));

/* -------------------------------------------------------------------------- */
/* Sets                                                                        */
/* -------------------------------------------------------------------------- */

/** Patch key → column name, for the one raw UPDATE below. */
const SET_COLUMN = {
  weightKg: "weight_kg",
  reps: "reps",
  seconds: "seconds",
  distanceM: "distance_m",
  rpe: "rpe",
  restSeconds: "rest_seconds",
  setType: "set_type",
} as const;

export type PatchedSet = {
  id: string;
  completedAt: Date | null;
  estimated1rm: number | null;
};

/**
 * Write the same values to one set or several — a tick, a corrected number, or
 * the fill that carries a typed weight down the empty sets below it.
 *
 * One UPDATE whatever the count: this is the mid-workout hot path.
 */
export async function patchSets(
  tx: Tx,
  workoutId: string,
  setIds: string[],
  patch: z.infer<typeof setPatchSchema>,
  at: Date,
): Promise<{ outcome: Outcome; rows: PatchedSet[] }> {
  const rows = await tx
    .select({
      id: workoutSet.id,
      weightKg: workoutSet.weightKg,
      reps: workoutSet.reps,
      completedAt: workoutSet.completedAt,
      trackingType: exercise.trackingType,
    })
    .from(workoutSet)
    .innerJoin(workoutExercise, eq(workoutExercise.id, workoutSet.workoutExerciseId))
    .innerJoin(exercise, eq(exercise.id, workoutExercise.exerciseId))
    .where(
      and(inArray(workoutSet.id, setIds), eq(workoutExercise.workoutId, workoutId)),
    );
  if (!rows.length) return { outcome: gone("Set not found"), rows: [] };

  const { completed, ...values } = patch;
  const next = rows.map((r) => {
    const weightKg = values.weightKg !== undefined ? values.weightKg : r.weightKg;
    const reps = values.reps !== undefined ? values.reps : r.reps;
    return {
      id: r.id,
      // An assisted machine's weight column is the counterweight, so there is
      // no 1RM to estimate from it — a stored estimate would be a maximum over
      // "how much help did you need". Null keeps it out of the record rebuild
      // too, which reads this column.
      //
      // `> 0` on both, matching `quickLogSet`: `estimate1RM` returns 0 rather
      // than null for a non-positive input, and a stored 0 is
      // indistinguishable from a real estimate downstream — it printed "0 kg"
      // on the exercise chart and pinned the trend line to the floor.
      estimated1rm:
        weightKg != null &&
        reps != null &&
        weightKg > 0 &&
        reps > 0 &&
        !isAssistedTracking(r.trackingType)
          ? estimate1RM(weightKg, reps)
          : null,
      // The first tick is when the set was done; ticking it again isn't.
      completedAt:
        completed === undefined
          ? r.completedAt
          : completed
            ? (r.completedAt ?? at)
            : null,
    };
  });

  const columns = Object.entries(values)
    .filter(([, v]) => v !== undefined)
    .map(
      ([key, v]) =>
        sql`${sql.identifier(SET_COLUMN[key as keyof typeof SET_COLUMN])} = ${v}, `,
    );

  // `toISOString()` because that is how drizzle writes a zone-less timestamp:
  // the stored value is the UTC clock.
  await tx.execute(sql`
    UPDATE ${workoutSet}
    SET ${sql.join(columns, sql``)}estimated_1rm = v.est, completed_at = v.done
    FROM (VALUES ${sql.join(
      next.map(
        (n) =>
          sql`(${n.id}::uuid, ${n.estimated1rm}::real, ${n.completedAt?.toISOString() ?? null}::timestamp)`,
      ),
      sql`, `,
    )}) AS v(id, est, done)
    WHERE ${workoutSet.id} = v.id
  `);
  return { outcome: DONE, rows: next };
}

export type NewSetValues = {
  weightKg?: number | null;
  reps?: number | null;
  seconds?: number | null;
  distanceM?: number | null;
  targetRpe?: number | null;
  restSeconds?: number | null;
};

/** Append a set under the id the phone already drew it with. */
export async function insertSet(
  tx: Tx,
  workoutId: string,
  blockId: string,
  setId: string,
  values: NewSetValues,
): Promise<Outcome> {
  if (!(await hasBlock(tx, workoutId, blockId))) return gone("Exercise not found");
  const inserted = await tx
    .insert(workoutSet)
    .values({
      ...values,
      id: setId,
      workoutExerciseId: blockId,
      position: sql`(SELECT COALESCE(MAX(position), -1) + 1 FROM workout_set WHERE workout_exercise_id = ${blockId}::uuid)`,
      setType: "normal",
      // An appended set hasn't been performed, so nothing has rated it.
      rpe: null,
    })
    .onConflictDoNothing()
    .returning({ id: workoutSet.id });
  // Ids are minted at random on the phone. One that is already taken is either
  // a set of this block that got here another way, or not ours to touch.
  return inserted.length ? DONE : gone("Set already exists");
}

/** The load an appended set starts from when the caller didn't say. */
export async function lastSetValues(
  tx: Tx,
  blockId: string,
): Promise<Required<NewSetValues>> {
  const [last] = await tx
    .select()
    .from(workoutSet)
    .where(eq(workoutSet.workoutExerciseId, blockId))
    .orderBy(sql`${workoutSet.position} DESC`)
    .limit(1);
  return {
    weightKg: last?.weightKg ?? null,
    reps: last?.reps ?? null,
    seconds: last?.seconds ?? null,
    distanceM: last?.distanceM ?? null,
    // The prescription carries forward, and so does a rest override: a set
    // appended after one pushed to 3m is the next set of that same heavy
    // pattern, not a return to the exercise's default.
    targetRpe: last?.targetRpe ?? null,
    restSeconds: last?.restSeconds ?? null,
  };
}

export async function deleteSet(
  tx: Tx,
  workoutId: string,
  setId: string,
): Promise<Outcome> {
  const [row] = await tx
    .delete(workoutSet)
    .where(and(eq(workoutSet.id, setId), inWorkout(workoutId)))
    .returning({ blockId: workoutSet.workoutExerciseId });
  if (!row) return gone("Set not found");
  // Renumber so set indices stay 1..n with no gaps. One windowed UPDATE rather
  // than one per surviving set.
  await tx.execute(sql`
    UPDATE workout_set ws
    SET position = ranked.rn
    FROM (
      SELECT id, (ROW_NUMBER() OVER (ORDER BY position) - 1) AS rn
      FROM workout_set
      WHERE workout_exercise_id = ${row.blockId}::uuid
    ) ranked
    WHERE ws.id = ranked.id AND ws.position <> ranked.rn
  `);
  return DONE;
}

/* -------------------------------------------------------------------------- */
/* Exercises                                                                   */
/* -------------------------------------------------------------------------- */

export type NewBlock = {
  blockId: string;
  setId: string;
  exerciseId: string;
  restSeconds: number | null;
};

/**
 * Append exercises, each with one empty set so the row is usable at once.
 * Returns the ones that went in, in order: an id that doesn't resolve is
 * skipped rather than refusing the rest.
 */
export async function insertBlocks(
  tx: Tx,
  userId: string,
  workoutId: string,
  items: NewBlock[],
) {
  const exs = await tx
    .select()
    .from(exercise)
    .where(
      and(
        inArray(exercise.id, items.map((i) => i.exerciseId)),
        visibleTo(userId),
      ),
    );
  const byId = new Map(exs.map((e) => [e.id, e]));
  const wanted = items.filter((i) => byId.has(i.exerciseId));
  if (!wanted.length) return [];

  const [{ max }] = await tx
    .select({ max: sql<number>`COALESCE(MAX(${workoutExercise.position}), -1)::int` })
    .from(workoutExercise)
    .where(eq(workoutExercise.workoutId, workoutId));

  const inserted = await tx
    .insert(workoutExercise)
    .values(
      wanted.map((i, n) => ({
        id: i.blockId,
        workoutId,
        exerciseId: i.exerciseId,
        position: max + 1 + n,
        restSeconds: i.restSeconds,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: workoutExercise.id, position: workoutExercise.position });
  const positions = new Map(inserted.map((r) => [r.id, r.position]));
  const added = wanted.filter((i) => positions.has(i.blockId));
  if (!added.length) return [];

  await tx
    .insert(workoutSet)
    .values(
      added.map((i) => ({
        id: i.setId,
        workoutExerciseId: i.blockId,
        position: 0,
        setType: "normal" as const,
      })),
    )
    .onConflictDoNothing();

  return added.map((i) => ({
    ...i,
    position: positions.get(i.blockId)!,
    exercise: byId.get(i.exerciseId)!,
  }));
}

export async function deleteBlock(
  tx: Tx,
  workoutId: string,
  blockId: string,
): Promise<Outcome> {
  const rows = await tx
    .delete(workoutExercise)
    .where(
      and(eq(workoutExercise.id, blockId), eq(workoutExercise.workoutId, workoutId)),
    )
    .returning({ id: workoutExercise.id });
  return rows.length ? DONE : gone("Exercise not found");
}

/**
 * Swap the movement on one block, keeping its position, rest, superset letter
 * and set count. See `replaceWorkoutExercise` for why the logged values are
 * cleared unless they were asked for, and why asking isn't enough.
 */
export async function swapBlock(
  tx: Tx,
  userId: string,
  workoutId: string,
  blockId: string,
  exerciseId: string,
  keepValues: boolean,
) {
  const [outgoing] = await tx
    .select({ trackingType: exercise.trackingType })
    .from(workoutExercise)
    .innerJoin(exercise, eq(exercise.id, workoutExercise.exerciseId))
    .where(
      and(eq(workoutExercise.id, blockId), eq(workoutExercise.workoutId, workoutId)),
    )
    .limit(1);
  if (!outgoing) return { outcome: gone("Not found") };

  // Scoped exactly like every picker read: built-ins plus this user's own live
  // custom entries. An archived or someone else's id resolves to nothing.
  const [target] = await tx
    .select()
    .from(exercise)
    .where(
      and(eq(exercise.id, exerciseId), isNull(exercise.archivedAt), visibleTo(userId)),
    )
    .limit(1);
  if (!target) {
    const outcome: Outcome = { ok: false, error: "Exercise not found" };
    return { outcome };
  }

  // The server decides, never the client: `keepValues` is a request.
  const keptValues =
    keepValues && canKeepValues(outgoing.trackingType, target.trackingType);

  await tx
    .update(workoutExercise)
    .set({
      exerciseId: target.id,
      // Cues, seat heights and machine numbers belong to the old movement.
      notes: null,
      // Interval prescriptions are per-movement too, and a work/rest
      // countdown left running on a barbell lift is worse than no setting.
      intervalWorkSeconds: null,
      intervalRestSeconds: null,
    })
    .where(eq(workoutExercise.id, blockId));

  // Untouched when the values are being kept — including `estimated1rm`,
  // which stays correct precisely because weight, reps and the tracking type
  // are all unchanged. Recomputing it would arrive at the same number.
  if (!keptValues) {
    await tx
      .update(workoutSet)
      .set({
        weightKg: null,
        reps: null,
        seconds: null,
        distanceM: null,
        rpe: null,
        // The prescription belonged to the movement being swapped out — an
        // effort written for a barbell squat says nothing about the machine
        // that replaced it. Kept alongside the ratings when the two movements
        // are alike enough for the lifter to have said so.
        targetRpe: null,
        estimated1rm: null,
        completedAt: null,
      })
      .where(eq(workoutSet.workoutExerciseId, blockId));
  }

  const sets = await tx
    .select()
    .from(workoutSet)
    .where(eq(workoutSet.workoutExerciseId, blockId))
    .orderBy(asc(workoutSet.position));
  return { outcome: DONE, swapped: { target, keptValues, sets } };
}

export async function patchBlock(
  tx: Tx,
  workoutId: string,
  blockId: string,
  patch: z.infer<typeof blockSettingsSchema>,
): Promise<Outcome> {
  if (!(await hasBlock(tx, workoutId, blockId))) return gone("Not found");
  if (Object.values(patch).some((v) => v !== undefined)) {
    await tx
      .update(workoutExercise)
      .set(patch)
      .where(eq(workoutExercise.id, blockId));
  }
  // Rest set here means the *whole* exercise, so it clears the per-set
  // overrides underneath it. Without that, choosing 90s for an exercise where
  // set 2 had been pushed to 3m leaves that set at 3m and the setting looks
  // like it silently failed — and the two levels are indistinguishable in the
  // UI once the sheet is closed.
  if (patch.restSeconds !== undefined) {
    await tx
      .update(workoutSet)
      .set({ restSeconds: null })
      .where(eq(workoutSet.workoutExerciseId, blockId));
  }
  return DONE;
}

/**
 * One UPDATE rather than a round trip per exercise. An exercise the order
 * doesn't mention — added on another device since — goes after the ones it
 * does, in the order it already had, or two rows would share a position.
 */
export async function orderBlocks(tx: Tx, workoutId: string, blockIds: string[]) {
  await tx.execute(sql`
    UPDATE workout_exercise we
    SET position = ranked.rn
    FROM (
      SELECT x.id,
        (ROW_NUMBER() OVER (ORDER BY v.position NULLS LAST, x.position, x.id) - 1)::int AS rn
      FROM workout_exercise x
      LEFT JOIN (VALUES ${sql.join(
        blockIds.map((id, i) => sql`(${id}::uuid, ${i}::int)`),
        sql`, `,
      )}) AS v(id, position) ON v.id = x.id
      WHERE x.workout_id = ${workoutId}::uuid
    ) ranked
    WHERE we.id = ranked.id AND we.position <> ranked.rn
  `);
}

/* -------------------------------------------------------------------------- */
/* Co-op counters                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Keep the co-op participant row's denormalised counters current. The 3-second
 * poll reads only that row, so it must never need to join through sets.
 */
export async function bumpCoopProgress(
  tx: Tx,
  w: Pick<typeof workout.$inferSelect, "id" | "userId" | "coopSessionId">,
) {
  if (!w.coopSessionId) return;

  const res = await tx.execute<{
    sets: number;
    volume: number;
    // A raw `execute` bypasses drizzle's column mapping, so this arrives as
    // the driver's own representation — a string on `pg` — never a Date.
    last_at: string | Date | null;
  }>(sql`
    SELECT
      COUNT(*)::int AS sets,
      -- An assisted machine's weight column is help received, not load:
      -- the same rule sumSetTotals writes the workout's own total by.
      COALESCE(SUM(${sql.raw(scoringLoadSql("e", "ws"))} * COALESCE(ws.reps, 0)), 0)::real AS volume,
      MAX(ws.completed_at) AS last_at
    FROM ${workoutSet} ws
    JOIN ${workoutExercise} we ON we.id = ws.workout_exercise_id
    JOIN ${exercise} e ON e.id = we.exercise_id
    WHERE we.workout_id = ${w.id}::uuid
      AND ws.completed_at IS NOT NULL
      AND ws.set_type <> 'warmup'
  `);
  const agg = res.rows[0];

  await tx
    .update(coopParticipant)
    .set({
      setsCompleted: agg?.sets ?? 0,
      volumeKg: agg?.volume ?? 0,
      // Drizzle calls `.toISOString()` on whatever it's handed here, so the
      // string the driver returned has to become a Date first — without this
      // every completed set in a co-op session threw, and the write that
      // publishes your progress to the room never landed.
      lastSetAt: agg?.last_at ? new Date(agg.last_at) : null,
    })
    .where(
      and(
        eq(coopParticipant.coopSessionId, w.coopSessionId),
        eq(coopParticipant.userId, w.userId),
      ),
    );
}
