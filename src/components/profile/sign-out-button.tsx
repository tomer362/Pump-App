"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { LogOut } from "lucide-react";
import { Button } from "@/components/ui/button";
import { authClient } from "@/lib/auth-client";
import { clearScrollMemory } from "@/lib/scroll-memory";
import { clearSessionMemory } from "@/lib/session-memory";
import { Sheet } from "@/components/ui/sheet";
import { clearOfflineLibrary } from "@/lib/offline-library";
import { forgetWorkoutPage } from "@/lib/workout-page-cache";
import { clearOwnRecords, syncEverything, unsyncedCount } from "@/lib/workout-sync";
import { showToast } from "@/components/ui/toast";

export function SignOutButton() {
  const router = useRouter();
  const [loading, setLoading] = useState(false);

  /** Changes that exist only on this phone, once syncing them has failed. */
  const [unsynced, setUnsynced] = useState(0);

  async function signOut() {
    setLoading(true);
    try {
      const { error } = await authClient.signOut();
      if (error) throw new Error(error.message);
    } catch {
      // Still signed in, so nothing of theirs is cleared.
      setLoading(false);
      showToast("Couldn't sign out. Check your connection and try again.");
      return;
    }
    // Storage outlives a sign-out in the same tab, and all of this is one
    // account's data: offsets into their history, cached rows of their feed,
    // the last thing they searched for, the workout they are in.
    clearScrollMemory();
    clearSessionMemory();
    clearOwnRecords();
    clearOfflineLibrary();
    forgetWorkoutPage();
    router.replace("/sign-in");
    router.refresh();
  }

  return (
    <>
      <Button
        block
        variant="ghost"
        className="text-text-3"
        loading={loading}
        onClick={async () => {
          setLoading(true);
          if (await syncEverything()) return signOut();
          setLoading(false);
          setUnsynced(unsyncedCount());
        }}
      >
        <LogOut className="size-4" />
        Sign out
      </Button>

      <Sheet
        open={unsynced > 0}
        onClose={() => setUnsynced(0)}
        title="Sign out and lose changes?"
      >
        <div className="px-4 pb-5">
          <p className="text-text-2 text-[14px] leading-relaxed">
            {unsynced} change{unsynced === 1 ? "" : "s"} to your workout{" "}
            {unsynced === 1 ? "hasn't" : "haven't"} synced yet. Signing out
            deletes {unsynced === 1 ? "it" : "them"} from this phone.
          </p>
          <div className="mt-5 space-y-2">
            <Button block variant="solid" onClick={() => setUnsynced(0)}>
              Stay signed in
            </Button>
            <Button
              block
              variant="danger"
              loading={loading}
              onClick={() => {
                setUnsynced(0);
                void signOut();
              }}
            >
              Sign out anyway
            </Button>
          </div>
        </div>
      </Sheet>
    </>
  );
}
