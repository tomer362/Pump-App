import { showToast } from "@/components/ui/toast";
import { markWorkoutEnded } from "@/lib/ended-workouts";
import {
  allRecords,
  append,
  readRecord,
  settle,
  subscribeOutbox,
  updateRecord,
  writeRecord,
  type LiveRecord,
} from "@/lib/workout-outbox";
import { MAX_BATCH, type SyncResponse, type WorkoutOp } from "@/lib/workout-ops";
import { forgetWorkoutPage } from "@/lib/workout-page-cache";

/* -------------------------------------------------------------------------- *
 * Emptying the outbox.
 *
 * One request at a time, in order, for as long as there is anything to send.
 * Nothing here polls: it runs when a change is made, when the phone says it is
 * back online, when the app comes to the front, and — only while something is
 * waiting *and* the app is on screen — on a backoff that tops out at a minute.
 *
 * `navigator.onLine` is believed when it says no and never when it says yes.
 * Gym wifi with no uplink, a captive portal and one bar of 4G all say yes.
 * -------------------------------------------------------------------------- */

const ENDPOINT = "/api/workout/sync";
const TIMEOUT_MS = 10_000;
const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 60_000;
/** Typing a name is one change per keystroke; send them by the handful. */
const TYPING_MS = 2_500;
/** Browsers cap a `keepalive` body, and refuse the request past it. */
const KEEPALIVE_MAX = 60_000;

export type SyncStatus = {
  /** The last attempt didn't reach the server. */
  offline: boolean;
  /** The session expired. The queue is kept; only signing in moves it. */
  signedOut: boolean;
  sending: boolean;
};

const IDLE: SyncStatus = { offline: false, signedOut: false, sending: false };
let status: SyncStatus = IDLE;
const statusListeners = new Set<() => void>();

function setStatus(patch: Partial<SyncStatus>) {
  const next = { ...status, ...patch };
  if (
    next.offline === status.offline &&
    next.signedOut === status.signedOut &&
    next.sending === status.sending
  ) {
    return;
  }
  status = next;
  for (const l of statusListeners) l();
}

export const getSyncStatus = () => status;
export const getServerSyncStatus = () => IDLE;
export function subscribeSyncStatus(l: () => void) {
  statusListeners.add(l);
  return () => {
    statusListeners.delete(l);
  };
}

/* -------------------------------------------------------------------------- */
/* What the screen calls                                                       */
/* -------------------------------------------------------------------------- */

/** Workouts whose screen is mounted, and so says for itself what happened. */
const onScreen = new Set<string>();
/** Ids to ask the server about even with nothing to send. */
const toCheck = new Set<string>();
/**
 * Records belonging to whoever was signed in here before. Left alone: they are
 * that person's sets, still waiting for them, and nothing of this one's may
 * wait on them.
 */
const foreign = new Set<string>();
const ownRecords = () => allRecords().filter((r) => !foreign.has(r.workoutId));

/** Mounting: make sure what is showing is the latest. */
export function openWorkout(workoutId: string) {
  onScreen.add(workoutId);
  toCheck.add(workoutId);
  kick();
  return () => {
    onScreen.delete(workoutId);
    // Seen and synced: the record has done its job. Not before leaving, or the
    // screen would fall back to the live workout underneath the celebration.
    if (readRecord(workoutId)?.ending?.synced) writeRecord(workoutId, null);
  };
}

/** Queue a change. It is on disk before this returns. */
export function commitOp(workoutId: string, op: WorkoutOp) {
  const next = updateRecord(workoutId, (r) => (r.ending ? r : append(r, op)));
  if (next?.pending.length) requestPersistence();
  kick(op.t === "meta" ? TYPING_MS : 0);
}

/** Finish or discard: the last change there will be. */
export function endLocally(
  workoutId: string,
  op: Extract<WorkoutOp, { t: "finish" | "discard" }>,
  ending: NonNullable<LiveRecord["ending"]>,
) {
  updateRecord(workoutId, (r) => (r.ending ? r : { ...append(r, op), ending }));
  retryMs = RETRY_MIN_MS;
  kick();
}

/** Sign-out: these are one account's sets. */
export function clearOwnRecords() {
  for (const r of ownRecords()) writeRecord(r.workoutId, null);
}

const endingPending = (r: LiveRecord) => r.ending != null && !r.ending.synced;

/**
 * Before starting another workout: the server allows one live session, and
 * still counts the one that ended on this phone until it hears about it.
 * False when it can't be told yet.
 */
export async function settleEndedWorkouts(timeoutMs = 8_000): Promise<boolean> {
  if (!ownRecords().some(endingPending)) return true;
  retryMs = RETRY_MIN_MS;
  kick();
  return waitFor(() => !ownRecords().some(endingPending), timeoutMs);
}

