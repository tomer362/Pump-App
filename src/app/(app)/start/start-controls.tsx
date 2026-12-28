"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Play, ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { startEmptyWorkout } from "@/lib/actions/workout";
import { STILL_SYNCING, settleEndedWorkouts } from "@/lib/workout-sync";

export function StartControls({
  activeWorkoutId,
}: {
  activeWorkoutId: string | null;
}) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (activeWorkoutId) {
    return (
      <Button
        variant="volt"
        size="lg"
        block
        onClick={() => router.push(`/workout/${activeWorkoutId}`)}
      >
        Resume workout
        <ArrowRight className="size-4" strokeWidth={2.6} />
      </Button>
    );
  }

  return (
    <>
      <Button
        variant="volt"
        size="lg"
        block
        loading={loading}
        onClick={async () => {
          setLoading(true);
          setError(null);
          try {
            // The server allows one live session, and one finished without
            // signal still counts until it hears about it.
            const res = (await settleEndedWorkouts())
              ? await startEmptyWorkout()
              : { ok: false as const, error: STILL_SYNCING };
            if (res.ok && res.data) {
              router.push(`/workout/${res.data.workoutId}`);
              return;
            }
            setError(res.ok ? "Could not start" : res.error);
          } catch {
            setError("Couldn't start. Check your connection and try again.");
          }
          setLoading(false);
        }}
      >
        <Play className="size-4" fill="currentColor" />
        Start empty workout
      </Button>
      {error && <p className="text-danger mt-2 text-center text-[13px]">{error}</p>}
    </>
  );
}
