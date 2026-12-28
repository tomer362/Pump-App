"use client";

import { useEffect } from "react";
import { startWorkoutSync } from "@/lib/workout-sync";

/**
 * In the root layout rather than on the workout screen: sets logged with no
 * signal have to sync from whatever screen the lifter is on when it returns.
 */
export function WorkoutSyncRunner() {
  useEffect(() => startWorkoutSync(), []);
  return null;
}