/** For the few things that can't be queued. Also retries, so a stale "offline"
 *  answers itself the next time somebody runs into it. */
export function isOffline(): boolean {
  if (navigator.onLine === false) return true;
  if (status.offline) syncNow();
  return status.offline;
}

/** The sync sheet's button. */
export function syncNow() {
  retryMs = RETRY_MIN_MS;
  kick();
}

export const unsyncedCount = () =>
  ownRecords().reduce((n, r) => n + r.pending.length, 0);

/** Sign-out: get everything out of the door. False if some of it wouldn't go. */
export async function syncEverything(timeoutMs = 8_000): Promise<boolean> {
  const clear = () => unsyncedCount() === 0;
  if (clear()) return true;
  retryMs = RETRY_MIN_MS;
  kick();
  return waitFor(clear, timeoutMs);
}

export const STILL_SYNCING =
  "Your last workout hasn't synced yet. Get some signal and try again.";

function waitFor(done: () => boolean, timeoutMs: number): Promise<boolean> {
  // Known hopeless, and nothing would happen to say so.
  if (navigator.onLine === false) return Promise.resolve(done());
  return new Promise((resolve) => {
    const finish = (value: boolean) => {
      window.clearTimeout(timer);
      stopOutbox();
      stopStatus();
      resolve(value);
    };
    const check = () => {
      if (done()) finish(true);
      // One attempt that fails is the answer; no point in the whole wait.
      else if (!status.sending && (status.offline || status.signedOut)) finish(false);
    };
    const timer = window.setTimeout(() => finish(done()), timeoutMs);
    const stopOutbox = subscribeOutbox(check);
    const stopStatus = subscribeSyncStatus(check);
  });
}

/* -------------------------------------------------------------------------- */
/* The runner                                                                  */
/* -------------------------------------------------------------------------- */

let timer: number | null = null;
let timerAt = 0;
let running = false;
let again = false;
let retryMs = RETRY_MIN_MS;

/** Ask for a run. A sooner one already asked for stands. */
export function kick(delayMs = 0) {
  const at = Date.now() + delayMs;
  if (timer != null) {
    if (timerAt <= at) return;
    window.clearTimeout(timer);
  }
  timerAt = at;
  timer = window.setTimeout(() => {
    timer = null;
    void run();
  }, delayMs);
}

const hasWork = () =>
  toCheck.size > 0 || ownRecords().some((r) => r.pending.length > 0);

async function run() {
  if (running) {
    again = true;
    return;
  }
  if (!hasWork()) return;
  if (navigator.onLine === false) {
    setStatus({ offline: true });
    return; // The `online` event is the retry.
  }
  running = true;
  setStatus({ sending: true });
  let reached = true;
  try {
    reached = await withLock(drain);
  } finally {
    running = false;
    setStatus({ sending: false, offline: !reached });
  }
  if (reached) {
    retryMs = RETRY_MIN_MS;
    if (again && !status.signedOut) kick();
  } else if (document.visibilityState === "visible") {
    kick(retryMs * (0.8 + Math.random() * 0.4));
    retryMs = Math.min(RETRY_MAX_MS, retryMs * 2);
  }
  again = false;
}

/**
 * One tab at a time. Two draining the same queue would be harmless — the
 * server's cursor sees to that — but every request would go twice.
 */
async function withLock(fn: () => Promise<boolean>): Promise<boolean> {
  if (!navigator.locks) return fn();
  // A tab the browser has frozen can sit on the lock for good. Waiting longer
  // than a request could take means that is what happened.
  const held = new AbortController();
  const giveUp = window.setTimeout(() => held.abort(), TIMEOUT_MS * 1.5);
  let started = false;
  try {
    return await navigator.locks.request(
      "pump-workout-sync",
      { signal: held.signal },
      () => {
        started = true;
        window.clearTimeout(giveUp);
        return fn();
      },
    );
  } catch (e) {
    if (started) throw e;
    return fn();
  } finally {
    window.clearTimeout(giveUp);
  }
}

/** False as soon as the server can't be reached. */
async function drain(): Promise<boolean> {
  for (const id of new Set([...toCheck, ...ownRecords().map((r) => r.workoutId)])) {
    for (;;) {
      const record = readRecord(id);
      if (!record) toCheck.delete(id);
      if (!record || (!record.pending.length && !toCheck.has(id))) break;
      const res = await send(record);
      if (!res) return false;
      toCheck.delete(id);
      if (!handle(record, res)) break;
    }
  }
  return true;
}

