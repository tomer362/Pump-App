import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import type { WorkoutOp } from "@/lib/workout-ops";

/**
 * The phone's queue meeting the real database. What is being held here is
 * "exactly once, in order": a reply lost after the save, a stalled request
 * landing after its own retry, one bad change among good ones, and a finish
 * from another device all have to leave the rows a lifter would expect.
 */
let actingUserId = "";
vi.mock("next/cache", () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));
vi.mock("@/lib/session", () => ({
  getCurrentUser: async () => ({
    id: actingUserId,
    name: "Test Lifter",
    unit: "kg",
    defaultRestSeconds: 120,
    homeGymId: null,
  }),
}));

const { db } = await import("@/lib/db");
const { exercise, workout, workoutExercise, workoutSet, personalRecord } =
  await import("@/lib/db/schema");
const { startEmptyWorkout, finishWorkout, updateSet } = await import(
  "@/lib/actions/workout"
);
const { applySync } = await import("@/lib/workout-sync-apply");
const { applyOps, docFromWorkout } = await import("@/lib/workout-ops");
const { getFullWorkout } = await import("@/lib/queries/workout");
const { cleanup, makeExercise, makeUser } = await import("./helpers");

let userId = "";
let otherId = "";
let bench = "";
let row = "";
let plank = "";
let workoutId = "";
let clientId = "";
let seq = 0;

const now = () => Date.now();
const ex = (id: string, trackingType = "weight_reps") => ({
  id,
  name: "x",
  primaryMuscle: "chest",
  equipment: "barbell",
  trackingType,
});
const queued = (...ops: WorkoutOp[]) => ops.map((op) => ({ seq: ++seq, op }));

function send(
  ops: { seq: number; op: unknown }[],
  over: Partial<Parameters<typeof applySync>[1]> = {},
) {
  return applySync(actingUserId, {
    v: 1,
    userId: actingUserId,
    workoutId,
    clientId,
    now: now(),
    baseRevision: null,
    ops,
    ...over,
  });
}

const doc = async () => docFromWorkout((await getFullWorkout(workoutId))!);

/** One bench block with one set, already on the server. */
async function withBlock() {
  const blockId = randomUUID();
  const setId = randomUUID();
  await send(
    queued({
      t: "block.add",
      at: now(),
      items: [{ blockId, setId, restSeconds: 90, exercise: ex(bench) }],
    }),
  );
  return { blockId, setId };
}

const patch = (setId: string, p: object, at = now()): WorkoutOp => ({
  t: "set.patch",
  at,
  setIds: [setId],
  patch: p,
});
const finish = (at = now()): WorkoutOp => ({
  t: "finish",
  at,
  options: {
    shareToFeed: false,
    caption: null,
    photoUrl: null,
    unfinishedSets: "keep",
    tzOffsetMinutes: 0,
  },
});

beforeAll(async () => {
  userId = await makeUser();
  otherId = await makeUser();
  bench = await makeExercise();
  row = await makeExercise();
  plank = await makeExercise(undefined, { trackingType: "time" });
});
afterAll(() => cleanup([userId, otherId], [bench, row, plank]));
beforeEach(async () => {
  actingUserId = userId;
  await db.delete(workout).where(eq(workout.userId, userId));
  const res = await startEmptyWorkout();
  workoutId = (res.ok && res.data?.workoutId) || "";
  clientId = randomUUID();
  seq = 0;
});

