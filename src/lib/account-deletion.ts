import "server-only";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  account,
  blobDeletion,
  coopSession,
  exercise,
  gym,
  gymMember,
  session,
  user,
  workout,
} from "@/lib/db/schema";
import { isBlobUrl, isOwnBlobUrl, uploadsEnabled, userBlobPrefix } from "@/lib/blob";
import type { Tx } from "@/lib/records";

/**
 * How recently somebody must have signed in to delete their account. Sessions
 * last 30 days, so holding a cookie proves very little; a session row created
 * in the last few minutes proves a trip through Google.
 */
export const DELETE_FRESH_MS = 10 * 60 * 1000;

export function isFresh(createdAt: Date, now = Date.now()) {
  return now - createdAt.getTime() < DELETE_FRESH_MS;
}

export type DeleteAccountResult =
  | {
      ok: true;
      /** For withdrawing Pump's access on Google's side, after the commit. */
      googleToken: string | null;
    }
  | { ok: false; reason: "stale-session" };

/**
 * Erase one account, permanently.
 *
 * Deliberately NOT in a `"use server"` module: this takes a `userId`, and every
 * export of one of those is a public endpoint. `lib/actions/account.ts` is the
 * only caller and derives both arguments from the session.
 *
 * Most tables cascade from `user`, which makes a bare DELETE look sufficient.
 * Everything before it in here is what the cascade gets wrong: rows belonging
 * to other people that it would take along, and counters it would leave lying.
 * One transaction, so the account is either entirely there or entirely gone.
 */
export async function deleteAccount(
  userId: string,
  sessionId: string,
): Promise<DeleteAccountResult> {
  const run = () => db.transaction((tx) => erase(tx, userId, sessionId));
  try {
    return await run();
  } catch (err) {
    // Somebody liking a post at the same instant can lock the same rows in the
    // other order. Postgres picks a victim and rolls it back whole, so running
    // it again is safe.
    if (!isDeadlock(err)) throw err;
    return run();
  }
}

async function erase(
  tx: Tx,
  userId: string,
  sessionId: string,
): Promise<DeleteAccountResult> {
  // Locked first: an insert referencing this user now waits for us, then fails
  // its foreign key, rather than landing halfway through.
  const [me] = await tx
    .select({ id: user.id, image: user.image })
    .from(user)
    .where(eq(user.id, userId))
    .for("update");

  // Checked again under the lock. The caller has already asked, but a session
  // can be revoked — or this same request can be repeated — in between.
  const [current] = await tx
    .select({ createdAt: session.createdAt, expiresAt: session.expiresAt })
    .from(session)
    .where(and(eq(session.id, sessionId), eq(session.userId, userId)));
  if (
    !me ||
    !current ||
    !isFresh(current.createdAt) ||
    current.expiresAt.getTime() <= Date.now()
  ) {
    return { ok: false, reason: "stale-session" };
  }

  await rescueForeignHistory(tx, userId);
  await withdrawLikesAndComments(tx, userId);
  await handOverCoopSessions(tx, userId);
  await removeEmptyGyms(tx, userId);
  await queuePhotos(tx, userId, me.image);

  const [google] = await tx
    .select({ access: account.accessToken, refresh: account.refreshToken })
    .from(account)
    .where(and(eq(account.userId, userId), eq(account.providerId, "google")))
    .limit(1);

  await tx.delete(user).where(eq(user.id, userId));

  return { ok: true, googleToken: google?.refresh ?? google?.access ?? null };
}

/**
 * Give everyone else their own copy of any custom exercise of mine that their
 * training points at.
 *
 * Starting a workout from a public routine, or joining a co-op session, copies
 * the exercise id as it stands — so a stranger's logged sets can hang off a row
 * I own, and deleting that row would cascade through them.
 *
 * Always a fresh clone, never a match by name against something they already
 * have: a new row can't collide with an existing record or differ in tracking
 * type, so every set and record carries over exactly as it was. `imported_at`
 * keeps it out of their search, like anything else that arrived with a routine.
 * `instructions` stay behind — that is my prose, and their history doesn't
 * need it.
 */
