import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";

const blob = vi.hoisted(() => ({ list: vi.fn(), del: vi.fn() }));
vi.mock("@vercel/blob", () => blob);

import { db } from "@/lib/db";
import {
  account,
  blobDeletion,
  coopParticipant,
  coopSession,
  exercise,
  follow,
  friendRequest,
  gym,
  gymMember,
  notification,
  post,
  postComment,
  postLike,
  pushSubscription,
  routine,
  routineExercise,
  routineLike,
  session,
  user,
  workout,
  workoutExercise,
  workoutSet,
} from "@/lib/db/schema";
import { DELETE_FRESH_MS, deleteAccount } from "@/lib/account-deletion";
import { drainBlobDeletions } from "@/lib/blob-cleanup";
import { isOwnBlobUrl, isOwnUploadPath } from "@/lib/blob";
import { recalculatePersonalRecords } from "@/lib/records";
import { cleanup, makeFinishedWorkout, makeUser, recordsFor } from "./helpers";

const users: string[] = [];
const gyms: string[] = [];
let me: string;
let other: string;
let seq = 0;
const tag = () => `${process.pid}-${Date.now()}-${seq++}`;
const STORE = "https://teststore.public.blob.vercel-storage.com";

async function newUser() {
  const id = await makeUser();
  users.push(id);
  return id;
}

