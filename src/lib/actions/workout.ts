"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { and, asc, eq, inArray, isNull, max, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import {
  exercise,
  personalRecord,
  post,
  routine,
  routineExercise,
  routineSet,
  workout,
  workoutExercise,
  workoutSet,
  type PrKind,
  type SetType,
} from "@/lib/db/schema";
import { getCurrentUser } from "@/lib/session";
import { isUuid } from "@/lib/uuid";
import { getPreviousSets, type PreviousSet } from "@/lib/queries/workout";
import { isBlobUrl } from "@/lib/blob";
import { isUniqueViolation } from "@/lib/join-code";
import { recalculatePersonalRecords } from "@/lib/records";
import { recordsSomething, sumSetTotals } from "@/lib/workout-totals";
import { estimate1RM } from "@/lib/utils";
import { isAssistedTracking, scoringLoadKg } from "@/lib/tracking";
import {
  bumpCoopProgress,
  bumpRevision,
  deleteBlock,
  deleteSet,
  insertBlocks,
  insertSet,
  lastSetValues,
  lockWorkout,
  orderBlocks,
  patchBlock,
  patchSets,
  swapBlock,
  type Outcome,
  type Tx,
} from "@/lib/workout-mutations";
import {
  blockSettingsSchema,
  setPatchSchema,
  workoutMetaSchema,
} from "@/lib/workout-op-schema";
import { grantAchievements } from "./achievements";
import type { ActionResult } from "./user";

/* -------------------------------------------------------------------------- */
/* Guards                                                                      */
/* -------------------------------------------------------------------------- */

type Denied = { error: string };
type WorkoutGrant = {
  me: NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>;
  workout: typeof workout.$inferSelect;
};

async function ownedWorkout(
  workoutId: string,
): Promise<Denied | WorkoutGrant> {
  const me = await getCurrentUser();
  if (!me) return { error: "Not signed in" };
  if (!isUuid(workoutId)) return { error: "Workout not found" };
  const [w] = await db
    .select()
    .from(workout)
    .where(and(eq(workout.id, workoutId), eq(workout.userId, me.id)))
    .limit(1);
  if (!w) return { error: "Workout not found" };
  return { me, workout: w };
}

/* -------------------------------------------------------------------------- */
/* Starting a workout                                                          */
/* -------------------------------------------------------------------------- */

export async function startEmptyWorkout(): Promise<
  ActionResult<{ workoutId: string }>
> {
  const me = await getCurrentUser();
  if (!me) return { ok: false, error: "Not signed in" };

  const existing = await activeWorkoutId(me.id);
  if (existing) return { ok: true, data: { workoutId: existing } };

  let workoutId: string;
  try {
    const [w] = await db
      .insert(workout)
      .values({
        userId: me.id,
        name: defaultWorkoutName(),
        gymId: me.homeGymId,
      })
      .returning({ id: workout.id });
    workoutId = w.id;
  } catch (err) {
    // `workout_one_active_idx` allows one live workout per user.
    if (!isUniqueViolation(err)) throw err;
    // Double tap: the other insert won. Hand back the workout it created
    // rather than surfacing a database error for something the user can't act on.
    const raced = await activeWorkoutId(me.id);
    if (!raced) throw err;
    workoutId = raced;
  }

  revalidatePath("/", "layout");
  return { ok: true, data: { workoutId } };
}

/**
 * Materialise a routine into a live workout. `loadMultiplier` implements the
 * deload/overload feature: prescribed weights are scaled once, at copy time,
 * so the user sees the adjusted target rather than doing mental arithmetic.
 */
