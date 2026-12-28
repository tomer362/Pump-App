"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { CloudOff, CloudUpload } from "lucide-react";
import { Sheet } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { useSyncStatus } from "@/hooks/use-sync-status";
import { isDurable } from "@/lib/workout-outbox";
import { syncNow } from "@/lib/workout-sync";
import { haptic } from "@/lib/utils";

/** Long enough that an ordinary save never shows itself. */
const SLOW_MS = 2000;

/**
 * Says that some of this workout is only on the phone so far.
 *
 * Neutral, never volt: it isn't a result, and nothing is being asked of the
 * lifter. It shows up when there is something to say and is otherwise absent,
 * because a mark that is always there stops being read.
 */
export function SyncBadge({ pending }: { pending: number }) {
  const status = useSyncStatus();
  const [open, setOpen] = useState(false);
  const waiting = pending > 0;
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const id = window.setTimeout(() => setSlow(true), SLOW_MS);
    return () => {
      window.clearTimeout(id);
      setSlow(false);
    };
  }, [waiting]);

  const cut = status.offline || status.signedOut;
  const shown = cut || slow;
  const Icon = cut ? CloudOff : CloudUpload;
  const count = `${pending} change${pending === 1 ? "" : "s"}`;

  return (
    <>
      {shown && (
        <button
          type="button"
          onClick={() => {
            haptic.light();
            setOpen(true);
          }}
          aria-label={
            waiting ? `${count} not synced yet` : "Offline. Saving on this phone"
          }
          className="press hit-slop text-text-3 absolute top-0 right-3 z-10 flex h-[26px] items-center gap-1"
        >
          <Icon className="size-3.5" strokeWidth={2.4} />
          {waiting && <span className="num text-[11px] font-semibold">{pending}</span>}
        </button>
      )}

      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        title={
          !waiting && !cut
            ? "Everything is synced"
            : status.offline
              ? "No connection"
              : status.signedOut
                ? "Signed out"
                : "Syncing"
        }
        footer={
          waiting && !status.signedOut ? (
            <Button block variant="solid" loading={status.sending} onClick={syncNow}>
              Try now
            </Button>
          ) : (
            <Button block variant="solid" onClick={() => setOpen(false)}>
              Done
            </Button>
          )
        }
      >
        <div className="text-text-2 space-y-3 px-4 pb-4 text-[14px] leading-relaxed">
          {waiting ? (
            <p>
              <span className="text-text-1 font-medium">
                {count} saved on this phone.
              </span>{" "}
              {status.signedOut
                ? "Sign in again to sync."
                : "Keep logging. Pump syncs by itself when you have signal."}
            </p>
          ) : cut ? (
            <p>
              Keep logging. Everything you do here is saved on this phone, and
              Pump syncs by itself when you have signal.
            </p>
          ) : (
            <p>Every change in this workout is in your account.</p>
          )}
          {waiting && !isDurable() && (
            <p className="text-danger">
              This phone won&apos;t let Pump store anything, so these changes
              are lost if you close the app before they sync.
            </p>
          )}
          {status.signedOut && (
            <Link
              href="/sign-in"
              className="press tap text-text-1 inline-flex items-center font-semibold underline underline-offset-4"
            >
              Sign in
            </Link>
          )}
        </div>
      </Sheet>
    </>
  );
}