async function rescueForeignHistory(tx: Tx, userId: string) {
  const mine = await tx
    .select({ id: exercise.id })
    .from(exercise)
    .where(eq(exercise.ownerId, userId))
    .orderBy(asc(exercise.id))
    .for("update");
  if (!mine.length) return;

  await tx.execute(sql`
    WITH used AS (
      SELECT w.user_id, we.exercise_id
      FROM workout_exercise we JOIN workout w ON w.id = we.workout_id
      UNION
      SELECT r.user_id, re.exercise_id
      FROM routine_exercise re JOIN routine r ON r.id = re.routine_id
      UNION
      SELECT pr.user_id, pr.exercise_id FROM personal_record pr
    ),
    -- MATERIALIZED: the generated ids have to be the same in every branch.
    clone AS MATERIALIZED (
      SELECT gen_random_uuid() AS new_id, used.user_id, e.id AS old_id,
             e.name, e.primary_muscle, e.secondary_muscles, e.equipment,
             e.tracking_type
      FROM used JOIN exercise e ON e.id = used.exercise_id
      WHERE e.owner_id = ${userId} AND used.user_id <> ${userId}
    ),
    inserted AS (
      INSERT INTO exercise
        (id, name, primary_muscle, secondary_muscles, equipment, tracking_type,
         owner_id, source_exercise_id, imported_at)
      SELECT new_id, name, primary_muscle, secondary_muscles, equipment,
             tracking_type, user_id, old_id, NOW()
      FROM clone
    ),
    workouts AS (
      UPDATE workout_exercise we SET exercise_id = c.new_id
      FROM workout w, clone c
      WHERE w.id = we.workout_id AND c.user_id = w.user_id
        AND c.old_id = we.exercise_id
    ),
    routines AS (
      UPDATE routine_exercise re SET exercise_id = c.new_id
      FROM routine r, clone c
      WHERE r.id = re.routine_id AND c.user_id = r.user_id
        AND c.old_id = re.exercise_id
    )
    UPDATE personal_record pr SET exercise_id = c.new_id
    FROM clone c
    WHERE c.user_id = pr.user_id AND c.old_id = pr.exercise_id
  `);
}

/**
 * Take back likes and comments, and move the denormalised counters by exactly
 * what was removed. Replies under my comments go with them, as they do in
 * `deleteComment`: `parent_id` has no foreign key, so they would otherwise be
 * counted but never drawn.
 *
 * The parents are locked in id order, so two people leaving at once can't
 * deadlock. `NO KEY UPDATE` rather than `UPDATE`, because somebody mid-like
 * already holds a key-share lock on the post and is about to update it too.
 */
async function withdrawLikesAndComments(tx: Tx, userId: string) {
  await tx.execute(sql`
    SELECT id FROM post
    WHERE id IN (
      SELECT post_id FROM post_like WHERE user_id = ${userId}
      UNION SELECT post_id FROM post_comment WHERE user_id = ${userId}
    )
    ORDER BY id FOR NO KEY UPDATE
  `);
  await tx.execute(sql`
    WITH removed AS (
      DELETE FROM post_like WHERE user_id = ${userId} RETURNING post_id
    )
    UPDATE post p SET like_count = GREATEST(p.like_count - 1, 0)
    FROM removed WHERE p.id = removed.post_id
  `);
  await tx.execute(sql`
    WITH removed AS (
      DELETE FROM post_comment
      WHERE user_id = ${userId}
        OR parent_id IN (SELECT id FROM post_comment WHERE user_id = ${userId})
      RETURNING post_id
    ),
    tally AS (SELECT post_id, COUNT(*)::int AS n FROM removed GROUP BY post_id)
    UPDATE post p SET comment_count = GREATEST(p.comment_count - tally.n, 0)
    FROM tally WHERE p.id = tally.post_id
  `);

  await tx.execute(sql`
    SELECT id FROM routine
    WHERE id IN (SELECT routine_id FROM routine_like WHERE user_id = ${userId})
    ORDER BY id FOR NO KEY UPDATE
  `);
  await tx.execute(sql`
    WITH removed AS (
      DELETE FROM routine_like WHERE user_id = ${userId} RETURNING routine_id
    )
    UPDATE routine r SET like_count = GREATEST(r.like_count - 1, 0)
    FROM removed WHERE r.id = removed.routine_id
  `);
}

