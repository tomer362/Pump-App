import { isUuid } from "@/lib/uuid";
import {
  applyOps,
  mergeOps,
  type LiveDoc,
  type LocalSummary,
  type SequencedOp,
  type SyncedSummary,
  type SyncResponse,
  type WorkoutOp,
} from "@/lib/workout-ops";

/* -------------------------------------------------------------------------- *
 * The live workout, on this phone.
 *
 * One record per workout in `localStorage`: the last state the server
 * confirmed, the changes it hasn't taken yet, and how the session ended if it
 * has. The screen reads the two added together; `lib/workout-sync.ts` empties
 * the second into the first.
 *
 * `localStorage` and not IndexedDB because it is synchronous. A set is ticked
 * and the phone goes in a pocket: iOS can suspend or kill an installed PWA in
 * that instant, and a write that was still a promise is a set that was lost.
 * Not `sessionStorage` either — that goes with the window, and a force-quit is
 * exactly the case.
 *
 * The transitions are pure functions over a record, exported for vitest; the
 * module state under them is only a cache of what storage says.
 * -------------------------------------------------------------------------- */

const PREFIX = "pump.live.";

export type Ending =
  | {
      kind: "finish";
      at: number;
      /**
       * What the phone could work out alone. Null when it wasn't this phone
       * that finished it, so there is nothing here to celebrate.
       */
      local: LocalSummary | null;
      /** The server's version, once it has answered. */
      synced: SyncedSummary | null;
    }
  /** Thrown away here, or deleted on another device. */
  | { kind: "discard"; at: number; synced: boolean };

export type LiveRecord = {
  v: 1;
  userId: string;
  workoutId: string;
  /** Names this queue to the server's cursor. Minted with the record. */
  clientId: string;
  startedAt: number;
  /** Confirmed by the server, as of `revision`. */
  base: LiveDoc;
  revision: number;
  pending: SequencedOp[];
  nextSeq: number;
  /**
   * The highest change ever put in a request, answered or not. Anything at or
   * below it may already be saved, so it can be resent but never rewritten.
   */
  sentThrough: number;
  ending: Ending | null;
};

export type WorkoutSeed = {
  userId: string;
  workoutId: string;
  startedAt: number;
  revision: number;
  doc: LiveDoc;
};

/** `crypto.randomUUID` needs a secure context, which a LAN dev server isn't. */
export function newId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/* -------------------------------------------------------------------------- */
/* Transitions                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Fold the page's payload into the record.
 *
 * Neither is newer by default. The payload can come out of the Router Cache,
 * or out of the service worker's copy of the page from an hour ago, and the
 * record can predate a set logged on another device. `revision` settles it;
 * on a tie the record wins, being the same state without the round trip.
 */
export function reconcile(
  record: LiveRecord | null,
  seed: WorkoutSeed,
): LiveRecord {
  if (!record || record.userId !== seed.userId) {
    return {
      v: 1,
      userId: seed.userId,
      workoutId: seed.workoutId,
      clientId: newId(),
      startedAt: seed.startedAt,
      base: seed.doc,
      revision: seed.revision,
      pending: [],
      nextSeq: 1,
      sentThrough: 0,
      ending: null,
    };
  }
  if (seed.revision <= record.revision) return record;
  return { ...record, base: seed.doc, revision: seed.revision };
}

export function append(record: LiveRecord, op: WorkoutOp): LiveRecord {
  const last = record.pending.at(-1);
  if (last && last.seq > record.sentThrough) {
    const merged = mergeOps(last.op, op);
    if (merged) {
      return {
        ...record,
        pending: [...record.pending.slice(0, -1), { seq: last.seq, op: merged }],
      };
    }
  }
  return {
    ...record,
    // Nothing queued matters once the whole session is being thrown away.
    pending: [
      ...(op.t === "discard" ? [] : record.pending),
      { seq: record.nextSeq, op },
    ],
    nextSeq: record.nextSeq + 1,
  };
}

/** What the screen shows. */
export function viewOf(record: LiveRecord): LiveDoc {
  return applyOps(
    record.base,
    record.pending.map((p) => p.op),
  );
}

