import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyOp,
  applyOps,
  localSummary,
  mergeOps,
  type LiveDoc,
  type LiveExercise,
  type LiveSet,
  type WorkoutOp,
} from "@/lib/workout-ops";
import {
  append,
  reconcile,
  settle,
  viewOf,
  type LiveRecord,
  type WorkoutSeed,
} from "@/lib/workout-outbox";
import { searchLibrary } from "@/lib/offline-library";
import type { OfflineLibraryRow } from "@/lib/queries/exercise";

const set = (id: string, over: Partial<LiveSet> = {}): LiveSet => ({
  id,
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
  ...over,
});

const bench: LiveExercise = {
  id: "bench",
  name: "Bench Press",
  primaryMuscle: "chest",
  equipment: "barbell",
  trackingType: "weight_reps",
};
const plank: LiveExercise = { ...bench, id: "plank", name: "Plank", trackingType: "time" };
const row: LiveExercise = { ...bench, id: "row", name: "Row" };

const block = (id: string, sets: LiveSet[], ex = bench): LiveDoc["blocks"][number] => ({
  id,
  exerciseId: ex.id,
  name: ex.name,
  primaryMuscle: ex.primaryMuscle,
  equipment: ex.equipment,
  trackingType: ex.trackingType,
  notes: "cue",
  restSeconds: 120,
  supersetGroup: null,
  intervalWorkSeconds: null,
  intervalRestSeconds: null,
  previous: [{ weightKg: 90, reps: 5, seconds: null, setType: "normal" }],
  sets,
});

const doc = (): LiveDoc => ({
  name: "Push",
  note: null,
  blocks: [
    block("b1", [
      set("s1", { weightKg: 100, reps: 5, restSeconds: 45 }),
      set("s2", { position: 1 }),
    ]),
    block("b2", [set("s3")], row),
  ],
});

const patch = (
  setIds: string[],
  p: Extract<WorkoutOp, { t: "set.patch" }>["patch"],
  at = 1,
): WorkoutOp => ({ t: "set.patch", at, setIds, patch: p });

const seed = (over: Partial<WorkoutSeed> = {}): WorkoutSeed => ({
  userId: "u",
  workoutId: "w",
  startedAt: 0,
  revision: 1,
  doc: doc(),
  ...over,
});

const ok = (over: Partial<Parameters<typeof settle>[1]> = {}) => ({
  v: 1 as const,
  status: "ok" as const,
  lastSeq: 0,
  revision: 2,
  refused: [],
  snapshot: null,
  ...over,
});

/** One of everything, in an order where later ones lean on earlier ones. */
const EVERY_OP: WorkoutOp[] = [
  patch(["s1", "s2"], { weightKg: 102.5 }),
  patch(["s1"], { completed: true }, 50),
  {
    t: "set.add",
    at: 2,
    blockId: "b1",
    setId: "s4",
    values: { weightKg: 102.5, reps: 5, seconds: null, distanceM: null, targetRpe: 8, restSeconds: null },
  },
  patch(["s4"], { reps: 4, rpe: 9 }),
  { t: "set.remove", at: 3, setId: "s2" },
  { t: "block.add", at: 4, items: [{ blockId: "b3", setId: "s5", restSeconds: 90, exercise: plank }] },
  patch(["s5"], { seconds: 60, completed: true }, 70),
  { t: "block.replace", at: 5, blockId: "b2", exercise: bench, keepValues: true },
  { t: "block.settings", at: 6, blockId: "b1", patch: { restSeconds: 60 } },
  { t: "block.order", at: 7, blockIds: ["b3", "b1", "b2"] },
  { t: "meta", at: 8, patch: { name: "Push A", note: "good" } },
  { t: "block.remove", at: 9, blockId: "b2" },
];