describe("replaying a phone's queue", () => {
  it("builds rows from ids the phone minted, and edits them in the same batch", async () => {
    const [blockId, a, b] = [randomUUID(), randomUUID(), randomUUID()];
    const ops = queued(
      {
        t: "block.add",
        at: now(),
        items: [{ blockId, setId: a, restSeconds: 90, exercise: ex(bench) }],
      },
      patch(a, { weightKg: 100, reps: 5 }),
      patch(a, { completed: true }),
      {
        t: "set.add",
        at: now(),
        blockId,
        setId: b,
        values: { weightKg: 100, reps: 5, seconds: null, distanceM: null, targetRpe: 8, restSeconds: null },
      },
      patch(b, { reps: 4 }),
      { t: "block.settings", at: now(), blockId, patch: { notes: "seat 4", restSeconds: 60 } },
      { t: "meta", at: now(), patch: { name: "Push", note: "ok" } },
    );
    const res = await send(ops);
    expect(res).toMatchObject({ status: "ok", lastSeq: 7, refused: [] });

    const d = await doc();
    expect(d).toMatchObject({ name: "Push", note: "ok" });
    expect(d.blocks[0]).toMatchObject({ id: blockId, notes: "seat 4", restSeconds: 60 });
    expect(d.blocks[0].sets).toMatchObject([
      { id: a, weightKg: 100, reps: 5, completed: true, position: 0 },
      { id: b, reps: 4, targetRpe: 8, completed: false, position: 1 },
    ]);
  });

  it("agrees with what the phone was already showing", async () => {
    const { blockId, setId } = await withBlock();
    const before = await doc();
    const [b2, s2, s3] = [randomUUID(), randomUUID(), randomUUID()];
    const ops: WorkoutOp[] = [
      patch(setId, { weightKg: 60, reps: 8 }),
      patch(setId, { completed: true }),
      {
        t: "set.add",
        at: now(),
        blockId,
        setId: s3,
        values: { weightKg: 60, reps: 8, seconds: null, distanceM: null, targetRpe: null, restSeconds: 30 },
      },
      {
        t: "block.add",
        at: now(),
        items: [{ blockId: b2, setId: s2, restSeconds: null, exercise: ex(row) }],
      },
      { t: "block.order", at: now(), blockIds: [b2, blockId] },
      { t: "set.remove", at: now(), setId },
      { t: "block.settings", at: now(), blockId, patch: { restSeconds: 0 } },
      { t: "block.replace", at: now(), blockId, exercise: ex(plank, "time"), keepValues: true },
    ];
    await send(queued(...ops));
    const strip = (d: Awaited<ReturnType<typeof doc>>) =>
      d.blocks.map((b) => ({
        id: b.id,
        exerciseId: b.exerciseId,
        rest: b.restSeconds,
        sets: b.sets.map((s) => [s.id, s.position, s.weightKg, s.reps, s.restSeconds, s.completed]),
      }));
    expect(strip(await doc())).toEqual(strip(applyOps(before, ops)));
  });

  it("does nothing the second time a batch arrives", async () => {
    const { blockId, setId } = await withBlock();
    const ops = queued(patch(setId, { reps: 5 }), {
      t: "set.add",
      at: now(),
      blockId,
      setId: randomUUID(),
      values: { weightKg: null, reps: null, seconds: null, distanceM: null, targetRpe: null, restSeconds: null },
    });
    const first = await send(ops, { baseRevision: 1 });
    const again = await send(ops, { baseRevision: 1 });
    expect(first).toMatchObject({ status: "ok", snapshot: null, revision: 2 });
    // Behind now, so it is handed the state it missed the reply about.
    expect(again).toMatchObject({ status: "ok", revision: 2, lastSeq: 3, snapshot: { revision: 2 } });
    expect((await doc()).blocks[0].sets).toHaveLength(2);
  });

  it("ignores a stalled request that lands after newer changes", async () => {
    const { setId } = await withBlock();
    const old = queued(patch(setId, { reps: 5 }));
    await send([...old, ...queued(patch(setId, { reps: 8 }))]);
    await send(old);
    expect((await doc()).blocks[0].sets[0].reps).toBe(8);
  });

  it("serialises two copies of one batch sent at once", async () => {
    const { blockId } = await withBlock();
    const ops = queued({
      t: "set.add",
      at: now(),
      blockId,
      setId: randomUUID(),
      values: { weightKg: 1, reps: 1, seconds: null, distanceM: null, targetRpe: null, restSeconds: null },
    });
    await Promise.all([send(ops), send(ops), send(ops)]);
    expect((await doc()).blocks[0].sets).toHaveLength(2);
    expect((await getFullWorkout(workoutId))!.revision).toBe(2);
  });

  it("refuses one bad change and keeps the rest", async () => {
    const { setId } = await withBlock();
    const res = await send([
      ...queued(patch(setId, { weightKg: 80 }), patch(setId, { reps: 5000 })),
      ...queued(patch(setId, { reps: 6 })),
      { seq: ++seq, op: { t: "from-the-future" } },
    ]);
    expect(res).toMatchObject({ status: "ok", lastSeq: 5, refused: [{ seq: 3 }, { seq: 5 }] });
    expect(res.status === "ok" && res.snapshot).toBeTruthy();
    expect((await doc()).blocks[0].sets[0]).toMatchObject({ weightKg: 80, reps: 6 });
  });

  it("gets past a change only the database objects to", async () => {
    const { setId } = await withBlock();
    // A NUL is a legal JSON string and an illegal Postgres one.
    const res = await send(
      queued(
        patch(setId, { reps: 3 }),
        { t: "meta", at: now(), patch: { note: "a\u0000b" } },
        patch(setId, { weightKg: 70 }),
      ),
    );
    expect(res).toMatchObject({ status: "ok", lastSeq: 4, refused: [{ seq: 3 }] });
    expect((await doc()).blocks[0].sets[0]).toMatchObject({ weightKg: 70, reps: 3 });
  });

  it("says nothing about edits to a row that has gone, and sends the truth back", async () => {
    await withBlock();
    const res = await send(queued(patch(randomUUID(), { reps: 3 })), { baseRevision: 1 });
    expect(res).toMatchObject({ status: "ok", refused: [], snapshot: { revision: 2 } });
  });

  it("notices another device wrote in between", async () => {
    const { setId } = await withBlock();
    await updateSet(setId, { weightKg: 42 });
    const res = await send([], { baseRevision: 1 });
    expect(res).toMatchObject({ status: "ok", revision: 2 });
    expect(res.status === "ok" && res.snapshot?.doc.blocks[0].sets[0].weightKg).toBe(42);
    expect(await send([], { baseRevision: 2 })).toMatchObject({ snapshot: null });
  });
});