/** Take the server's answer to a batch. Null: the workout is over with. */
export function settle(
  record: LiveRecord,
  res: Extract<SyncResponse, { status: "ok" }>,
): LiveRecord {
  const acked = record.pending.filter((p) => p.seq <= res.lastSeq);
  const pending = record.pending.filter((p) => p.seq > res.lastSeq);
  const refused = new Set(res.refused.map((r) => r.seq));
  // An answer that lost a race with a later one mustn't wind the state back.
  const older = res.revision < record.revision;
  return {
    ...record,
    base: older
      ? record.base
      : res.snapshot
        ? res.snapshot.doc
        : applyOps(
            record.base,
            acked.filter((p) => !refused.has(p.seq)).map((p) => p.op),
          ),
    revision: older ? record.revision : res.revision,
    pending,
    // A finish or a discard the server turned down: the session is live again.
    ending:
      record.ending && acked.some((p) => p.op.t === "finish" || p.op.t === "discard")
        ? null
        : record.ending,
  };
}

/* -------------------------------------------------------------------------- */
/* Storage                                                                     */
/* -------------------------------------------------------------------------- */

type Cell = { raw: string | null; record: LiveRecord | null };

const cells = new Map<string, Cell>();
const listeners = new Set<() => void>();
/** Set once a write is refused: private mode, or a full disk. */
let memoryOnly = false;

/** Whether what is queued would survive the app being closed. */
export function isDurable() {
  return !memoryOnly;
}

function parse(raw: string): LiveRecord | null {
  try {
    const r = JSON.parse(raw) as LiveRecord;
    if (
      r?.v !== 1 ||
      !isUuid(r.workoutId) ||
      !isUuid(r.clientId) ||
      !Array.isArray(r.pending) ||
      !Array.isArray(r.base?.blocks)
    ) {
      return null;
    }
    return r;
  } catch {
    return null;
  }
}

/**
 * Re-read every time and parse only when the text changed. Another tab may
 * have written since, and the identity has to hold still between changes for
 * `useSyncExternalStore`.
 */
export function readRecord(workoutId: string): LiveRecord | null {
  if (typeof window === "undefined") return null;
  const cell = cells.get(workoutId);
  if (memoryOnly) return cell?.record ?? null;
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(PREFIX + workoutId);
  } catch {
    return cell?.record ?? null;
  }
  if (cell && cell.raw === raw) return cell.record;
  const record = raw ? parse(raw) : null;
  cells.set(workoutId, { raw, record });
  return record;
}

export function writeRecord(workoutId: string, record: LiveRecord | null) {
  const raw = record ? JSON.stringify(record) : null;
  try {
    if (raw) window.localStorage.setItem(PREFIX + workoutId, raw);
    else window.localStorage.removeItem(PREFIX + workoutId);
  } catch {
    // Everything still works for as long as the page is open, and the sync
    // sheet says that is all it is.
    if (record) {
      memoryOnly = true;
      try {
        // What is still on disk is now behind, and it would hand out sequence
        // numbers the server has already counted. Better none than that.
        window.localStorage.removeItem(PREFIX + workoutId);
      } catch {
        /* Storage is refusing us altogether, so there is nothing there. */
      }
    }
  }
  cells.set(workoutId, { raw, record });
  for (const l of listeners) l();
}

/** Read, change, write — against storage as it is now, not as last seen. */
export function updateRecord(
  workoutId: string,
  change: (r: LiveRecord) => LiveRecord | null,
): LiveRecord | null {
  const current = readRecord(workoutId);
  if (!current) return null;
  const next = change(current);
  if (next !== current) writeRecord(workoutId, next);
  return next;
}

export function allRecords(): LiveRecord[] {
  if (typeof window === "undefined") return [];
  const ids = new Set(memoryOnly ? cells.keys() : []);
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (key?.startsWith(PREFIX)) ids.add(key.slice(PREFIX.length));
    }
  } catch {
    /* Whatever is in memory is all there is. */
  }
  return [...ids].flatMap((id) => readRecord(id) ?? []);
}

export function subscribeOutbox(onChange: () => void) {
  listeners.add(onChange);
  // Another tab's write. This one's never raises a `storage` event here.
  const onStorage = (e: StorageEvent) => {
    if (e.key == null || e.key.startsWith(PREFIX)) onChange();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener("storage", onStorage);
  };
}