export async function startWorkoutFromRoutine(
  routineId: string,
  loadMultiplier = 1,
): Promise<ActionResult<{ workoutId: string }>> {
  const me = await getCurrentUser();
  if (!me) return { ok: false, error: "Not signed in" };

  const mult = z.number().min(0.3).max(2).catch(1).parse(loadMultiplier);

  const existing = await activeWorkoutId(me.id);
  if (existing) return { ok: false, error: "You already have a workout running" };

  const [r] = await db
    .select()
    .from(routine)
    .where(eq(routine.id, routineId))
    .limit(1);
  if (!r) return { ok: false, error: "Routine not found" };
  if (r.userId !== me.id && !r.isPublic) {
    return { ok: false, error: "That routine is private" };
  }

  let res: string;
  try {
    res = await db.transaction(async (tx) => {
      const [w] = await tx
        .insert(workout)
        .values({
          userId: me.id,
          routineId: r.id,
          name: r.name,
          gymId: me.homeGymId,
          loadMultiplier: mult,
        })
        .returning({ id: workout.id });

      // Read the whole routine in two queries, then write it in two — rather
      // than three round trips per exercise. A 50-exercise routine was ~150
      // sequential round trips inside one transaction, which is minutes of
      // connection time on a cold Neon and a real timeout risk.
      const res_ = await tx
        .select()
        .from(routineExercise)
        .where(eq(routineExercise.routineId, r.id))
        .orderBy(asc(routineExercise.position));

      if (!res_.length) return w.id;

      const rsets = await tx
        .select()
        .from(routineSet)
        .where(
          inArray(
            routineSet.routineExerciseId,
            res_.map((re) => re.id),
          ),
        )
        .orderBy(asc(routineSet.position));

      const inserted = await tx
        .insert(workoutExercise)
        .values(
          res_.map((re) => ({
            workoutId: w.id,
            exerciseId: re.exerciseId,
            position: re.position,
            notes: re.notes,
            restSeconds: re.restSeconds ?? me.defaultRestSeconds,
            supersetGroup: re.supersetGroup,
            intervalWorkSeconds: re.intervalWorkSeconds,
            intervalRestSeconds: re.intervalRestSeconds,
          })),
        )
        .returning({ id: workoutExercise.id, position: workoutExercise.position });

      // Map back by position: `returning` order isn't guaranteed, but position
      // is unique within this workout and came straight from the routine.
      const weByPosition = new Map(inserted.map((x) => [x.position, x.id]));
      const rows = rsets.flatMap((rs) => {
        const re = res_.find((x) => x.id === rs.routineExerciseId);
        const weId = re ? weByPosition.get(re.position) : undefined;
        if (!weId) return [];
        return [
          {
            workoutExerciseId: weId,
            position: rs.position,
            setType: rs.setType,
            // Scaled targets, pre-filled but not yet completed.
            weightKg:
              rs.targetWeightKg != null
                ? Math.round(rs.targetWeightKg * mult * 100) / 100
                : null,
            reps: rs.targetReps,
            seconds: rs.targetSeconds,
            distanceM: rs.targetDistanceM,
            // The prescribed effort is *not* pre-filled into `rpe`. Weight and
            // reps can be, because they land in text inputs that visibly are
            // targets you type over; RPE has no input, only the result-shaped
            // `@8` subscript, so pre-filling it there claimed the lifter had
            // rated a set they hadn't performed. It goes in its own column and
            // the row renders it as `→8`.
            rpe: null,
            targetRpe: rs.targetRpe,
            completedAt: null,
          },
        ];
      });

      if (rows.length) await tx.insert(workoutSet).values(rows);

      return w.id;
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      return { ok: false, error: "You already have a workout running" };
    }
    throw err;
  }

  revalidatePath("/", "layout");
  return { ok: true, data: { workoutId: res } };
}

async function activeWorkoutId(userId: string) {
  const [row] = await db
    .select({ id: workout.id })
    .from(workout)
    .where(and(eq(workout.userId, userId), isNull(workout.endedAt)))
    .limit(1);
  return row?.id ?? null;
}

function defaultWorkoutName() {
  const h = new Date().getHours();
  if (h < 11) return "Morning Workout";
  if (h < 17) return "Afternoon Workout";
  if (h < 22) return "Evening Workout";
  return "Night Workout";
}

/* -------------------------------------------------------------------------- */
/* Editing a live workout                                                      */
/* -------------------------------------------------------------------------- */

/** Shape the workout screen needs to render a newly added exercise. */
export type AddedExercise = {
  id: string;
  exerciseId: string;
  position: number;
  name: string;
  primaryMuscle: string;
  equipment: string;
  trackingType: string;
  restSeconds: number | null;
  setId: string;
};

const FINISHED_ERROR = "That workout is already finished";

/**
 * Run one change against a live workout.
 *
 * The screen itself no longer calls the actions below: it queues its changes
 * and `POST /api/workout/sync` replays them through the same functions
 * (`lib/workout-mutations.ts`), because a server action has no timeout, no
 * retry and an id that changes with every deploy. These stay for tabs that
 * were open across the one that changed it.
 *
 * Locking the row is what serialises against a finish. A finished workout's
 * totals, records and `pr_count` were written from the rows it had then, so
 * changing the rows afterwards would leave the counters describing sets that
 * no longer exist. Deliberate corrections go through `history-edit.ts`, which
 * re-derives them in the same transaction.
 */
async function changeLive<T>(
  find: { workoutId: string } | { blockId: string } | { setId: string },
  missing: string,
  run: (tx: Tx, grant: WorkoutGrant) => Promise<ActionResult<T>>,
  { evenIfFinished = false, countsForCoop = false } = {},
): Promise<ActionResult<T>> {
  const me = await getCurrentUser();
  if (!me) return { ok: false, error: "Not signed in" };
  const id = Object.values(find)[0];
  if (!isUuid(id)) return { ok: false, error: missing };

  return db.transaction(async (tx) => {
    let workoutId: string | undefined = id;
    if ("blockId" in find) {
      const [row] = await tx
        .select({ workoutId: workoutExercise.workoutId })
        .from(workoutExercise)
        .where(eq(workoutExercise.id, id))
        .limit(1);
      workoutId = row?.workoutId;
    } else if ("setId" in find) {
      const [row] = await tx
        .select({ workoutId: workoutExercise.workoutId })
        .from(workoutSet)
        .innerJoin(
          workoutExercise,
          eq(workoutExercise.id, workoutSet.workoutExerciseId),
        )
        .where(eq(workoutSet.id, id))
        .limit(1);
      workoutId = row?.workoutId;
    }
    // The lock carries the ownership check: somebody else's row isn't found.
    const w = workoutId ? await lockWorkout(tx, me.id, workoutId) : null;
    if (!w) return { ok: false as const, error: missing };
    if (w.endedAt && !evenIfFinished) {
      return { ok: false as const, error: FINISHED_ERROR };
    }
    const res = await run(tx, { me, workout: w });
    if (res.ok) {
      if (countsForCoop) await bumpCoopProgress(tx, w);
      await bumpRevision(tx, w.id);
    }
    return res;
  });
}

const asResult = (o: Outcome): ActionResult =>
  o.ok ? { ok: true } : { ok: false, error: o.error };

export async function addExercisesToWorkout(
  workoutId: string,
  exerciseIds: string[],
): Promise<ActionResult<{ added: AddedExercise[] }>> {
  if (!Array.isArray(exerciseIds) || !exerciseIds.every(isUuid)) {
    return { ok: false, error: "Exercise not found" };
  }
  return changeLive<{ added: AddedExercise[] }>(
    { workoutId },
    "Workout not found",
    async (tx, { me }) => {
      if (!exerciseIds.length) return { ok: true, data: { added: [] } };
      const added = await insertBlocks(
        tx,
        me.id,
        workoutId,
        exerciseIds.map((exerciseId) => ({
          blockId: randomUUID(),
          setId: randomUUID(),
          exerciseId,
          restSeconds: me.defaultRestSeconds,
        })),
      );
      return {
        ok: true,
        data: {
          added: added.map((a) => ({
            id: a.blockId,
            exerciseId: a.exerciseId,
            position: a.position,
            name: a.exercise.name,
            primaryMuscle: a.exercise.primaryMuscle as string,
            equipment: a.exercise.equipment as string,
            trackingType: a.exercise.trackingType as string,
            restSeconds: a.restSeconds,
            setId: a.setId,
          })),
        },
      };
    },
  );
}

export async function removeWorkoutExercise(
  workoutExerciseId: string,
): Promise<ActionResult> {
  return changeLive(
    { blockId: workoutExerciseId },
    "Not found",
    async (tx, { workout: w }) =>
      asResult(await deleteBlock(tx, w.id, workoutExerciseId)),
    { countsForCoop: true },
  );
}

/** What the workout screen needs to re-render a block after a swap. */
export type ReplacedExercise = {
  exerciseId: string;
  name: string;
  primaryMuscle: string;
  equipment: string;
  trackingType: string;
  /**
   * Sets in order, with whatever they hold after the swap — emptied, or
   * carried across intact. Returned in full rather than as bare ids so the
   * screen rebuilds the block the same way whichever happened, instead of
   * knowing which columns this action clears.
   */
  sets: ReplacedSet[];
  /**
   * Whether the logged values survived. The client asks for this; the server
   * decides, and refuses across a change of tracking type.
   */
  keptValues: boolean;
  previous: PreviousSet[];
};

export type ReplacedSet = {
  id: string;
  position: number;
  setType: SetType;
  weightKg: number | null;
  reps: number | null;
  seconds: number | null;
  distanceM: number | null;
  rpe: number | null;
  targetRpe: number | null;
  restSeconds: number | null;
  completed: boolean;
};

/**
 * Swap the movement on one block, keeping its position, rest, superset letter
 * and set count.
 *
 * The logged values are cleared *by default*, because they were performed on a
 * different exercise and leaving them would attribute someone's pull-up reps to
 * a lat pulldown in history, in the muscle-volume split and in the records
 * computed at finish. But that is only right when the two movements are
 * unrelated, and most replacements are not: a barbell row swapped for a
 * chest-supported row two sets in is the same work on a different handle, and
 * silently wiping those two sets is the app throwing away something the lifter
 * actually did. So the screen asks, and `keepValues` is the answer.
 *
 * The keep is refused across a change of tracking type whatever the client
 * says. The columns are simply different — carrying a weight×reps set onto a
 * timed movement would leave numbers in cells that movement doesn't have, and
 * an `assist_reps` load means the opposite of a `weight_reps` one, so the same
 * number would silently change meaning.
 *
 * The set *rows* survive either way — the user asked for "3 sets of this
 * instead", not for the block to be rebuilt, and a session carrying more sets
 * than the routine prescribed keeps all of them — and so does the exercise's
 * own "Previous" column, which is refetched for the new movement.
 *
 * Live workouts only. A finished workout's totals are denormalised onto the
 * row at finish, so mutating its sets here would leave them describing sets
 * that no longer exist.
 */
export async function replaceWorkoutExercise(
  workoutExerciseId: string,
  exerciseId: string,
  keepValues = false,
): Promise<ActionResult<ReplacedExercise>> {
  if (!isUuid(exerciseId)) return { ok: false, error: "Exercise not found" };
  return changeLive<ReplacedExercise>(
    { blockId: workoutExerciseId },
    "Not found",
    async (tx, { me, workout: w }) => {
      const { outcome, swapped } = await swapBlock(
        tx,
        me.id,
        w.id,
        workoutExerciseId,
        exerciseId,
        keepValues === true,
      );
      if (!outcome.ok || !swapped) {
        return { ok: false, error: outcome.ok ? "Not found" : outcome.error };
      }
      const { target, keptValues, sets } = swapped;
      const previous = await getPreviousSets(me.id, w.id, [target.id]);
      return {
        ok: true,
        data: {
          exerciseId: target.id,
          name: target.name,
          primaryMuscle: target.primaryMuscle,
          equipment: target.equipment,
          trackingType: target.trackingType,
          sets: sets.map((r) => ({
            id: r.id,
            position: r.position,
            setType: r.setType,
            weightKg: r.weightKg,
            reps: r.reps,
            seconds: r.seconds,
            distanceM: r.distanceM,
            rpe: r.rpe,
            targetRpe: r.targetRpe,
            restSeconds: r.restSeconds,
            completed: r.completedAt != null,
          })),
          keptValues,
          previous: previous.get(target.id) ?? [],
        },
      };
    },
    { countsForCoop: true },
  );
}

export async function reorderWorkoutExercises(
  workoutId: string,
  orderedIds: string[],
): Promise<ActionResult> {
  if (!Array.isArray(orderedIds) || !orderedIds.every(isUuid)) {
    return { ok: false, error: "Not found" };
  }
  return changeLive({ workoutId }, "Workout not found", async (tx) => {
    if (orderedIds.length) await orderBlocks(tx, workoutId, orderedIds);
    return { ok: true };
  });
}

export async function addSet(
  workoutExerciseId: string,
): Promise<ActionResult<{ setId: string }>> {
  return changeLive<{ setId: string }>(
    { blockId: workoutExerciseId },
    "Not found",
    async (tx, { workout: w }) => {
      const setId = randomUUID();
      const res = await insertSet(
        tx,
        w.id,
        workoutExerciseId,
        setId,
        // Carry the previous set's load forward — that's what people do.
        await lastSetValues(tx, workoutExerciseId),
      );
      return res.ok
        ? { ok: true, data: { setId } }
        : { ok: false, error: res.error };
    },
  );
}

export async function removeSet(setId: string): Promise<ActionResult> {
  return changeLive(
    { setId },
    "Set not found",
    async (tx, { workout: w }) => asResult(await deleteSet(tx, w.id, setId)),
    { countsForCoop: true },
  );
}

/**
 * Whether a set patch changes anything a finished workout's counters were
 * computed from. Only the effort rating may move after a finish through this
 * path — RPE feeds none of those figures.
 */
function changesScoredValues(p: Record<string, unknown>): boolean {
  return Object.entries(p).some(([k, v]) => k !== "rpe" && v !== undefined);
}

export async function updateSet(
  setId: string,
  patch: z.input<typeof setPatchSchema>,
): Promise<
  ActionResult<{
    setId: string;
    completedAt: string | null;
    estimated1rm: number | null;
  }>
> {
  const parsed = setPatchSchema.safeParse(patch);
  if (!parsed.success) return { ok: false, error: "Invalid set values" };

  return changeLive(
    { setId },
    "Set not found",
    async (tx, { workout: w }) => {
      const { outcome, rows } = await patchSets(
        tx,
        w.id,
        [setId],
        parsed.data,
        new Date(),
      );
      if (!outcome.ok) return { ok: false, error: outcome.error };
      return {
        ok: true,
        data: {
          setId,
          completedAt: rows[0].completedAt?.toISOString() ?? null,
          estimated1rm: rows[0].estimated1rm,
        },
      };
    },
    {
      evenIfFinished: !changesScoredValues(parsed.data),
      countsForCoop: true,
    },
  );
}

/**
 * Write the same values to several sets at once — the fill that carries a
 * typed weight or rep count down the empty sets below it. All of one workout's:
 * ids from anywhere else are ignored.
 */
export async function updateSets(
  setIds: string[],
  patch: z.input<typeof setPatchSchema>,
): Promise<ActionResult<{ updated: number }>> {
  // Bounded: this is a public POST endpoint like every other export here, and
  // a fill is at most a handful of sets in one exercise.
  const ids = z.array(z.string().uuid()).min(1).max(20).safeParse(setIds);
  if (!ids.success) return { ok: false, error: "Invalid set ids" };
  const parsed = setPatchSchema.omit({ completed: true }).safeParse(patch);
  if (!parsed.success) return { ok: false, error: "Invalid set values" };

  return changeLive(
    { setId: ids.data[0] },
    "Set not found",
    async (tx, { workout: w }) => {
      const { rows } = await patchSets(tx, w.id, ids.data, parsed.data, new Date());
      return { ok: true, data: { updated: rows.length } };
    },
    {
      evenIfFinished: !changesScoredValues(parsed.data),
      countsForCoop: true,
    },
  );
}

export async function updateWorkoutMeta(
  workoutId: string,
  patch: { name?: string; note?: string | null; gymId?: string | null },
): Promise<ActionResult> {
  const parsed = workoutMetaSchema.safeParse(patch);
  if (!parsed.success) return { ok: false, error: "Invalid values" };
  return changeLive(
    { workoutId },
    "Workout not found",
    async (tx) => {
      if (Object.values(parsed.data).some((v) => v !== undefined)) {
        await tx.update(workout).set(parsed.data).where(eq(workout.id, workoutId));
      }
      return { ok: true };
    },
    { evenIfFinished: true },
  );
}

export async function updateWorkoutExerciseSettings(
  workoutExerciseId: string,
  patch: z.input<typeof blockSettingsSchema>,
): Promise<ActionResult> {
  const parsed = blockSettingsSchema.safeParse(patch);
  if (!parsed.success) return { ok: false, error: "Invalid values" };
  return changeLive(
    { blockId: workoutExerciseId },
    "Not found",
    async (tx, { workout: w }) =>
      asResult(await patchBlock(tx, w.id, workoutExerciseId, parsed.data)),
  );
}

/* -------------------------------------------------------------------------- */
/* Finishing                                                                   */
/* -------------------------------------------------------------------------- */

export type FinishSummary = {
  workoutId: string;
  durationSeconds: number;
  totalVolumeKg: number;
  totalSets: number;
  totalReps: number;
  prs: { exerciseName: string; kind: PrKind; value: number; reps: number | null; weightKg: number | null }[];
  unlockedAchievements: { key: string; title: string; description: string; icon: string }[];
};

/**
 * What to do with sets the lifter planned but never ticked off.
 *
 * `delete` — they were noise; forget they existed. The historical default.
 * `complete` — the lifter did them but forgot to tick; count them for real.
 * `keep`     — they were genuinely skipped; record that the session was left
 *              unfinished rather than pretending the plan was the performance.
 */
export type UnfinishedSetsMode = "delete" | "complete" | "keep";

/**
 * Close out the workout: settle unticked sets, roll up totals, detect records,
 * grant achievements and publish to the feed. Everything the celebration
 * screen needs comes back in one payload so it can animate immediately.
 */
export async function finishWorkout(
  workoutId: string,
  opts: {
    shareToFeed?: boolean;
    caption?: string | null;
    photoUrl?: string | null;
    unfinishedSets?: UnfinishedSetsMode;
    /**
     * The caller's clock offset, for the two achievements that ask what time
     * of day it is. A Vercel function runs in UTC, so "before 7 a.m." judged on
     * the server clock was wrong for everyone not in Britain in winter. Never
     * stored — same posture as quick-log's.
     */
    tzOffsetMinutes?: number | null;
    /**
     * When Finish was tapped, for one that waited on the phone for signal.
     * Never later than now, and never before the last set it contains.
     */
    endedAt?: Date;
  } = {},
): Promise<ActionResult<FinishSummary>> {
  const guard = await ownedWorkout(workoutId);
  if ("error" in guard) return { ok: false, error: guard.error };
  const { me, workout: w } = guard;
  // Idempotent: a finish whose response was lost (gym wifi) has already
  // committed, and the retry must land on the celebration and the history
  // page — not on an error with no way forward but a reload.
  if (w.endedAt) return { ok: true, data: storedSummary(w) };

  const endedAt = await settledEnd(workoutId, w.startedAt, opts.endedAt);
  const durationSeconds = Math.max(
    1,
    Math.round((endedAt.getTime() - w.startedAt.getTime()) / 1000),
  );
  const prs: FinishSummary["prs"] = [];
  const photoUrl =
    opts.photoUrl && isBlobUrl(opts.photoUrl) ? opts.photoUrl : null;

  let totals: { totalVolumeKg: number; totalReps: number; totalSets: number };
  try {
    totals = await db.transaction(async (tx) => {
      // Claim the session before reading a single set. Two finishes racing (a
      // retry, a second device) both pass the `endedAt` check above; the row
      // lock makes the loser wait here and then match nothing, so records,
      // the post and achievements are written once. Reading the sets *after*
      // the claim also means no set write can land between what is counted
      // and what is stored — `updateSet` refuses once `ended_at` is set.
      const [claimed] = await tx
        .update(workout)
        .set({ endedAt, durationSeconds })
        .where(
          and(
            eq(workout.id, workoutId),
            eq(workout.userId, me.id),
            isNull(workout.endedAt),
          ),
        )
        .returning({ id: workout.id });
      if (!claimed) throw new AlreadyFinished();

      const wes = await tx
        .select({
          id: workoutExercise.id,
          exerciseId: workoutExercise.exerciseId,
          name: exercise.name,
          trackingType: exercise.trackingType,
        })
        .from(workoutExercise)
        .innerJoin(exercise, eq(exercise.id, workoutExercise.exerciseId))
        .where(eq(workoutExercise.workoutId, workoutId));

      const weIds = wes.map((r) => r.id);
      const sets = weIds.length
        ? await tx
            .select()
            .from(workoutSet)
            .where(inArray(workoutSet.workoutExerciseId, weIds))
        : [];

      // Settle the unticked sets before anything is counted, so totals, records
      // and the celebration all agree on what was actually performed.
      const mode: UnfinishedSetsMode = opts.unfinishedSets ?? "delete";
      const unticked = sets.filter((s) => s.completedAt == null);
      const promoted = mode === "complete" ? unticked.filter(recordsSomething) : [];
      // Empty rows are dropped even in "complete" mode — there is nothing to log.
      const abandoned =
        mode === "complete"
          ? unticked.filter((s) => !recordsSomething(s))
          : mode === "delete"
            ? unticked
            : [];

      const completed = [
        ...sets.filter((s) => s.completedAt != null),
        ...promoted.map((s) => ({ ...s, completedAt: endedAt })),
      ];
      // Throwing rolls the claim back with it: the session stays live.
      if (!completed.length) throw new NothingLogged();

      // Warm-ups are excluded from volume — counting them inflates every stat.
      // `sumSetTotals` owns that rule; quick-log writes the same counters.
      const scoring = completed.filter((s) => s.setType !== "warmup");
      const byWe = new Map(wes.map((r) => [r.id, r]));
      // The exercise's tracking type is what decides whether a set's weight column
      // is load or assistance, and a set only knows its `workout_exercise`.
      const trackingOf = (workoutExerciseId: string) =>
        byWe.get(workoutExerciseId)?.trackingType ?? "weight_reps";
      const { totalVolumeKg, totalReps } = sumSetTotals(
        completed.map((s) => ({ ...s, trackingType: trackingOf(s.workoutExerciseId) })),
      );

      if (abandoned.length) {
        await tx.delete(workoutSet).where(
          inArray(
            workoutSet.id,
            abandoned.map((s) => s.id),
          ),
        );
      }

      // Handful of rows in practice, and each needs its own 1RM, so a loop beats
      // building a CASE expression.
      for (const s of promoted) {
        // Same guard as `updateSet`: no load, no estimate. `estimate1RM` returns
        // 0 for a non-positive input, and a stored 0 is exactly the value `0016`
        // nulled out — "mark them done" on a bodyweight set used to write it.
        const est =
          !isAssistedTracking(trackingOf(s.workoutExerciseId)) &&
          s.weightKg != null &&
          s.reps != null &&
          s.weightKg > 0 &&
          s.reps > 0
            ? (s.estimated1rm ?? estimate1RM(s.weightKg, s.reps))
            : null;
        await tx
          .update(workoutSet)
          .set({ completedAt: endedAt, estimated1rm: est })
          .where(eq(workoutSet.id, s.id));
      }

      // Best candidate per exercise per record kind.
      const best = new Map<
        string,
        Record<PrKind, { value: number; setId: string; weightKg: number | null; reps: number | null } | null>
      >();

      for (const s of scoring) {
        const we = byWe.get(s.workoutExerciseId);
        if (!we) continue;
        const cur =
          best.get(we.exerciseId) ??
          ({ "1rm": null, weight: null, volume: null, reps: null } as Record<
            PrKind,
            { value: number; setId: string; weightKg: number | null; reps: number | null } | null
          >);

        // Assistance is not load, so it scores zero and the three weight-derived
        // kinds fall out on `consider`'s own `<= 0` guard — without which the
        // heaviest counterweight would be crowned as this exercise's best set.
        // Reps still count: more reps at the same assistance is a real result,
        // and it is the only record kind an assisted machine can set. Mirrors the
        // `CASE` in `recalculatePersonalRecords`, which rebuilds these rows.
        const load = scoringLoadKg(trackingOf(s.workoutExerciseId), s.weightKg);
        const e1 = load > 0 ? (s.estimated1rm ?? estimate1RM(load, s.reps ?? 0)) : 0;
        const vol = load * (s.reps ?? 0);

        const consider = (kind: PrKind, value: number) => {
          if (value <= 0) return;
          if (!cur[kind] || value > cur[kind]!.value) {
            // `weight_kg` on a record row is rendered as the load that set it, so
            // an assisted set contributes none — same as the rebuild's `CASE`.
            const weightKg = load > 0 ? s.weightKg : null;
            cur[kind] = { value, setId: s.id, weightKg, reps: s.reps };
          }
        };
        consider("1rm", e1);
        consider("weight", load);
        consider("volume", vol);
        consider("reps", s.reps ?? 0);

        best.set(we.exerciseId, cur);
      }

      for (const [exerciseId, kinds] of best) {
        const existing = await tx
          .select()
          .from(personalRecord)
          .where(
            and(
              eq(personalRecord.userId, me.id),
              eq(personalRecord.exerciseId, exerciseId),
            ),
          );
        const existingByKind = new Map(existing.map((r) => [r.kind, r]));

        for (const kind of ["1rm", "weight", "volume", "reps"] as PrKind[]) {
          const cand = kinds[kind];
          if (!cand) continue;
          const prev = existingByKind.get(kind);
          if (prev && cand.value <= prev.value + 0.01) continue;

          await tx
            .insert(personalRecord)
            .values({
              userId: me.id,
              exerciseId,
              kind,
              value: cand.value,
              weightKg: cand.weightKg,
              reps: cand.reps,
              workoutSetId: cand.setId,
              workoutId,
              achievedAt: endedAt,
            })
            .onConflictDoUpdate({
              target: [
                personalRecord.userId,
                personalRecord.exerciseId,
                personalRecord.kind,
              ],
              set: {
                value: cand.value,
                weightKg: cand.weightKg,
                reps: cand.reps,
                workoutSetId: cand.setId,
                workoutId,
                achievedAt: endedAt,
              },
            });

          // Only 1RM records are loud enough to celebrate; the rest would spam.
          if (kind === "1rm") {
            const name =
              wes.find((r) => r.exerciseId === exerciseId)?.name ?? "Exercise";
            prs.push({
              exerciseName: name,
              kind,
              value: cand.value,
              reps: cand.reps,
              weightKg: cand.weightKg,
            });
          }
        }
      }

      await tx
        .update(workout)
        .set({
          totalVolumeKg,
          totalSets: scoring.length,
          totalReps,
          prCount: prs.length,
          // Caller-supplied, so only accepted if it really is our blob store.
          ...(photoUrl ? { photoUrl } : {}),
        })
        .where(eq(workout.id, workoutId));

      if (opts.shareToFeed !== false) {
        await tx
          .insert(post)
          .values({
            userId: me.id,
            workoutId,
            caption: opts.caption?.trim() || null,
          })
          .onConflictDoNothing();
      }

      return { totalVolumeKg, totalReps, totalSets: scoring.length };
    });
  } catch (e) {
    if (e instanceof NothingLogged) {
      return { ok: false, error: "Log at least one set before finishing" };
    }
    if (e instanceof AlreadyFinished) {
      // Lost the race to a concurrent finish, which has committed by now.
      const [done] = await db
        .select()
        .from(workout)
        .where(eq(workout.id, workoutId))
        .limit(1);
      return done?.endedAt
        ? { ok: true, data: storedSummary(done) }
        : { ok: false, error: "Workout not found" };
    }
    throw e;
  }
  const { totalVolumeKg, totalReps, totalSets } = totals;

  // Everything below runs after the commit. The workout *is* saved by now, so
  // a failure here must not surface as "Couldn't save": the lifter would try
  // again, and a co-op room or a badge is not worth that.
  //
  // If this was a co-op session, end it once everyone has finished. The room
  // otherwise shows a finished lifter with a forever-ticking clock.
  if (w.coopSessionId) {
    try {
      await endCoopSessionIfAllFinished(w.coopSessionId);
    } catch (e) {
      console.error("finishWorkout: ending the co-op session failed", e);
    }
  }

  const tz =
    typeof opts.tzOffsetMinutes === "number" &&
    Number.isInteger(opts.tzOffsetMinutes) &&
    Math.abs(opts.tzOffsetMinutes) <= 840
      ? opts.tzOffsetMinutes
      : 0;
  let unlocked: FinishSummary["unlockedAchievements"] = [];
  try {
    unlocked = await grantAchievements(me.id, {
      finishedWorkoutAt: endedAt,
      tzOffsetMinutes: tz,
      workoutVolumeKg: totalVolumeKg,
      durationSeconds,
      newPrCount: prs.length,
      isCoop: w.coopSessionId != null,
    });
  } catch (e) {
    console.error("finishWorkout: granting achievements failed", e);
  }

  // Deliberately no revalidatePath here. Revalidating would re-render the
  // workout route, which now redirects (the workout has an endedAt), tearing
  // down the celebration overlay mid-animation. The client refreshes when the
  // user dismisses it.

  return {
    ok: true,
    data: {
      workoutId,
      durationSeconds,
      totalVolumeKg,
      totalSets,
      totalReps,
      prs,
      unlockedAchievements: unlocked,
    },
  };
}

async function settledEnd(workoutId: string, startedAt: Date, asked?: Date) {
  const now = Date.now();
  // This is a public endpoint: anything that isn't a date is simply "now".
  if (!(asked instanceof Date) || Number.isNaN(asked.getTime())) return new Date(now);
  const [{ last }] = await db
    .select({ last: max(workoutSet.completedAt) })
    .from(workoutSet)
    .innerJoin(
      workoutExercise,
      eq(workoutExercise.id, workoutSet.workoutExerciseId),
    )
    .where(eq(workoutExercise.workoutId, workoutId));
  const floor = Math.max(startedAt.getTime(), last?.getTime() ?? 0);
  return new Date(Math.min(now, Math.max(floor, asked.getTime())));
}

class AlreadyFinished extends Error {}
class NothingLogged extends Error {}

/**
 * A finished workout's summary from its stored counters — what a repeated
 * finish answers with. No records and no achievements: the call that really
 * finished it announced those, and announcing them twice would be a lie.
 */
function storedSummary(w: typeof workout.$inferSelect): FinishSummary {
  return {
    workoutId: w.id,
    durationSeconds: w.durationSeconds,
    totalVolumeKg: w.totalVolumeKg,
    totalSets: w.totalSets,
    totalReps: w.totalReps,
    prs: [],
    unlockedAchievements: [],
  };
}

/** Exercises touched by a workout — needed before it's deleted. */
async function exerciseIdsInWorkout(tx: Tx, workoutId: string) {
  const rows = await tx
    .selectDistinct({ exerciseId: workoutExercise.exerciseId })
    .from(workoutExercise)
    .where(eq(workoutExercise.workoutId, workoutId));
  return rows.map((r) => r.exerciseId);
}

export async function discardWorkout(workoutId: string): Promise<ActionResult> {
  const guard = await ownedWorkout(workoutId);
  if ("error" in guard) return { ok: false, error: guard.error };
  if (guard.workout.endedAt) {
    return { ok: false, error: "Finished workouts can't be discarded here" };
  }

  // An unfinished workout never contributed records, so no recalculation.
  await db.delete(workout).where(eq(workout.id, workoutId));
  revalidatePath("/", "layout");
  return { ok: true };
}

export async function deleteWorkout(workoutId: string): Promise<ActionResult> {
  const guard = await ownedWorkout(workoutId);
  if ("error" in guard) return { ok: false, error: guard.error };
  const userId = guard.me.id;

  await db.transaction(async (tx) => {
    // Capture the exercises first: the cascade takes the workout_exercise rows
    // with it, and the personal_record rows referencing this workout too.
    const exerciseIds = await exerciseIdsInWorkout(tx, workoutId);
    await tx.delete(workout).where(eq(workout.id, workoutId));
    await recalculatePersonalRecords(tx, userId, exerciseIds);
  });

  revalidatePath("/", "layout");
  return { ok: true };
}

/* -------------------------------------------------------------------------- */
/* Co-op counters                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Close a co-op session when its last participant finishes, so it stops
 * appearing as "in progress" on the launcher and blocking a fresh one.
 */
async function endCoopSessionIfAllFinished(coopSessionId: string) {
  const res = await db.execute<{ unfinished: number }>(sql`
    SELECT COUNT(*)::int AS unfinished
    FROM coop_participant cp
    LEFT JOIN workout w ON w.id = cp.workout_id
    WHERE cp.coop_session_id = ${coopSessionId}::uuid
      AND (cp.workout_id IS NULL OR w.ended_at IS NULL)
  `);

  if ((res.rows[0]?.unfinished ?? 0) > 0) return;

  await db.execute(sql`
    UPDATE coop_session SET ended_at = NOW()
    WHERE id = ${coopSessionId}::uuid AND ended_at IS NULL
  `);
}