describe("applyOp", () => {
  it("keeps the first completion time, and drops it on an untick", () => {
    const once = applyOp(doc(), patch(["s1"], { completed: true }, 50));
    const twice = applyOp(once, patch(["s1"], { completed: true }, 99));
    expect(twice.blocks[0].sets[0].completedAt).toBe(50);
    const off = applyOp(twice, patch(["s1"], { completed: false }, 120));
    expect(off.blocks[0].sets[0]).toMatchObject({ completed: false, completedAt: null });
  });

  it("clears a value with null and leaves an absent one alone", () => {
    const d = applyOp(doc(), patch(["s1"], { weightKg: null, reps: undefined }));
    expect(d.blocks[0].sets[0]).toMatchObject({ weightKg: null, reps: 5 });
  });

  it("clears per-set rest when the whole exercise's is set", () => {
    const d = applyOp(doc(), { t: "block.settings", at: 1, blockId: "b1", patch: { restSeconds: 0 } });
    expect(d.blocks[0].restSeconds).toBe(0);
    expect(d.blocks[0].sets[0].restSeconds).toBeNull();
    // A note is not a rest.
    const n = applyOp(doc(), { t: "block.settings", at: 1, blockId: "b1", patch: { notes: "x" } });
    expect(n.blocks[0].sets[0].restSeconds).toBe(45);
  });

  it("never carries numbers across a change of tracking type", () => {
    const swap = (exercise: LiveExercise) =>
      applyOp(doc(), { t: "block.replace", at: 1, blockId: "b1", exercise, keepValues: true });
    expect(swap(row).blocks[0].sets[0].weightKg).toBe(100);
    expect(swap(plank).blocks[0].sets[0].weightKg).toBeNull();
    expect(swap(plank).blocks[0].sets).toHaveLength(2);
  });

  it("renumbers after a removal, and keeps exercises an order doesn't mention", () => {
    const d = applyOp(doc(), { t: "set.remove", at: 1, setId: "s1" });
    expect(d.blocks[0].sets.map((s) => [s.id, s.position])).toEqual([["s2", 0]]);
    const o = applyOp(doc(), { t: "block.order", at: 1, blockIds: ["b2", "gone"] });
    expect(o.blocks.map((b) => b.id)).toEqual(["b2", "b1"]);
  });

  it("changes nothing when a change is applied a second time", () => {
    let d = doc();
    for (const op of EVERY_OP) {
      d = applyOp(d, op);
      expect(applyOp(d, op), op.t).toEqual(d);
    }
  });

  it("ignores rows another device has removed", () => {
    expect(applyOp(doc(), patch(["nope"], { reps: 1 }))).toEqual(doc());
    expect(applyOp(doc(), { t: "block.remove", at: 1, blockId: "nope" })).toEqual(doc());
  });
});

describe("the outbox", () => {
  it("rebuilds after a reload exactly what was on screen", () => {
    let record = reconcile(null, seed());
    let live = doc();
    for (const op of EVERY_OP) {
      record = append(record, op);
      live = applyOp(live, op);
      const reloaded = JSON.parse(JSON.stringify(record)) as LiveRecord;
      expect(viewOf(reloaded)).toEqual(live);
    }
  });

  it("reaches the same document however the acknowledgements arrive", () => {
    const final = applyOps(doc(), EVERY_OP);
    let record = EVERY_OP.reduce(append, reconcile(null, seed()));
    const last = record.nextSeq - 1;
    for (let seq = 0; seq <= last; seq += 3) {
      record = settle(record, ok({ lastSeq: seq, revision: 2 + seq }));
      expect(viewOf(record)).toEqual(final);
    }
    record = settle(record, ok({ lastSeq: last, revision: 99 }));
    expect(record.pending).toEqual([]);
    expect(record.base).toEqual(final);
  });

  it("merges typing, but never into a change that was already sent", () => {
    const a: WorkoutOp = { t: "meta", at: 1, patch: { name: "P" } };
    const b: WorkoutOp = { t: "meta", at: 2, patch: { name: "Pu" } };
    let record = append(append(reconcile(null, seed()), a), b);
    expect(record.pending.map((p) => p.seq)).toEqual([1]);
    record = append({ ...record, sentThrough: 1 }, { ...b, patch: { name: "Pus" } });
    expect(record.pending.map((p) => p.seq)).toEqual([1, 2]);
    expect(viewOf(record).name).toBe("Pus");
  });

  it("keeps ticks apart, each with its own time", () => {
    expect(mergeOps(patch(["s1"], { completed: true }), patch(["s1"], { completed: false }))).toBeNull();
    expect(mergeOps(patch(["s1"], { reps: 5 }), patch(["s2"], { reps: 5 }))).toBeNull();
    expect(mergeOps(patch(["s1"], { reps: 5 }), patch(["s1"], { rpe: 8 }))).toMatchObject({
      patch: { reps: 5, rpe: 8 },
    });
  });

  it("ignores a page older than what it already knows", () => {
    const record = append({ ...reconcile(null, seed()), revision: 5 }, patch(["s1"], { reps: 9 }));
    expect(reconcile(record, seed({ revision: 4 }))).toBe(record);
    const newer = reconcile(record, seed({ revision: 6, doc: { ...doc(), name: "Elsewhere" } }));
    // The other device's name, and this phone's unsynced reps on top.
    expect(viewOf(newer).name).toBe("Elsewhere");
    expect(viewOf(newer).blocks[0].sets[0].reps).toBe(9);
    expect(newer.clientId).toBe(record.clientId);
  });

  it("never shows one account another's workout", () => {
    const record = append(reconcile(null, seed()), patch(["s1"], { reps: 9 }));
    expect(reconcile(record, seed({ userId: "other" })).pending).toEqual([]);
  });

  it("drops a refused change and takes the server's state instead", () => {
    const record = append(
      append(reconcile(null, seed()), patch(["s1"], { reps: 9 })),
      patch(["s2"], { reps: 8 }),
    );
    const after = settle(
      record,
      ok({
        lastSeq: 2,
        refused: [{ seq: 1, error: "no" }],
        snapshot: { revision: 2, doc: applyOp(doc(), patch(["s2"], { reps: 8 })) },
      }),
    );
    expect(viewOf(after).blocks[0].sets.map((s) => s.reps)).toEqual([5, 8]);
  });

  it("doesn't let a late answer wind the state back", () => {
    const record = { ...reconcile(null, seed()), revision: 9 };
    const after = settle(record, ok({ revision: 3, snapshot: { revision: 3, doc: { ...doc(), name: "Old" } } }));
    expect(after.revision).toBe(9);
    expect(viewOf(after).name).toBe("Push");
  });

  it("queues only the discard, and comes back to life if the ending is refused", () => {
    const busy = append(reconcile(null, seed()), patch(["s1"], { reps: 9 }));
    const gone = append(busy, { t: "discard", at: 5 });
    expect(gone.pending.map((p) => p.op.t)).toEqual(["discard"]);
    const back = settle(
      { ...gone, ending: { kind: "discard", at: 5, synced: false } },
      ok({ lastSeq: 2, refused: [{ seq: 2, error: "no" }] }),
    );
    expect(back.ending).toBeNull();
  });
});

