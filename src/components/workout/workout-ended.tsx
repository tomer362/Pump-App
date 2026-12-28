"use client";

import { useEffect, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { useSyncStatus } from "@/hooks/use-sync-status";
import { endWorkoutActivity } from "@/lib/workout-activity";
import type { Ending } from "@/lib/workout-outbox";
import { syncNow } from "@/lib/workout-sync";
import { WorkoutCelebration } from "./celebration";

/**
 * Where the workout screen goes once the session is over, whoever ended it and
 * whether or not the server has heard.
 *
 * It takes the screen's place rather than covering it: a finished workout that
 * can still be scrolled and ticked underneath is one somebody will tick.
 */
export function WorkoutEnded({
  workoutId,
  ending,
  unit,
}: {
  workoutId: string;
  ending: Ending;
  unit: "kg" | "lb";
}) {
  const router = useRouter();
  const status = useSyncStatus();
  const [leaving, startLeaving] = useTransition();
  const synced = ending.synced !== false && ending.synced !== null;
  // Discarded, or finished on another device: nothing to show for it here.
  const skipTo = !synced
    ? null
    : ending.kind === "discard"
      ? "/feed"
      : ending.local == null
        ? `/history/${workoutId}`
        : null;

  // Nothing is live any more: drop the lock-screen line, the armed rest alarm
  // and the icon badge. On arrival, not on the way out — the celebration is
  // dismissed by a tap that may never come.
  useEffect(() => endWorkoutActivity(), []);

  useEffect(() => {
    if (skipTo) router.replace(skipTo);
  }, [skipTo, router]);

  // The choreography runs for a second and a half before Done is offered, and
  // `/history/[id]` is prefetched by nothing else.
  useEffect(() => {
    if (synced && !skipTo) router.prefetch(`/history/${workoutId}`);
  }, [synced, skipTo, router, workoutId]);

  if (skipTo) return <div className="bg-bg fixed inset-0 z-[60]" />;

  if (ending.kind === "discard" || ending.local == null) {
    return (
      <div className="bg-bg fixed inset-0 z-[60] pt-safe pb-safe">
        <div className="mx-auto flex h-full max-w-lg flex-col justify-end px-6 py-10">
          <h1 className="font-display text-[32px] leading-[1.05] font-extrabold tracking-[-0.03em]">
            Workout discarded
          </h1>
          <p className="text-text-2 mt-2 text-[15px] leading-relaxed">
            It will be removed from your account when you have signal. You can
            close the app.
          </p>
          <Button
            block
            size="lg"
            variant="solid"
            className="mt-8"
            loading={status.sending}
            onClick={syncNow}
          >
            Try now
          </Button>
        </div>
      </div>
    );
  }

  return (
    <WorkoutCelebration
      summary={
        ending.synced ?? {
          ...ending.local,
          workoutId,
          prs: [],
          unlockedAchievements: [],
        }
      }
      unit={unit}
      waiting={!synced}
      signedOut={status.signedOut}
      pending={leaving || (!synced && status.sending)}
      // No `router.refresh()`: this URL now redirects to where we are already
      // going, and a second navigation would race the first.
      onDone={() => {
        if (!synced) {
          if (status.signedOut) router.push("/sign-in");
          else syncNow();
          return;
        }
        startLeaving(() => {
          router.replace(`/history/${workoutId}`);
        });
      }}
    />
  );
}