/**
 * A co-op session cascades from its host, which would close the room on
 * everyone still training in it. The earliest other lifter takes over; a
 * session nobody else joined goes with the account.
 */
async function handOverCoopSessions(tx: Tx, userId: string) {
  await tx
    .select({ id: coopSession.id })
    .from(coopSession)
    .where(eq(coopSession.hostId, userId))
    .orderBy(asc(coopSession.id))
    .for("update");
  await tx.execute(sql`
    UPDATE coop_session cs SET host_id = heir.user_id
    FROM (
      SELECT DISTINCT ON (cp.coop_session_id) cp.coop_session_id, cp.user_id
      FROM coop_participant cp
      JOIN coop_session s ON s.id = cp.coop_session_id
      WHERE s.host_id = ${userId} AND cp.user_id <> ${userId}
      ORDER BY cp.coop_session_id, cp.joined_at, cp.user_id
    ) heir
    WHERE heir.coop_session_id = cs.id
  `);
}

/**
 * A gym outlives whoever created it (`created_by_id` is set null), but one with
 * nobody left in it is only a name I typed and a join code that still works.
 * Kept if anyone else's workout is tagged with it.
 *
 * Locking and deleting are separate statements on purpose: a join committing
 * while the lock is awaited has to be visible to the emptiness check.
 */
async function removeEmptyGyms(tx: Tx, userId: string) {
  await tx.delete(gymMember).where(eq(gymMember.userId, userId));
  const created = await tx
    .select({ id: gym.id })
    .from(gym)
    .where(eq(gym.createdById, userId))
    .orderBy(asc(gym.id))
    .for("update");
  if (!created.length) return;
  await tx.delete(gym).where(
    and(
      inArray(
        gym.id,
        created.map((g) => g.id),
      ),
      sql.raw(
        `NOT EXISTS (SELECT 1 FROM gym_member gm WHERE gm.gym_id = "gym"."id")`,
      ),
      sql`NOT EXISTS (
        SELECT 1 FROM workout w
        WHERE w.gym_id = ${sql.raw('"gym"."id"')} AND w.user_id <> ${userId}
      )`,
    ),
  );
}

/**
 * Note which files to remove. The per-user prefix covers everything uploaded
 * since uploads were filed by owner, including photos that were replaced or
 * never saved. Older files carry no owner, so those go one by one — and only
 * if nobody else points at the same URL, or claiming someone's photo as your
 * avatar and then deleting your account would delete their photo.
 */
async function queuePhotos(tx: Tx, userId: string, avatar: string | null) {
  const photos = await tx
    .select({ url: workout.photoUrl })
    .from(workout)
    .where(and(eq(workout.userId, userId), sql`${workout.photoUrl} IS NOT NULL`));
  const urls = [...new Set([avatar, ...photos.map((p) => p.url)])].filter(
    (url): url is string => url != null && isBlobUrl(url),
  );
  const legacy = urls.filter((url) => !isOwnBlobUrl(url, userId));

  const shared = new Set<string | null>();
  if (legacy.length) {
    const avatars = await tx
      .select({ url: user.image })
      .from(user)
      .where(and(ne(user.id, userId), inArray(user.image, legacy)));
    const workouts = await tx
      .select({ url: workout.photoUrl })
      .from(workout)
      .where(and(ne(workout.userId, userId), inArray(workout.photoUrl, legacy)));
    for (const row of [...avatars, ...workouts]) shared.add(row.url);
  }

  const createdAt = new Date();
  const rows: (typeof blobDeletion.$inferInsert)[] = legacy
    .filter((url) => !shared.has(url))
    .map((target) => ({ kind: "url", target, createdAt }));
  // Skipped where photos were never on offer: nothing would ever drain it, and
  // the prefix names the person who just asked to be forgotten.
  if (uploadsEnabled() || urls.length > legacy.length) {
    rows.push({ kind: "prefix", target: userBlobPrefix(userId), createdAt });
  }
  if (rows.length) await tx.insert(blobDeletion).values(rows);
}

function isDeadlock(err: unknown) {
  for (let e: unknown = err, depth = 0; e && depth < 5; depth++) {
    if ((e as { code?: string }).code === "40P01") return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}
