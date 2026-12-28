import { clearScrollMemory } from "@/lib/scroll-memory";
import { clearSessionMemory } from "@/lib/session-memory";
import { endWorkoutActivity } from "@/lib/workout-activity";

/**
 * Remove everything this browser holds about an account that no longer exists.
 *
 * Wider than sign-out, which keeps device preferences because the same person
 * is expected back: every `pump.` key goes, along with the push subscription
 * and anything a live workout left on the lock screen.
 */
export async function forgetDevice() {
  endWorkoutActivity();
  clearScrollMemory();
  clearSessionMemory();
  for (const store of ["localStorage", "sessionStorage"] as const) {
    try {
      const area = window[store];
      for (const key of Object.keys(area)) {
        if (key.startsWith("pump.")) area.removeItem(key);
      }
    } catch {
      /* Private mode: nothing was stored. */
    }
  }
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    const sub = await reg?.pushManager?.getSubscription();
    await sub?.unsubscribe();
  } catch {
    /* The server's copy is already gone, so nothing will be sent to it. */
  }
}
