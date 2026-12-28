import { z } from "zod";
import { rpeValue } from "@/lib/rpe";

/**
 * What the server accepts as a live change. Apart from `lib/workout-ops.ts` so
 * the phone's half stays free of a validator it has no use for.
 */

export const setPatchSchema = z.object({
  weightKg: z.number().min(0).max(1000).nullable().optional(),
  reps: z.number().int().min(0).max(1000).nullable().optional(),
  seconds: z.number().int().min(0).max(86_400).nullable().optional(),
  distanceM: z.number().min(0).max(1_000_000).nullable().optional(),
  // The scale itself, not a range around it: every caller is a chip in
  // `RpePicker`, so anything off the half-point grid is a bug rather than an
  // intent worth honouring. `targetRpe` is deliberately absent — a prescription
  // is what the routine said, and nothing mid-workout gets to rewrite it.
  rpe: rpeValue.nullable().optional(),
  // Per-set rest override. Same bound as the exercise-level column; `null`
  // inherits the exercise, `0` means no rest at all.
  restSeconds: z.number().int().min(0).max(1800).nullable().optional(),
  setType: z.enum(["normal", "warmup", "drop", "failure"]).optional(),
  completed: z.boolean().optional(),
});

export const blockSettingsSchema = z.object({
  restSeconds: z.number().int().min(0).max(1800).nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
  supersetGroup: z.string().trim().max(2).nullable().optional(),
  intervalWorkSeconds: z.number().int().min(0).max(3600).nullable().optional(),
  intervalRestSeconds: z.number().int().min(0).max(3600).nullable().optional(),
});

export const workoutMetaSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  note: z.string().trim().max(1000).nullable().optional(),
  gymId: z.string().uuid().nullable().optional(),
});

const uuid = z.string().uuid();
const at = z.number().finite();
/** Only the id is read. The rest is what the phone drew the row with. */
const exerciseRef = z.object({ id: uuid });

const setValues = setPatchSchema
  .pick({ weightKg: true, reps: true, seconds: true, distanceM: true, restSeconds: true })
  .extend({
    // Copied from the set above, which may hold a value from before the scale
    // was enforced — a bound, not the chips.
    targetRpe: z.number().min(1).max(10).nullable().optional(),
  });

export const workoutOpSchema = z.discriminatedUnion("t", [
  z.object({
    t: z.literal("set.patch"),
    at,
    setIds: z.array(uuid).min(1).max(100),
    patch: setPatchSchema,
  }),
  z.object({ t: z.literal("set.add"), at, blockId: uuid, setId: uuid, values: setValues }),
  z.object({ t: z.literal("set.remove"), at, setId: uuid }),
  z.object({
    t: z.literal("block.add"),
    at,
    items: z
      .array(
        z.object({
          blockId: uuid,
          setId: uuid,
          restSeconds: z.number().int().min(0).max(1800).nullable(),
          exercise: exerciseRef,
        }),
      )
      .min(1)
      .max(50),
  }),
  z.object({ t: z.literal("block.remove"), at, blockId: uuid }),
  z.object({
    t: z.literal("block.replace"),
    at,
    blockId: uuid,
    exercise: exerciseRef,
    keepValues: z.boolean(),
  }),
  z.object({
    t: z.literal("block.settings"),
    at,
    blockId: uuid,
    patch: blockSettingsSchema,
  }),
  z.object({ t: z.literal("block.order"), at, blockIds: z.array(uuid).min(1).max(200) }),
  z.object({
    t: z.literal("meta"),
    at,
    patch: workoutMetaSchema.omit({ gymId: true }),
  }),
  z.object({
    t: z.literal("finish"),
    at,
    options: z.object({
      shareToFeed: z.boolean(),
      caption: z.string().max(1000).nullable(),
      photoUrl: z.string().max(2000).nullable(),
      unfinishedSets: z.enum(["delete", "complete", "keep"]),
      tzOffsetMinutes: z.number().int().nullable(),
    }),
  }),
  z.object({ t: z.literal("discard"), at }),
]);

export type ParsedOp = z.infer<typeof workoutOpSchema>;

/**
 * The envelope. Each op is checked on its own afterwards, so one the server
 * won't have is refused by itself instead of sinking everything queued with it.
 */
export const syncRequestSchema = z.object({
  v: z.literal(1),
  userId: z.string().min(1).max(200),
  workoutId: uuid,
  clientId: uuid,
  /** The phone's clock as it sent this, to correct the times inside. */
  now: at,
  baseRevision: z.number().int().nullable(),
  ops: z
    .array(z.object({ seq: z.number().int().min(1).max(2_000_000_000), op: z.unknown() }))
    .max(50),
});