describe("when it happened", () => {
  const completedAt = async (setId: string) =>
    (await db.select().from(workoutSet).where(eq(workoutSet.id, setId)))[0].completedAt!.getTime();

  it("keeps the phone's time, corrects its clock, and never leaves the session", async () => {
    await db
      .update(workout)
      .set({ startedAt: new Date(now() - 3_600_000) })
      .where(eq(workout.id, workoutId));
    const { setId } = await withBlock();
    // A clock ten minutes fast, a set done twenty minutes ago.
    const fast = now() + 600_000;
    await send(queued(patch(setId, { completed: true }, fast - 1_200_000)), { now: fast });
    expect(Math.abs((await completedAt(setId)) - (now() - 1_200_000))).toBeLessThan(2000);

    // Ticking again doesn't move it; unticking and ticking does.
    await send(queued(patch(setId, { completed: true })));
    expect(Math.abs((await completedAt(setId)) - (now() - 1_200_000))).toBeLessThan(2000);
    await send(
      queued(patch(setId, { completed: false }), patch(setId, { completed: true }, now() - 9e9)),
    );
    expect(Math.abs((await completedAt(setId)) - (now() - 3_600_000))).toBeLessThan(2000);
  });

  it("finishes at the time Finish was tapped", async () => {
    await db
      .update(workout)
      .set({ startedAt: new Date(now() - 7_200_000) })
      .where(eq(workout.id, workoutId));
    const { setId } = await withBlock();
    const res = await send(
      queued(
        patch(setId, { weightKg: 100, reps: 5 }),
        patch(setId, { completed: true }, now() - 3_700_000),
        finish(now() - 3_600_000),
      ),
    );
    expect(res).toMatchObject({
      status: "finished",
      lost: 0,
      summary: { totalSets: 1, totalVolumeKg: 500 },
    });
    const w = (await getFullWorkout(workoutId))!;
    expect(Math.abs(w.durationSeconds - 3600)).toBeLessThanOrEqual(2);
    expect(Math.abs(w.endedAt!.getTime() - (now() - 3_600_000))).toBeLessThan(2000);
  });
});

