"use client";

import { useSyncExternalStore } from "react";
import {
  getServerSyncStatus,
  getSyncStatus,
  subscribeSyncStatus,
  type SyncStatus,
} from "@/lib/workout-sync";

export function useSyncStatus(): SyncStatus {
  return useSyncExternalStore(
    subscribeSyncStatus,
    getSyncStatus,
    getServerSyncStatus,
  );
}