describe("when the phone won't store anything", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("carries on in memory, says so, and leaves no stale record behind", async () => {
    const disk = new Map<string, string>();
    let full = false;
    vi.stubGlobal("window", {
      localStorage: {
        get length() {
          return disk.size;
        },
        key: (i: number) => [...disk.keys()][i] ?? null,
        getItem: (k: string) => disk.get(k) ?? null,
        setItem: (k: string, v: string) => {
          if (full) throw new Error("QuotaExceededError");
          disk.set(k, v);
        },
        removeItem: (k: string) => void disk.delete(k),
      },
    });
    vi.resetModules();
    const box = await import("@/lib/workout-outbox");
    const id = "00000000-0000-4000-8000-000000000001";
    box.writeRecord(id, box.reconcile(null, seed({ workoutId: id })));
    expect(box.readRecord(id)).not.toBeNull();

    full = true;
    box.updateRecord(id, (r) => box.append(r, patch(["s1"], { reps: 9 })));
    expect(box.isDurable()).toBe(false);
    expect(box.readRecord(id)!.pending).toHaveLength(1);
    expect(box.allRecords()).toHaveLength(1);
    expect(disk.size).toBe(0);
  });
});

describe("localSummary", () => {
  it("counts what the finish will count", () => {
    const d = applyOps(doc(), [
      patch(["s1"], { completed: true }, 10),
      patch(["s2"], { weightKg: 50, reps: 10 }),
    ]);
    expect(localSummary(d, 0, 90_000, "keep")).toEqual({
      durationSeconds: 90,
      totalVolumeKg: 500,
      totalSets: 1,
      totalReps: 5,
    });
    expect(localSummary(d, 0, 90_000, "complete")).toMatchObject({
      totalVolumeKg: 1000,
      totalSets: 2,
    });
  });
});

describe("searchLibrary", () => {
  const lib = (
    [
      ["Bench Press (Barbell)", "chest", null, false],
      ["Squat (Barbell)", "quads", 200, false],
      ["Incline Bench Press (Barbell)", "chest", 100, false],
      ["Coach's Bench", "chest", null, true],
    ] as const
  ).map(
    ([name, primaryMuscle, lastPerformedAt, isImported], i): OfflineLibraryRow => ({
      id: String(i),
      name,
      primaryMuscle,
      equipment: "barbell",
      trackingType: "weight_reps",
      popularity: 100 - i,
      isCustom: isImported,
      isImported,
      lastPerformedAt,
    }),
  );
  const names = (rows: { name: string }[] = []) => rows.map((r) => r.name);

  it("browses in library order with what was trained last on top", () => {
    const r = searchLibrary(lib, {});
    expect(names(r.recent)).toEqual(["Squat (Barbell)", "Incline Bench Press (Barbell)"]);
    expect(r.items).toHaveLength(3);
    // Unasked, a stranger's exercise isn't mentioned.
    expect(r.imported).toEqual([]);
  });

  it("ranks a search like the server, and offers imported matches apart", () => {
    const r = searchLibrary(lib, { query: "bench" });
    expect(names(r.items)).toEqual(["Incline Bench Press (Barbell)", "Bench Press (Barbell)"]);
    expect(names(r.imported)).toEqual(["Coach's Bench"]);
    expect(r.items[0].matchRanges).toEqual([[8, 13]]);
    expect(names(searchLibrary(lib, { muscle: "quads" }).items)).toEqual(["Squat (Barbell)"]);
  });
});