describe("ending", () => {
  it("answers a repeated finish without counting anything as lost", async () => {
    const { setId } = await withBlock();
    const ops = queued(patch(setId, { weightKg: 90, reps: 3, completed: true }), finish());
    await send(ops);
    const again = await send(ops);
    expect(again).toMatchObject({ status: "finished", lost: 0, summary: { totalSets: 1 } });
    const prs = await db.select().from(personalRecord).where(eq(personalRecord.workoutId, workoutId));
    expect(prs.length).toBe(4);
  });

  it("hands back a finish with nothing logged, once, with the session still live", async () => {
    await withBlock();
    const ops = queued(finish());
    const res = await send(ops);
    expect(res).toMatchObject({ status: "ok", lastSeq: 2, refused: [{ seq: 2 }] });
    expect(await send(ops)).toMatchObject({ status: "ok", refused: [] });
  });

  it("counts what arrived after another device finished", async () => {
    const { setId } = await withBlock();
    await send(queued(patch(setId, { weightKg: 90, reps: 3, completed: true })));
    await finishWorkout(workoutId, { shareToFeed: false });
    const res = await send(queued(patch(setId, { reps: 9 }), patch(setId, { weightKg: 200 })));
    expect(res).toEqual({ v: 1, status: "finished", summary: null, lost: 2 });
    const [s] = await db.select().from(workoutSet).where(eq(workoutSet.id, setId));
    expect(s).toMatchObject({ reps: 3, weightKg: 90 });
  });

  it("discards, and a repeat finds it gone", async () => {
    const ops = queued({ t: "discard", at: now() });
    expect(await send(ops)).toEqual({ v: 1, status: "gone", lost: 0 });
    expect(await send(ops)).toEqual({ v: 1, status: "gone", lost: 0 });
    expect(await getFullWorkout(workoutId)).toBeNull();
  });
});

describe("whose it is", () => {
  it("won't take one account's queue under another's session", async () => {
    const { setId } = await withBlock();
    actingUserId = otherId;
    expect(await send([], { userId })).toEqual({ v: 1, status: "wrong_user" });
    // And claiming to be them doesn't find the workout.
    const res = await send(queued(patch(setId, { reps: 1 })));
    expect(res).toMatchObject({ status: "gone" });
    expect((await doc()).blocks[0].sets[0].reps).toBeNull();
  });

  it("can't reach another workout's rows, or a stranger's exercise", async () => {
    const { setId } = await withBlock();
    const mine = workoutId;
    const [stranger] = await db
      .insert(exercise)
      .values({ name: "Private", primaryMuscle: "chest", equipment: "barbell", trackingType: "reps", ownerId: userId })
      .returning({ id: exercise.id });

    actingUserId = otherId;
    const started = await startEmptyWorkout();
    workoutId = (started.ok && started.data?.workoutId) || "";
    clientId = randomUUID();
    const res = await send(
      queued(
        patch(setId, { reps: 1 }),
        { t: "set.remove", at: now(), setId },
        {
          t: "block.add",
          at: now(),
          items: [{ blockId: randomUUID(), setId: randomUUID(), restSeconds: null, exercise: ex(stranger.id) }],
        },
        // An id that is already somebody else's row.
        {
          t: "block.add",
          at: now(),
          items: [{ blockId: randomUUID(), setId, restSeconds: null, exercise: ex(bench) }],
        },
      ),
    );
    expect(res).toMatchObject({ status: "ok", refused: [{}] });
    workoutId = mine;
    const [s] = await db.select().from(workoutSet).where(eq(workoutSet.id, setId));
    expect(s).toMatchObject({ reps: null });
    const [we] = await db
      .select({ workoutId: workoutExercise.workoutId })
      .from(workoutExercise)
      .where(eq(workoutExercise.id, s.workoutExerciseId))
      .orderBy(asc(workoutExercise.position));
    expect(we.workoutId).toBe(mine);
  });
});
