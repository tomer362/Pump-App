import "server-only";
import { del, list } from "@vercel/blob";
import { eq, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { blobDeletion } from "@/lib/db/schema";
import { UPLOAD_TOKEN_TTL_MS, uploadsEnabled } from "@/lib/blob";

/**
 * How long a folder stays queued after its first sweep. An upload token issued
 * just before the account went still works until it expires, so the folder has
 * to be found empty once that can no longer happen.
 */
const SETTLE_MS = 2 * UPLOAD_TOKEN_TTL_MS;
/** A URL storage keeps refusing isn't in our store; stop asking eventually. */
const GIVE_UP_MS = 30 * 24 * 60 * 60 * 1000;
const ROWS_PER_RUN = 5;
const PAGES_PER_ROW = 10;

/**
 * Remove the photos of deleted accounts (`blob_deletion`).
 *
 * Piggybacks on requests that already touch storage instead of a cron: Hobby
 * allows two jobs a day, and nothing here is urgent enough to spend one. Every
 * step is idempotent, so two runs at once merely repeat each other.
 */
export async function drainBlobDeletions(now = Date.now()) {
  if (!uploadsEnabled()) return;

  // Least recently tried first, so one stuck row can't starve the rest. A row
  // already swept is left alone until its settling time is up.
  const rows = await db
    .select()
    .from(blobDeletion)
    .where(
      or(
        isNull(blobDeletion.lastAttemptAt),
        lt(blobDeletion.createdAt, new Date(now - SETTLE_MS)),
      ),
    )
    .orderBy(sql`${blobDeletion.lastAttemptAt} ASC NULLS FIRST`)
    .limit(ROWS_PER_RUN);

  for (const row of rows) {
    const age = now - row.createdAt.getTime();
    let finished = false;
    try {
      if (row.kind === "url") {
        await del(row.target);
        finished = true;
      } else {
        finished = (await emptyFolder(row.target)) && age >= SETTLE_MS;
      }
    } catch (err) {
      console.error("[pump] photo cleanup failed, will retry:", err);
      finished = row.kind === "url" && age > GIVE_UP_MS;
    }

    if (finished) {
      await db.delete(blobDeletion).where(eq(blobDeletion.id, row.id));
    } else {
      await db
        .update(blobDeletion)
        .set({ lastAttemptAt: new Date(now) })
        .where(eq(blobDeletion.id, row.id));
    }
  }
}

/** True once nothing is left under the prefix. */
async function emptyFolder(prefix: string) {
  for (let page = 0; page < PAGES_PER_ROW; page++) {
    // Always the first page: the previous one has just been deleted.
    const { blobs, hasMore } = await list({ prefix, limit: 500 });
    if (blobs.length) await del(blobs.map((b) => b.url));
    if (!hasMore) return true;
  }
  return false;
}
