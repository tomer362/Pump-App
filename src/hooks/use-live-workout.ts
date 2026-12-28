"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { FullWorkout } from "@/lib/queries/workout";
import {
  applyOp,
  docFromWorkout,
  type LiveDoc,
  type SetValues,
  type WorkoutOp,
} from "@/lib/workout-ops";
import {
  readRecord,
  reconcile,
  subscribeOutbox,
  viewOf,
  writeRecord,
  type LiveRecord,
  type WorkoutSeed,
} from "@/lib/workout-outbox";
import { commitOp, openWorkout } from "@/lib/workout-sync";

/** `Omit` over a union keeps only the shared keys; this keeps each member's. */
type Untimed<T> = T extends unknown ? Omit<T, "at"> : never;
/** A change as the screen describes it. When it happened is added here. */
export type LiveChange = Untimed<Exclude<WorkoutOp, { t: "finish" | "discard" }>>;

/** What is being typed right now: on screen, not yet a change. */
type Draft = { setIds: string[]; patch: SetValues };

/**
 * The live workout, from this phone's own record of it.
 *
 * The page's payload is only where that record starts. Every change goes into
 * the record first and to the server when there is one to reach, so nothing on
 * the workout screen waits for the network and nothing is undone by its
 * absence. See `lib/workout-outbox.ts`.
 */
export function useLiveWorkout(workout: FullWorkout, userId: string) {
  const id = workout.id;
  const seed = useMemo<WorkoutSeed>(
    () => ({
      userId,
      workoutId: id,
      startedAt: workout.startedAt.getTime(),
      revision: workout.revision,
      doc: docFromWorkout(workout),
    }),
    [workout, userId, id],
  );

  const stored = useSyncExternalStore(
    subscribeOutbox,
    () => readRecord(id),
    // localStorage doesn't exist on the server, and the first client render
    // has to agree with its HTML.
    () => null,
  );
  // The store has the record a commit before the effect below folds the
  // payload into it, so the fold is done here for reading as well.
  const record = useMemo<LiveRecord | null>(
    () => (stored?.userId === userId ? reconcile(stored, seed) : null),
    [stored, seed, userId],
  );
  const view = useMemo(() => (record ? viewOf(record) : seed.doc), [record, seed]);

  useEffect(() => {
    const before = readRecord(id);
    const after = reconcile(before, seed);
    if (after !== before) writeRecord(id, after);
  }, [id, seed]);

  useEffect(() => openWorkout(id), [id]);

  /* ---------------------------------------------------------------------- */

  const [draft, setDraft] = useState<Draft | null>(null);
  const draftRef = useRef<Draft | null>(null);
  const type = useCallback((next: Draft | null) => {
    draftRef.current = next;
    setDraft(next);
  }, []);

  const doc = useMemo(
    () => (draft ? applyOp(view, { t: "set.patch", at: 0, ...draft }) : view),
    [view, draft],
  );

  const queue = useCallback(
    (change: LiveChange) => {
      // Gone if another tab finished or signed out. Putting it back lets the
      // server say so, where dropping the change would say nothing.
      if (!readRecord(id)) writeRecord(id, reconcile(null, seed));
      commitOp(id, { ...change, at: Date.now() } as WorkoutOp);
    },
    [id, seed],
  );

  const commit = useCallback(
    (change: LiveChange) => {
      const typed = draftRef.current;
      if (typed) {
        // Ticking a set doesn't always blur the cell being typed into, and a
        // set has to be ticked with the numbers on the screen.
        const replaced =
          change.t === "set.patch" &&
          change.setIds[0] === typed.setIds[0] &&
          Object.keys(typed.patch).every((k) => k in change.patch);
        type(null);
        if (!replaced) queue({ t: "set.patch", ...typed });
      }
      queue(change);
    },
    [queue, type],
  );

  /** The document right now, for callbacks that outlive the render. */
  const current = useCallback((): LiveDoc => {
    const r = readRecord(id);
    return r ? viewOf(r) : seed.doc;
  }, [id, seed]);

  // Leaving with a number half typed: the app swiped away, or a link tapped.
  // Neither reliably blurs the cell. The draft stays, because the lifter may
  // be back in a second to finish typing; only the cell itself is written,
  // since filling the sets below with half a number would stop the rest of it
  // from filling them.
  useEffect(() => {
    const save = () => {
      const typed = draftRef.current;
      if (typed) queue({ t: "set.patch", setIds: typed.setIds.slice(0, 1), patch: typed.patch });
    };
    const onHide = () => {
      if (document.visibilityState === "hidden") save();
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", save);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", save);
      save();
    };
  }, [queue]);

  return {
    /** What to draw, half-typed numbers included. */
    doc,
    /** The same without them: what has been entered. */
    entered: view,
    ending: record?.ending ?? null,
    pendingCount: record?.pending.length ?? 0,
    commit,
    type,
    current,
  };
}