async function send(record: LiveRecord): Promise<SyncResponse | null> {
  const ops = record.pending.slice(0, MAX_BATCH);
  const through = ops.at(-1)?.seq ?? 0;
  if (through > record.sentThrough) {
    // On disk before it leaves: a reply lost to a force-quit must not let the
    // next launch rewrite a change the server may already hold.
    updateRecord(record.workoutId, (r) => ({
      ...r,
      sentThrough: Math.max(r.sentThrough, through),
    }));
  }
  const body = JSON.stringify({
    v: 1,
    userId: record.userId,
    workoutId: record.workoutId,
    clientId: record.clientId,
    now: Date.now(),
    baseRevision: record.revision,
    ops,
  });
  const abort = new AbortController();
  const giveUp = window.setTimeout(() => abort.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal: abort.signal,
      // Survives the app being put away with the request in flight.
      keepalive: body.length < KEEPALIVE_MAX,
      cache: "no-store",
      redirect: "error",
    });
    // Anything that isn't our own answer is no answer: a captive portal says
    // 200 to everything, and a crashed function says 500 in HTML.
    const json = (await res.json()) as SyncResponse;
    return json?.v === 1 && typeof json.status === "string" ? json : null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(giveUp);
  }
}

const changes = (n: number) => `${n} change${n === 1 ? "" : "s"}`;

/** True to carry on with this workout's queue. */
function handle(sent: LiveRecord, res: SyncResponse): boolean {
  const id = sent.workoutId;
  switch (res.status) {
    case "wrong_user":
      foreign.add(id);
      if (onScreen.has(id)) setStatus({ signedOut: true });
      return false;

    case "signed_out":
      setStatus({ signedOut: true });
      return false;

    case "ok": {
      setStatus({ signedOut: false });
      updateRecord(id, (r) => settle(r, res));
      // The snapshot that came with a refusal has already put the screen right.
      if (res.refused.length) showToast(res.refused[0].error);
      // An answer that acknowledges nothing would be asked for forever.
      return res.lastSeq >= (sent.pending[0]?.seq ?? Infinity);
    }

    case "finished":
      setStatus({ signedOut: false });
      markWorkoutEnded(id);
      forgetWorkoutPage(id);
      if (res.lost > 0) {
        showToast(
          `This workout was finished on another device, so ${changes(res.lost)} from this phone couldn't be added. You can edit it in History.`,
          "error",
          8000,
        );
      }
      if (onScreen.has(id)) {
        updateRecord(id, (r) => ({
          ...r,
          pending: [],
          ending: {
            kind: "finish",
            at: r.ending?.at ?? Date.now(),
            local: r.ending?.kind === "finish" ? r.ending.local : null,
            synced: res.summary ?? { ...NOTHING, workoutId: id },
          },
        }));
      } else {
        writeRecord(id, null);
        if (res.summary) {
          const n = res.summary.prs.length;
          showToast(
            n ? `Workout synced. ${n} new record${n === 1 ? "" : "s"}.` : "Workout synced.",
            "info",
          );
        }
      }
      return false;

    case "gone":
      setStatus({ signedOut: false });
      markWorkoutEnded(id);
      forgetWorkoutPage(id);
      if (sent.ending?.kind !== "discard" && res.lost > 0) {
        showToast(
          `This workout was deleted on another device, so ${changes(res.lost)} from this phone couldn't be saved.`,
          "error",
          8000,
        );
      }
      if (onScreen.has(id)) {
        updateRecord(id, (r) => ({
          ...r,
          pending: [],
          ending: { kind: "discard", at: Date.now(), synced: true },
        }));
      } else {
        writeRecord(id, null);
      }
      return false;
  }
}

/** Finished, with no figures to show for it: the history page has them. */
const NOTHING = {
  durationSeconds: 0,
  totalVolumeKg: 0,
  totalSets: 0,
  totalReps: 0,
  prs: [],
  unlockedAchievements: [],
};

let asked = false;
/** Ask the browser not to evict this under storage pressure. */
function requestPersistence() {
  if (asked) return;
  asked = true;
  void navigator.storage?.persist?.().catch(() => undefined);
}

/** Mounted once, in the root layout: it runs whatever screen is up. */
export function startWorkoutSync() {
  // A record with nothing to send may be for a workout that ended elsewhere,
  // and nothing else would ever clear it away.
  for (const r of allRecords()) {
    if (r.ending?.synced && !onScreen.has(r.workoutId)) writeRecord(r.workoutId, null);
    else toCheck.add(r.workoutId);
  }
  const onOffline = () => {
    if (hasWork() || onScreen.size) setStatus({ offline: true });
  };
  const onOnline = () => {
    // Clears the notice even with an empty queue, where no request would.
    setStatus({ offline: false });
    syncNow();
  };
  // Going away as much as coming back: it is the last chance to send.
  const onVisibility = () => syncNow();
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOffline);
  document.addEventListener("visibilitychange", onVisibility);
  syncNow();
  return () => {
    window.removeEventListener("online", onOnline);
    window.removeEventListener("offline", onOffline);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}
