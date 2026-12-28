/* -------------------------------------------------------------------------- *
 * Keeping the live workout's page openable with no signal.
 *
 * The outbox keeps the *sets*; this keeps the screen they are on. The page
 * tells `public/sw.js` to put one copy of itself aside, with the code it runs,
 * and the worker hands that back only when the network doesn't answer. It is
 * never a way to see old numbers: the copy is a shell, and the record in
 * `lib/workout-outbox.ts` outranks whatever was rendered into it.
 * -------------------------------------------------------------------------- */

async function tell(message: object) {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  try {
    const worker =
      navigator.serviceWorker.controller ??
      (await navigator.serviceWorker.ready).active;
    worker?.postMessage(message);
  } catch {
    /* No worker, no offline copy. The outbox still holds the sets. */
  }
}

/** Every built file this document has loaded so far. */
function loadedAssets(): string[] {
  const urls = [
    ...Array.from(document.scripts, (s) => s.src),
    ...Array.from(document.querySelectorAll("link[href]"), (l) => (l as HTMLLinkElement).href),
    ...performance.getEntriesByType("resource").map((e) => e.name),
  ];
  return [
    ...new Set(
      urls.filter((u) => u.startsWith(`${location.origin}/_next/static/`)),
    ),
  ];
}

/**
 * Call once the lazy pieces are loaded, or they won't be in the copy — and the
 * exercise picker is the first thing somebody at a taken machine reaches for.
 *
 * Production only: a dev build's files change under one name.
 */
export function rememberWorkoutPage(workoutId: string) {
  if (process.env.NODE_ENV !== "production") return;
  void tell({
    type: "page-remember",
    path: `/workout/${workoutId}`,
    assets: loadedAssets(),
  });
}

/** Finished, discarded or signed out. */
export function forgetWorkoutPage(workoutId?: string) {
  void tell({
    type: "page-forget",
    path: workoutId ? `/workout/${workoutId}` : null,
  });
}
