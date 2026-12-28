"use client";

import { useState } from "react";
import { Check, CircleDashed, Globe, Lock, Trash2 } from "lucide-react";
import { Sheet } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Input, Textarea } from "@/components/ui/primitives";
import { PhotoInput } from "@/components/ui/photo-input";
import { useSyncStatus } from "@/hooks/use-sync-status";
import type { FinishOptions, UnfinishedMode } from "@/lib/workout-ops";
import { cn, haptic } from "@/lib/utils";

export function FinishSheet({
  open,
  onClose,
  defaultName,
  defaultNote,
  uploadsEnabled,
  unfinishedCount,
  onNameChange,
  onNoteChange,
  onDiscard,
  onFinish,
}: {
  open: boolean;
  onClose: () => void;
  defaultName: string;
  defaultNote: string;
  uploadsEnabled: boolean;
  /** Sets left unticked. Above zero, finishing asks what to do with them. */
  unfinishedCount: number;
  onNameChange: (v: string) => void;
  onNoteChange: (v: string) => void;
  onDiscard: () => void;
  /**
   * End the session. It can't fail for want of a connection — the screen moves
   * to the summary either way — so this resolves when there is nothing more to
   * wait for.
   */
  onFinish: (options: FinishOptions) => Promise<void>;
}) {
  const { offline } = useSyncStatus();
  const [name, setName] = useState(defaultName);
  const [note, setNote] = useState(defaultNote);
  const [share, setShare] = useState(true);
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // Defaults to the truthful option: an unticked set was not performed, and
  // silently promoting it would invent volume and fake a personal record.
  const [unfinished, setUnfinished] = useState<UnfinishedMode>("keep");

  // The sheet stays mounted for the whole session and the screen can re-seed
  // its name and note from a fresh payload while it is closed; opening it
  // then has to read the current strings, or it writes the old ones back
  // through `onNameChange` the moment it opens.
  // Adjusted during render rather than in an effect, which is React's own
  // pattern for state that follows a prop change — and it lands before the
  // first paint of the open sheet, so there is no frame of stale text.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setName(defaultName);
      setNote(defaultNote);
    }
  }

  async function submit() {
    if (saving) return;
    setSaving(true);
    try {
      await onFinish({
        shareToFeed: share,
        caption: note || null,
        photoUrl,
        unfinishedSets: unfinishedCount > 0 ? unfinished : "delete",
        tzOffsetMinutes: new Date().getTimezoneOffset(),
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="Finish workout"
      footer={
        <Button block variant="volt" onClick={submit} loading={saving}>
          {unfinishedCount > 0 && unfinished === "complete"
            ? "Complete all and save"
            : "Finish and save"}
        </Button>
      }
    >
      <div className="space-y-5 px-4 pb-4">
        {unfinishedCount > 0 && (
          <div>
            <p className="text-text-3 mb-2 text-[11px] font-semibold tracking-[0.08em] uppercase">
              {unfinishedCount} set{unfinishedCount === 1 ? "" : "s"} not
              ticked off
            </p>
            <div className="space-y-2">
              <UnfinishedOption
                active={unfinished === "complete"}
                onClick={() => setUnfinished("complete")}
                icon={<Check className="size-4" strokeWidth={2.6} />}
                title="Mark them done"
                subtitle="You did them and forgot to tick. They count toward volume and records."
              />
              <UnfinishedOption
                active={unfinished === "keep"}
                onClick={() => setUnfinished("keep")}
                icon={<CircleDashed className="size-4" strokeWidth={2.4} />}
                title="Leave them unfinished"
                subtitle="Saved as skipped. They stay in the log but count for nothing."
              />
            </div>
            <button
              onClick={() => {
                haptic.light();
                onDiscard();
              }}
              className="press text-danger tap mt-2 flex w-full items-center justify-center gap-1.5 text-[13px] font-semibold"
            >
              <Trash2 className="size-4" />
              Discard the whole workout
            </button>
          </div>
        )}

        <div>
          <p className="text-text-3 mb-2 text-[11px] font-semibold tracking-[0.08em] uppercase">
            Workout name
          </p>
          <Input
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              onNameChange(e.target.value);
            }}
            maxLength={80}
          />
        </div>

        <div>
          <p className="text-text-3 mb-2 text-[11px] font-semibold tracking-[0.08em] uppercase">
            How did it go?
          </p>
          <Textarea
            rows={3}
            value={note}
            onChange={(e) => {
              setNote(e.target.value);
              onNoteChange(e.target.value);
            }}
            placeholder="Optional note — energy, niggles, what to change next time."
            maxLength={1000}
          />
        </div>

        {uploadsEnabled && (
          <div>
            <p className="text-text-3 mb-2 text-[11px] font-semibold tracking-[0.08em] uppercase">
              Photo
            </p>
            <PhotoInput
              value={photoUrl}
              onChange={setPhotoUrl}
              prefix="workouts"
              label="Add a photo"
            />
            {offline && !photoUrl && (
              <p className="text-text-3 mt-2 text-[12px]">
                Adding a photo needs a connection. You can still finish
                without one.
              </p>
            )}
          </div>
        )}

        <div>
          <p className="text-text-3 mb-2 text-[11px] font-semibold tracking-[0.08em] uppercase">
            Visibility
          </p>
          <div className="flex gap-2">
            <VisibilityOption
              active={share}
              onClick={() => setShare(true)}
              icon={<Globe className="size-4" />}
              title="Share"
              subtitle="Appears in your friends' feed"
            />
            <VisibilityOption
              active={!share}
              onClick={() => setShare(false)}
              icon={<Lock className="size-4" />}
              title="Private"
              subtitle="Only you can see it"
            />
          </div>
        </div>

      </div>
    </Sheet>
  );
}

/**
 * Full-width rather than side-by-side: the difference between these two is the
 * difference between a real record and an invented one, and the subtitle is
 * what carries that — it has to be readable, not squeezed into half a row.
 */
function UnfinishedOption({
  active,
  onClick,
  icon,
  title,
  subtitle,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  title: string;
  subtitle: string;
}) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "press rounded-field flex w-full items-start gap-2.5 border p-3 text-left transition-colors",
        active ? "border-volt bg-volt-fade" : "border-hairline bg-surface-2",
      )}
    >
      <span
        className={cn(
          "mt-px shrink-0",
          active ? "text-volt" : "text-text-3",
        )}
      >
        {icon}
      </span>
      <span className="min-w-0">
        <span
          className={cn(
            "block text-[14px] font-semibold",
            active ? "text-volt" : "text-text-1",
          )}
        >
          {title}
        </span>
        <span className="text-text-3 mt-0.5 block text-[12px] leading-snug">
          {subtitle}
        </span>
      </span>
    </button>
  );
}

function VisibilityOption({
  active,
  onClick,
  icon,
  title,
  subtitle,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  title: string;
  subtitle: string;
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        "press rounded-field flex-1 border p-3 text-left transition-colors",
        active
          ? "border-volt bg-volt-fade"
          : "border-hairline bg-surface-2",
      )}
    >
      <span className={cn("flex items-center gap-1.5", active && "text-volt")}>
        {icon}
        <span className="text-[14px] font-semibold">{title}</span>
      </span>
      <span className="text-text-3 mt-0.5 block text-[12px] leading-snug">
        {subtitle}
      </span>
    </button>
  );
}
