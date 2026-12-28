import "server-only";
import { and, eq } from "drizzle-orm";
import type { z } from "zod";
import { db } from "@/lib/db";
import { workout, workoutSyncCursor } from "@/lib/db/schema";
import { discardWorkout, finishWorkout } from "@/lib/actions/workout";
import { getFullWorkout } from "@/lib/queries/workout";
import {
  bumpCoopProgress,
  bumpRevision,
  deleteBlock,
  deleteSet,
  insertBlocks,
  insertSet,
  lockWorkout,
  orderBlocks,
  patchBlock,
  patchSets,
  swapBlock,
  type Outcome,
  type Tx,
} from "@/lib/workout-mutations";
import {
  workoutOpSchema,
  type ParsedOp,
  type syncRequestSchema,
} from "@/lib/workout-op-schema";
import {
  docFromWorkout,
  type SyncRefusal,
  type SyncResponse,
} from "@/lib/workout-ops";

/**
 * Take a phone's queue of live changes and make them so, exactly once.
 *
 * The workout row is locked for the length of the batch, the changes already
 * counted by the cursor are skipped, the rest go in in order, and the cursor
 * moves in the same transaction. So a batch whose reply was lost can be sent
 * again as it is, and a request that stalled for a minute and lands after its
 * own retry does nothing.
 */

type SyncRequest = z.infer<typeof syncRequestSchema>;
type Workout = typeof workout.$inferSelect;
type Fresh = { seq: number; op: ParsedOp | null };

const isEnding = (o: Fresh) => o.op?.t === "finish" || o.op?.t === "discard";

type Batch =
  | { status: "gone" }
  | { status: "ended"; workout: Workout; live: Fresh[]; ending: Fresh | null }
  | {
      status: "applied";
      workout: Workout;
      ending: Fresh | null;
      lastSeq: number;
      revision: number;
      refused: SyncRefusal[];
      /** The phone can't derive the new state from its own changes. */
      stale: boolean;
    };

export async function applySync(
  userId: string,
  req: SyncRequest,
): Promise<SyncResponse> {
  if (req.userId !== userId) return { v: 1, status: "wrong_user" };

  // Parsed one by one: a change the server won't have is refused by itself.
  const ops: Fresh[] = [...req.ops]
    .sort((a, b) => a.seq - b.seq)
    .map((o) => {
      const parsed = workoutOpSchema.safeParse(o.op);
      return { seq: o.seq, op: parsed.success ? parsed.data : null };
    });

  // The phone's clock may be minutes out. Its *own* idea of now, sent with the
  // batch, says by how much.
  const skew = Date.now() - req.now;

  let batch: Batch;
  try {
    batch = await runBatch(userId, req, ops, skew, false);
  } catch (e) {
    if (!isDataError(e)) throw e;
    // One change the database itself won't have poisons the transaction, and a
    // queue that can never get past its head would hold everything behind it
    // hostage. Again, with each change behind its own savepoint.
    console.error("workout sync: a change was refused by the database", e);
    batch = await runBatch(userId, req, ops, skew, true);
  }

  if (batch.status === "gone") {
    return { v: 1, status: "gone", lost: ops.filter((o) => !isEnding(o)).length };
  }

  const at = (ms: number) => new Date(ms + skew);
  const ending = batch.ending?.op ?? null;

  if (batch.status === "ended") {
    const lost = batch.live.length;
    if (ending?.t !== "finish") return { v: 1, status: "finished", summary: null, lost };
    // Already finished, so this answers with the stored figures.
    const res = await finishWorkout(req.workoutId, ending.options);
    return {
      v: 1,
      status: "finished",
      summary: res.ok ? (res.data ?? null) : null,
      lost,
    };
  }

  let { lastSeq, stale } = batch;
  const { refused } = batch;

  if (batch.ending && ending?.t === "discard") {
    const res = await discardWorkout(req.workoutId);
    if (res.ok) return { v: 1, status: "gone", lost: 0 };
    refused.push({ seq: batch.ending.seq, error: res.error });
  }
  if (batch.ending && ending?.t === "finish") {
    const res = await finishWorkout(req.workoutId, {
      ...ending.options,
      endedAt: at(ending.at),
    });
    if (res.ok && res.data) {
      return { v: 1, status: "finished", summary: res.data, lost: 0 };
    }
    refused.push({
      seq: batch.ending.seq,
      error: res.ok ? "Couldn't finish" : res.error,
    });
  }
  if (batch.ending) {
    // Refused, so the session is live again and the phone has to be told so
    // once — not every time it asks.
    lastSeq = batch.ending.seq;
    stale = true;
    await db.transaction((tx) => setCursor(tx, req, lastSeq));
  }

  const full = stale ? await getFullWorkout(req.workoutId) : null;
  return {
    v: 1,
    status: "ok",
    lastSeq,
    revision: full?.revision ?? batch.revision,
    refused,
    snapshot: full ? { revision: full.revision, doc: docFromWorkout(full) } : null,
  };
}