async function signIn(userId: string, ageMs = 0) {
  const id = `sess-${tag()}`;
  await db.insert(session).values({
    id,
    token: id,
    userId,
    createdAt: new Date(Date.now() - ageMs),
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  return id;
}

const exists = async (id: string) =>
  (await db.select({ id: user.id }).from(user).where(eq(user.id, id))).length === 1;

const customExercise = async (ownerId: string) =>
  (
    await db
      .insert(exercise)
      .values({
        name: `Custom ${tag()}`,
        primaryMuscle: "back",
        secondaryMuscles: ["biceps"],
        equipment: "cable",
        trackingType: "weight_reps",
        instructions: "my private cue",
        ownerId,
      })
      .returning()
  )[0];

async function makePost(userId: string) {
  const ex = await customExercise(userId);
  const { workoutId } = await makeFinishedWorkout(userId, ex.id, [
    { weightKg: 50, reps: 5 },
  ]);
  const [p] = await db.insert(post).values({ userId, workoutId }).returning();
  return p;
}

beforeEach(async () => {
  me = await newUser();
  other = await newUser();
  await db.delete(blobDeletion);
  blob.list.mockReset().mockResolvedValue({ blobs: [], hasMore: false });
  blob.del.mockReset().mockResolvedValue(undefined);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanup(users.splice(0));
  const ids = gyms.splice(0);
  if (ids.length) await db.delete(gym).where(inArray(gym.id, ids));
  await db.delete(blobDeletion);
});

describe("deleteAccount: who may", () => {
  it.each([
    ["a stale session", () => signIn(me, DELETE_FRESH_MS + 1000)],
    ["somebody else's session", () => signIn(other)],
    ["a session that no longer exists", async () => "revoked"],
  ])("refuses %s and changes nothing", async (_label, make) => {
    const p = await makePost(other);
    await db.insert(postLike).values({ postId: p.id, userId: me });
    expect(await deleteAccount(me, await make())).toEqual({
      ok: false,
      reason: "stale-session",
    });
    expect(await exists(me)).toBe(true);
    expect(await exists(other)).toBe(true);
    expect(
      await db.select().from(postLike).where(eq(postLike.userId, me)),
    ).toHaveLength(1);
  });

  it("deletes once when submitted twice at the same moment", async () => {
    const s = await signIn(me);
    const results = await Promise.all([deleteAccount(me, s), deleteAccount(me, s)]);
    expect(results.map((r) => r.ok).sort()).toEqual([false, true]);
    expect(await exists(me)).toBe(false);
  });
});

describe("deleteAccount: what goes", () => {
  it("leaves no row in any table that references a user", async () => {
    const s = await signIn(me);
    await makePost(me);
    await db.insert(account).values({
      id: `acc-${tag()}`,
      accountId: "g",
      providerId: "google",
      userId: me,
      accessToken: "google-token",
    });
    await db.insert(follow).values([
      { followerId: me, followingId: other },
      { followerId: other, followingId: me },
    ]);
    await db
      .insert(friendRequest)
      .values({ requesterId: other, addresseeId: me, status: "accepted" });
    await db.insert(notification).values([
      { userId: other, actorId: me, type: "like" },
      { userId: me, actorId: other, type: "like" },
    ]);
    await db
      .insert(pushSubscription)
      .values({ userId: me, endpoint: "https://x.test", p256dh: "p", auth: "a" });

    expect(await deleteAccount(me, s)).toEqual({
      ok: true,
      googleToken: "google-token",
    });

    // Read from the catalogue, so a table added later is covered without
    // anybody remembering this file.
    const { rows } = await db.execute<{ tbl: string; col: string }>(sql`
      SELECT c.conrelid::regclass::text AS tbl, a.attname AS col
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f' AND c.confrelid = '"user"'::regclass
    `);
    expect(rows.length).toBeGreaterThan(15);
    for (const { tbl, col } of rows) {
      const left = await db.execute(
        sql`SELECT 1 FROM ${sql.raw(tbl)} WHERE ${sql.raw(`"${col}"`)} = ${me}`,
      );
      expect(left.rows, `${tbl}.${col}`).toHaveLength(0);
    }
    expect(await exists(other)).toBe(true);
  });

  it("rolls everything back if any step fails", async () => {
    const s = await signIn(me);
    const p = await makePost(other);
    await db.insert(postLike).values({ postId: p.id, userId: me });
    await db.update(post).set({ likeCount: 1 }).where(eq(post.id, p.id));
    const fn = `refuse_${process.pid}`;
    await db.execute(
      sql.raw(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF OLD.id = '${me}' THEN RAISE EXCEPTION 'refused'; END IF; RETURN OLD; END $$`),
    );
    try {
      await db.execute(
        sql.raw(`CREATE TRIGGER ${fn} BEFORE DELETE ON "user" FOR EACH ROW EXECUTE FUNCTION ${fn}()`),
      );
      await expect(deleteAccount(me, s)).rejects.toThrow();
    } finally {
      await db.execute(sql.raw(`DROP FUNCTION ${fn}() CASCADE`));
    }
    const [row] = await db.select().from(post).where(eq(post.id, p.id));
    expect(row.likeCount).toBe(1);
    expect(
      await db.select().from(postLike).where(eq(postLike.userId, me)),
    ).toHaveLength(1);
  });
});

describe("deleteAccount: what other people keep", () => {
  it("keeps sets, routines and records built on my custom exercise", async () => {
    const s = await signIn(me);
    const ex = await customExercise(me);
    const third = await newUser();
    const logged = await makeFinishedWorkout(other, ex.id, [
      { weightKg: 80, reps: 5 },
      { weightKg: 90, reps: 3 },
    ]);
    const thirds = await makeFinishedWorkout(third, ex.id, [
      { weightKg: 40, reps: 10 },
    ]);
    await db.transaction((tx) => recalculatePersonalRecords(tx, other, [ex.id]));
    const [r] = await db
      .insert(routine)
      .values({ userId: other, name: "Theirs" })
      .returning();
    await db
      .insert(routineExercise)
      .values({ routineId: r.id, exerciseId: ex.id, position: 0 });
    const setsOf = (id: string) =>
      db
        .select()
        .from(workoutSet)
        .where(eq(workoutSet.workoutExerciseId, id))
        .orderBy(workoutSet.position);
    const setsBefore = await setsOf(logged.workoutExerciseId);
    const recordsBefore = await recordsFor(other, ex.id);
    expect(recordsBefore.size).toBe(4);

    expect((await deleteAccount(me, s)).ok).toBe(true);

    expect(await setsOf(logged.workoutExerciseId)).toEqual(setsBefore);
    expect(await setsOf(thirds.workoutExerciseId)).toHaveLength(1);

    const [mineNow] = await db
      .select()
      .from(exercise)
      .where(eq(exercise.ownerId, other));
    expect(mineNow).toMatchObject({
      name: ex.name,
      trackingType: ex.trackingType,
      equipment: ex.equipment,
      secondaryMuscles: ["biceps"],
      sourceExerciseId: ex.id,
      instructions: null,
    });
    // Hidden from their pickers until they adopt it.
    expect(mineNow.importedAt).not.toBeNull();

    const [re] = await db
      .select()
      .from(routineExercise)
      .where(eq(routineExercise.routineId, r.id));
    expect(re.exerciseId).toBe(mineNow.id);
    const recordsAfter = await recordsFor(other, mineNow.id);
    for (const [kind, before] of recordsBefore) {
      expect(recordsAfter.get(kind)).toEqual({
        ...before,
        exerciseId: mineNow.id,
      });
    }
    // One clone each, not one shared between two strangers.
    const [thirdWe] = await db
      .select()
      .from(workoutExercise)
      .where(eq(workoutExercise.id, thirds.workoutExerciseId));
    expect(thirdWe.exerciseId).not.toBe(mineNow.id);
  });

  it("moves like and comment counts by exactly what was removed", async () => {
    const s = await signIn(me);
    const third = await newUser();
    const p = await makePost(other);
    await db.insert(postLike).values([
      { postId: p.id, userId: me },
      { postId: p.id, userId: third },
    ]);
    const [root] = await db
      .insert(postComment)
      .values({ postId: p.id, userId: me, body: "mine" })
      .returning();
    await db.insert(postComment).values([
      { postId: p.id, userId: third, body: "a reply", parentId: root.id },
      { postId: p.id, userId: me, body: "reply to self", parentId: root.id },
      { postId: p.id, userId: third, body: "unrelated" },
    ]);
    await db
      .update(post)
      .set({ likeCount: 2, commentCount: 4 })
      .where(eq(post.id, p.id));
    const [r] = await db
      .insert(routine)
      .values({ userId: other, name: "Liked", likeCount: 1 })
      .returning();
    await db.insert(routineLike).values({ routineId: r.id, userId: me });

    await deleteAccount(me, s);

    const [after] = await db.select().from(post).where(eq(post.id, p.id));
    expect(after).toMatchObject({ likeCount: 1, commentCount: 1 });
    const left = await db
      .select()
      .from(postComment)
      .where(eq(postComment.postId, p.id));
    expect(left.map((c) => c.body)).toEqual(["unrelated"]);
    const [rAfter] = await db.select().from(routine).where(eq(routine.id, r.id));
    expect(rAfter.likeCount).toBe(0);
  });

  it("keeps the count right when others like the post meanwhile", async () => {
    const s = await signIn(me);
    const p = await makePost(other);
    await db.insert(postLike).values({ postId: p.id, userId: me });
    await db.update(post).set({ likeCount: 1 }).where(eq(post.id, p.id));
    const fans = await Promise.all(Array.from({ length: 6 }, newUser));

    // The same transaction `toggleLike` runs.
    const like = (userId: string) =>
      db.transaction(async (tx) => {
        await tx.insert(postLike).values({ postId: p.id, userId });
        await tx
          .update(post)
          .set({ likeCount: sql`${post.likeCount} + 1` })
          .where(eq(post.id, p.id));
      });
    await Promise.all([deleteAccount(me, s), ...fans.map(like)]);

    const [after] = await db.select().from(post).where(eq(post.id, p.id));
    expect(after.likeCount).toBe(6);
  });

  it("hands a shared co-op session to the next lifter", async () => {
    const s = await signIn(me);
    const third = await newUser();
    const [shared, solo] = await db
      .insert(coopSession)
      .values([
        { hostId: me, name: "Shared", joinCode: `S${tag()}` },
        { hostId: me, name: "Solo", joinCode: `L${tag()}` },
      ])
      .returning();
    const at = (n: number) => new Date(Date.now() + n * 1000);
    await db.insert(coopParticipant).values([
      { coopSessionId: shared.id, userId: me, joinedAt: at(0) },
      { coopSessionId: shared.id, userId: third, joinedAt: at(2) },
      { coopSessionId: shared.id, userId: other, joinedAt: at(1) },
      { coopSessionId: solo.id, userId: me },
    ]);

    await deleteAccount(me, s);

    const left = await db
      .select()
      .from(coopSession)
      .where(inArray(coopSession.id, [shared.id, solo.id]));
    expect(left.map((c) => [c.id, c.hostId])).toEqual([[shared.id, other]]);
  });

  it("removes only the gyms nobody else uses", async () => {
    const s = await signIn(me);
    const made = await db
      .insert(gym)
      .values(
        ["empty", "shared", "tagged"].map((name) => ({
          name,
          joinCode: `G${tag()}`,
          createdById: me,
        })),
      )
      .returning();
    gyms.push(...made.map((g) => g.id));
    const [empty, shared, tagged] = made;
    await db.insert(gymMember).values([
      { gymId: empty.id, userId: me },
      { gymId: shared.id, userId: me },
      { gymId: shared.id, userId: other },
    ]);
    await db.insert(workout).values({
      userId: other,
      name: "Was a member once",
      gymId: tagged.id,
      endedAt: new Date(),
    });

    await deleteAccount(me, s);

    const left = await db.select().from(gym).where(inArray(gym.id, gyms));
    expect(left.map((g) => g.name).sort()).toEqual(["shared", "tagged"]);
    expect(left.every((g) => g.createdById === null)).toBe(true);
  });
});

describe("photos of a deleted account", () => {
  const queued = async () =>
    (await db.select().from(blobDeletion)).map((r) => `${r.kind} ${r.target}`).sort();

  it("queues the folder and old files, never one somebody else uses", async () => {
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "test");
    const s = await signIn(me);
    const victims = `${STORE}/avatars/victim.jpg`;
    const legacy = `${STORE}/workouts/old.jpg`;
    await db.update(user).set({ image: victims }).where(inArray(user.id, [me, other]));
    await db.insert(workout).values([
      { userId: me, name: "a", endedAt: new Date(), photoUrl: legacy },
      { userId: me, name: "b", endedAt: new Date(), photoUrl: `${STORE}/u/${me}/workouts/n.jpg` },
      { userId: me, name: "c", endedAt: new Date(), photoUrl: "https://elsewhere.test/x.jpg" },
    ]);
    await deleteAccount(me, s);
    expect(await queued()).toEqual([`prefix u/${me}/`, `url ${legacy}`]);
  });

  it("keeps no trace of the user where photos were never configured", async () => {
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "");
    await deleteAccount(me, await signIn(me));
    expect(await queued()).toEqual([]);
  });

  it("sweeps a folder again once late uploads are impossible", async () => {
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "test");
    const t0 = Date.now();
    await db
      .insert(blobDeletion)
      .values({ kind: "prefix", target: "u/x/", createdAt: new Date(t0) });
    blob.list.mockResolvedValueOnce({ blobs: [{ url: "one" }], hasMore: false });
    await drainBlobDeletions(t0);
    expect(blob.list).toHaveBeenCalledWith({ prefix: "u/x/", limit: 500 });
    expect(blob.del).toHaveBeenCalledWith(["one"]);
    expect(await queued()).toHaveLength(1);

    // Still settling: no second listing is spent on it.
    await drainBlobDeletions(t0 + 60_000);
    expect(blob.list).toHaveBeenCalledTimes(1);

    blob.list.mockResolvedValueOnce({ blobs: [{ url: "late" }], hasMore: false });
    await drainBlobDeletions(t0 + 11 * 60_000);
    expect(blob.del).toHaveBeenLastCalledWith(["late"]);
    expect(await queued()).toEqual([]);
  });

  it("keeps a failed file queued", async () => {
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "test");
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    await db.insert(blobDeletion).values({ kind: "url", target: "u", createdAt: new Date() });
    blob.del.mockRejectedValueOnce(new Error("storage down"));
    await drainBlobDeletions();
    expect(await queued()).toHaveLength(1);
    await drainBlobDeletions(Date.now() + 11 * 60_000);
    expect(await queued()).toEqual([]);
    quiet.mockRestore();
  });

  it("accepts only the caller's own folder", () => {
    expect(isOwnUploadPath("u/a/avatars/1.jpg", "a")).toBe(true);
    for (const path of [
      "u/b/avatars/1.jpg",
      "u/ab/avatars/1.jpg",
      "avatars/1.jpg",
      "u/a/../b/avatars/1.jpg",
      "u/a/avatars/../../b/1.jpg",
      "u/a/other/1.jpg",
      "u/a/avatars/1.html",
    ]) {
      expect(isOwnUploadPath(path, "a"), path).toBe(false);
    }
    expect(isOwnBlobUrl(`${STORE}/u/a/avatars/1.jpg`, "a")).toBe(true);
    expect(isOwnBlobUrl(`${STORE}/u/a/../b/avatars/1.jpg`, "a")).toBe(false);
    expect(isOwnBlobUrl(`${STORE}/avatars/1.jpg`, "a")).toBe(false);
    expect(isOwnBlobUrl("https://evil.test/u/a/avatars/1.jpg", "a")).toBe(false);
  });
});