async function runBatch(
  userId: string,
  req: SyncRequest,
  ops: Fresh[],
  skew: number,
  isolate: boolean,
): Promise<Batch> {
  return db.transaction(async (tx): Promise<Batch> => {
    const w = await lockWorkout(tx, userId, req.workoutId);
    if (!w) return { status: "gone" };

    const [cursor] = await tx
      .select({ lastSeq: workoutSyncCursor.lastSeq })
      .from(workoutSyncCursor)
      .where(
        and(
          eq(workoutSyncCursor.workoutId, w.id),
          eq(workoutSyncCursor.clientId, req.clientId),
        ),
      )
      .limit(1);
    const applied = cursor?.lastSeq ?? 0;

    const fresh = ops.filter((o) => o.seq > applied);
    // Nothing follows an ending; finish and discard run after this commits.
    const cut = fresh.findIndex(isEnding);
    const live = cut < 0 ? fresh : fresh.slice(0, cut);
    const ending = cut < 0 ? null : fresh[cut];

    if (w.endedAt) return { status: "ended", workout: w, live, ending };

    const clamp = (ms: number) =>
      new Date(Math.min(Date.now(), Math.max(w.startedAt.getTime(), ms + skew)));

    const refused: SyncRefusal[] = [];
    let stale = req.baseRevision !== w.revision;
    for (const { seq, op } of live) {
      if (!op) {
        refused.push({ seq, error: "That value can't be saved" });
        continue;
      }
      let outcome: Outcome;
      if (isolate) {
        try {
          outcome = await tx.transaction((sp) => applyOne(sp, userId, w.id, op, clamp));
        } catch (e) {
          if (!isDataError(e)) throw e;
          outcome = { ok: false, error: "That change can't be saved" };
        }
      } else {
        outcome = await applyOne(tx, userId, w.id, op, clamp);
      }
      // The new movement's "Previous" column is the server's to fill in.
      if (op.t === "block.add" || op.t === "block.replace") stale = true;
      if (!outcome.ok) {
        stale = true;
        if (!outcome.gone) refused.push({ seq, error: outcome.error });
      }
    }

    if (!live.length) {
      return {
        status: "applied",
        workout: w,
        ending,
        lastSeq: applied,
        revision: w.revision,
        refused,
        stale,
      };
    }
    const lastSeq = live[live.length - 1].seq;
    await setCursor(tx, req, lastSeq);
    await bumpCoopProgress(tx, w);
    const revision = await bumpRevision(tx, w.id);
    return {
      status: "applied",
      workout: w,
      ending,
      lastSeq,
      revision,
      refused,
      stale: stale || refused.length > 0,
    };
  });
}

async function setCursor(tx: Tx, req: SyncRequest, lastSeq: number) {
  await tx
    .insert(workoutSyncCursor)
    .values({ workoutId: req.workoutId, clientId: req.clientId, lastSeq })
    .onConflictDoUpdate({
      target: [workoutSyncCursor.workoutId, workoutSyncCursor.clientId],
      set: { lastSeq },
    });
}

async function applyOne(
  tx: Tx,
  userId: string,
  workoutId: string,
  op: ParsedOp,
  clamp: (ms: number) => Date,
): Promise<Outcome> {
  switch (op.t) {
    case "set.patch":
      return (await patchSets(tx, workoutId, op.setIds, op.patch, clamp(op.at))).outcome;
    case "set.add":
      return insertSet(tx, workoutId, op.blockId, op.setId, op.values);
    case "set.remove":
      return deleteSet(tx, workoutId, op.setId);
    case "block.add": {
      const added = await insertBlocks(
        tx,
        userId,
        workoutId,
        op.items.map((i) => ({ ...i, exerciseId: i.exercise.id })),
      );
      return added.length === op.items.length
        ? { ok: true }
        : { ok: false, error: "That exercise is no longer available" };
    }
    case "block.remove":
      return deleteBlock(tx, workoutId, op.blockId);
    case "block.replace":
      return (
        await swapBlock(tx, userId, workoutId, op.blockId, op.exercise.id, op.keepValues)
      ).outcome;
    case "block.settings":
      return patchBlock(tx, workoutId, op.blockId, op.patch);
    case "block.order":
      await orderBlocks(tx, workoutId, op.blockIds);
      return { ok: true };
    case "meta":
      if (Object.values(op.patch).some((v) => v !== undefined)) {
        await tx.update(workout).set(op.patch).where(eq(workout.id, workoutId));
      }
      return { ok: true };
    case "finish":
    case "discard":
      return { ok: true };
  }
}

/**
 * Postgres refusing the *data* (class 22) or a constraint (class 23), as
 * opposed to a dropped connection or a timeout — the difference between a
 * change that will never go in and one to try again. Drizzle wraps the
 * driver's error, so the code can be one level down.
 */
function isDataError(e: unknown): boolean {
  for (let err = e; err; err = (err as { cause?: unknown }).cause) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && /^2[23]/.test(code)) return true;
  }
  return false;
}
