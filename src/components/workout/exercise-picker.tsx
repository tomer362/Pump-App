"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { Check, Loader2, Plus, Search, X } from "lucide-react";
import { Sheet } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Badge, HighlightedText, Input } from "@/components/ui/primitives";
import { Chip, ExerciseForm } from "@/components/exercise/exercise-form";
import { useExerciseBatches } from "@/components/exercise/use-exercise-batches";
import {
  ImportedReveal,
  importedRevealState,
} from "@/components/exercise/imported-reveal";
// Statically imported: `use-exercise-batches` — which this component always
// uses — already pulls this module in, so deferring it saved nothing, and as a
// lazy import nested inside a lazily-loaded component it asked for a chunk the
// bundler had not emitted.
import { getReplacementSuggestionsAction } from "@/lib/actions/exercise-search";
import { similarOffline } from "@/lib/offline-library";
import { isOffline } from "@/lib/workout-sync";
import { showToast } from "@/components/ui/toast";
import { useLongPress } from "@/hooks/use-long-press";
import type { ExerciseListItem } from "@/lib/queries/exercise";
import { MUSCLES, EQUIPMENT } from "@/lib/db/schema";
import { cn, haptic, labelize } from "@/lib/utils";

// Lazy, unlike `use-exercise-batches` above: the About body is only ever
// reached by holding a row, so a picker that is merely opened — the common
// case, mid-workout, on a phone — should not pay for it.
const ExerciseAboutSheetBody = dynamic(() =>
  import("@/components/exercise/exercise-about").then(
    (m) => m.ExerciseAboutSheetBody,
  ),
);

const MUSCLE_FILTERS = ["all", ...MUSCLES] as const;
const EQUIPMENT_FILTERS = ["all", ...EQUIPMENT] as const;

export function ExercisePicker({
  open,
  onClose,
  onConfirm,
  // Opens straight into the create form. The exercise browser's own "Create
  // custom exercise" button reuses this sheet, and dropping the user into a
  // search list they didn't ask for was one tap of pure confusion.
  startCreating = false,
  // "replace" swaps one movement for another: exactly one row can be selected
  // and the sheet opens on suggestions for `replacing` rather than on the
  // whole library, because the exercise you want is nearly always one of them.
  mode = "add",
  replacing,
  alreadyIn,
}: {
  open: boolean;
  onClose: () => void;
  /**
   * The chosen ids, and the rows they came from where this sheet still has
   * them. The workout screen needs the candidate's `trackingType` *before* it
   * calls the server — it decides from that whether a replacement is alike
   * enough to offer to carry the logged sets across. An exercise created inline
   * has no row here, so the second argument can come back short; a caller that
   * can't find its item takes the conservative path.
   */
  onConfirm: (exerciseIds: string[], items: ExerciseListItem[]) => void;
  startCreating?: boolean;
  mode?: "add" | "replace";
  /** The exercise being swapped out — its id and name. Replace mode only. */
  replacing?: { id: string; name: string } | null;
  /**
   * Exercise id → how many times it is already on the board. A count, not a
   * flag: a second block of the same lift is legal, so this marks rather than
   * blocks, and "×2" says more than a tick would.
   */
  alreadyIn?: Record<string, number>;
}) {
  const single = mode === "replace";
  const [query, setQuery] = useState("");
  const [muscle, setMuscle] = useState<(typeof MUSCLE_FILTERS)[number]>("all");
  const [equipment, setEquipment] =
    useState<(typeof EQUIPMENT_FILTERS)[number]>("all");
  // Tagged with the exercise being replaced; see the derivation below. `null`
  // is add mode, where there is no exercise for the choice to belong to.
  const [selectedFor, setSelectedFor] = useState<{
    for: string | null;
    ids: string[];
  }>({ for: null, ids: [] });
  const [creating, setCreating] = useState(startCreating);
  const [showImported, setShowImported] = useState(false);

  // Rows arrive in scroll-driven batches: the sheet paints on the first one
  // instead of waiting for the whole library.
  const {
    recent,
    rest,
    imported,
    loading,
    failed,
    loadingMore,
    exhausted,
    sentinelRef,
    refresh,
  } = useExerciseBatches({ query, muscle, equipment }, { enabled: open });

  // Curated alternatives for the movement being swapped out, then same-muscle
  // fallbacks. Only ever fetched for the exercise actually being replaced, and
  // only while that sheet is open.
  // Kept with the id they were fetched for rather than cleared on the way in:
  // that way a result that lands after the sheet has moved on to another
  // exercise is ignored instead of rendered under the wrong heading.
  const [suggestions, setSuggestions] = useState<{
    for: string;
    items: ExerciseListItem[];
  } | null>(null);
  const replacingId = single && open ? (replacing?.id ?? null) : null;
  useEffect(() => {
    if (!replacingId) return;
    let live = true;
    getReplacementSuggestionsAction(replacingId)
      .then((items) => {
        if (live) setSuggestions({ for: replacingId, items });
      })
      .catch(() => {
        if (live) setSuggestions({ for: replacingId, items: similarOffline(replacingId) });
      });
    return () => {
      live = false;
    };
  }, [replacingId]);

  // A tick belongs to the exercise it was made for, so it carries that id and
  // is disregarded under any other — the same shape as `suggestions` above,
  // for the same reason. `reset` on both exits is what keeps this from
  // mattering in practice, but this component outlives every sheet it draws
  // (the call sites mount it once and toggle `open`), and of all the state
  // here this is the piece that can act on the user's behalf: a tick left over
  // from the last exercise makes the footer live, and one tap swaps in a
  // movement they never chose for the exercise in front of them.
  const selected = selectedFor.for === replacingId ? selectedFor.ids : [];

  // Re-tags on every write, so the rest of the component goes on treating the
  // selection as a plain string[].
  const setSelected = useCallback(
    (next: string[] | ((prev: string[]) => string[])) =>
      setSelectedFor((s) => ({
        for: replacingId,
        ids: typeof next === "function" ? next(s.for === replacingId ? s.ids : []) : next,
      })),
    [replacingId],
  );

  // The rows behind the ticks. Kept as they are ticked, because the search that
  // found one is usually gone by the time the next is found.
  const pickedRows = useRef(new Map<string, ExerciseListItem>());

  // Held as the item rather than the id: the About sheet below is titled with
  // the name, and the row that was held is the only place this component has
  // it.
  const [infoItem, setInfoFor] = useState<ExerciseListItem | null>(null);

  // Reset on the way out rather than in an effect keyed on `open`: the Sheet
  // keeps its children mounted through the exit animation, so clearing on
  // `!open` would visibly wipe the ticks and the search box as the panel slides
  // away. "The way out" means *both* exits — dismissing and confirming. It only
  // covered dismissal before, and because every call site mounts this component
  // permanently and merely toggles `open`, confirming a replacement left the
  // chosen row ticked for the next exercise you opened the sheet on. That was
  // not just a stale tick: the footer read "Replace exercise" and was live, so
  // one tap swapped in whatever was picked last time.
  const reset = useCallback(() => {
    pickedRows.current.clear();
    setSelected([]);
    setInfoFor(null);
    setQuery("");
    setCreating(startCreating);
    // Revealing imported exercises is intent for this search, not a setting.
    // It survives keystrokes within one open sheet and nothing beyond that —
    // the Imported scope in the library and "Add to my library" are where a
    // lasting preference belongs, and a hidden per-device copy of it would
    // eventually disagree with them for no visible reason.
    setShowImported(false);
  }, [setSelected, startCreating]);

  // Memoised so the sheet below gets a stable prop across the re-render per
  // keystroke.
  const close = useCallback(() => {
    reset();
    onClose();
  }, [reset, onClose]);

  const confirm = useCallback(
    (ids: string[]) => {
      // Resolved before `reset()` clears them. The lists on screen come second:
      // they are what knows about an exercise created inline a moment ago.
      const byId = new Map(pickedRows.current);
      for (const e of [
        ...(suggestions?.items ?? []),
        ...recent,
        ...rest,
        ...imported,
      ]) {
        byId.set(e.id, e);
      }
      const items = ids
        .map((id) => byId.get(id))
        .filter((e): e is ExerciseListItem => e != null);
      reset();
      onConfirm(ids, items);
    },
    [reset, onConfirm, suggestions, recent, rest, imported],
  );

  // Asked before the form, not after filling it in: a new exercise is a row on
  // the server, and the sets logged against it need that row to exist.
  const create = () => {
    if (isOffline()) {
      showToast("Creating an exercise needs a connection. You can pick one from the list.", "info");
      return;
    }
    setCreating(true);
  };

  // The exercise being replaced is never a candidate to replace itself.
  const excludeId = single ? (replacing?.id ?? null) : null;

  // Suggestions lead the sheet, so they're subject to the same de-duplication
  // as "Recent" — and they only make sense while the list is unfiltered; once
  // the user searches, what they typed is the intent.
  const filtering =
    query.trim() !== "" || muscle !== "all" || equipment !== "all";
  const suggested = useMemo(
    () =>
      filtering || !replacingId || suggestions?.for !== replacingId
        ? []
        : suggestions.items,
    [filtering, replacingId, suggestions],
  );

  const shownRecent = useMemo(() => {
    const above = new Set(suggested.map((e) => e.id));
    return recent.filter((e) => e.id !== excludeId && !above.has(e.id));
  }, [recent, suggested, excludeId]);

  // The alphabetical batches cover the whole library, recent entries included,
  // so drop the duplicates rather than show a row twice.
  const others = useMemo(() => {
    const shown = new Set([
      ...suggested.map((e) => e.id),
      ...shownRecent.map((e) => e.id),
    ]);
    return rest.filter((e) => e.id !== excludeId && !shown.has(e.id));
  }, [rest, suggested, shownRecent, excludeId]);

  const empty = recent.length === 0 && rest.length === 0;

  // The hint is gated on the same `filtering` predicate as the suggestions
  // group: unfiltered browsing shows the library as it is. The server only
  // probes for these under the same condition, so an unfiltered sheet doesn't
  // pay for a list it would refuse to render.
  const reveal = importedRevealState(
    filtering ? imported.filter((e) => e.id !== excludeId) : [],
  );

  const revealBlock = reveal.show ? (
    <>
      <ImportedReveal
        count={reveal.count}
        capped={reveal.capped}
        open={showImported}
        onToggle={() => setShowImported((v) => !v)}
      />
      {showImported && (
        <Group title="From imported routines">
          {reveal.rows.map((e) => (
            <Row
              key={e.id}
              item={e}
              selected={selected.includes(e.id)}
              addedCount={alreadyIn?.[e.id] ?? 0}
              radio={single}
              onToggle={() => toggle(e)}
              onLongPress={() => setInfoFor(e)}
            />
          ))}
        </Group>
      )}
    </>
  ) : null;

  function toggle({ id, ...row }: ExerciseListItem) {
    haptic.light();
    pickedRows.current.set(id, { id, ...row });
    // In replace mode the choice is exclusive — tapping another row moves the
    // selection rather than adding to it.
    if (single) return setSelected((s) => (s[0] === id ? [] : [id]));
    setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  }

  return (
    <>
      <Sheet
        open={open}
        onClose={close}
        title={
          creating
            ? "New exercise"
            : single
              ? "Replace exercise"
              : "Add exercises"
        }
        maxHeight="92dvh"
        // The title row sits outside the scroller. At the foot of the list this
        // button was below the auto-load sentinel, so every fling towards it
        // fetched another batch and pushed it further away. Up here it is on
        // screen at any depth.
        titleAction={
          creating ? undefined : (
            <Button
              size="sm"
              variant="solid"
              aria-label="Create custom exercise"
              onClick={create}
            >
              <Plus className="size-4" />
              New
            </Button>
          )
        }
        footer={
          creating ? undefined : (
            <Button
              block
              variant="volt"
              disabled={selected.length === 0}
              onClick={() => confirm(selected)}
            >
              {single
                ? selected.length === 0
                  ? "Select a replacement"
                  : "Replace exercise"
                : selected.length === 0
                  ? "Select exercises"
                  : `Add ${selected.length} exercise${selected.length === 1 ? "" : "s"}`}
            </Button>
          )
        }
      >
        {creating ? (
          <ExerciseForm
            // With no list behind it, "Cancel" has to mean "close" — going back
            // to a search the user never opened would be a dead end.
            onCancel={() => (startCreating ? close() : setCreating(false))}
            onSaved={(id) => {
              if (startCreating) return confirm([id]);
              setCreating(false);
              setQuery("");
              setSelected((s) => (single ? [id] : [...s, id]));
              // Clearing an already-empty search box is a same-value no-op, so
              // ask for the opening batch again explicitly — otherwise the
              // exercise the user just created isn't in the list behind them.
              refresh();
            }}
          />
        ) : (
          <div>
            {single && replacing && (
              <p className="text-text-3 px-4 pb-2 text-[13px] leading-snug">
                Swapping out{" "}
                <span className="text-text-2 font-medium">
                  {replacing.name}
                </span>
                . The sets stay. If anything is logged against them, you&apos;ll
                be asked whether it carries across.
              </p>
            )}
            <div className="bg-surface-1 sticky top-0 z-10 px-4 pb-2">
              <div className="relative">
                <Search className="text-text-3 pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search exercises"
                  className="pl-9"
                  autoCapitalize="none"
                  autoCorrect="off"
                />
                {query && (
                  <button
                    onClick={() => setQuery("")}
                    aria-label="Clear search"
                    className="text-text-3 absolute top-1/2 right-2 -translate-y-1/2 p-2"
                  >
                    <X className="size-4" />
                  </button>
                )}
              </div>

              <div className="mt-2 flex gap-1.5 overflow-x-auto pb-1 scrollbar-none">
                {MUSCLE_FILTERS.map((m) => (
                  <Chip
                    key={m}
                    active={muscle === m}
                    onClick={() => setMuscle(m)}
                    label={m === "all" ? "All muscles" : labelize(m)}
                  />
                ))}
              </div>
              <div className="mt-1.5 flex gap-1.5 overflow-x-auto pb-1 scrollbar-none">
                {EQUIPMENT_FILTERS.map((eq) => (
                  <Chip
                    key={eq}
                    active={equipment === eq}
                    onClick={() => setEquipment(eq)}
                    label={eq === "all" ? "All equipment" : labelize(eq)}
                  />
                ))}
              </div>
              {/* A hold is advertised by nothing, and a tap here is already
                  spent on selection. One caption rather than a glyph on every
                  row: the list runs to hundreds of rows that already carry
                  badges, and the gesture is the same on all of them. */}
              <p className="text-text-3 pt-0.5 text-[12px]">
                Hold an exercise to read about it.
              </p>
            </div>

            {failed && empty ? (
              <p className="text-text-3 px-4 py-10 text-center text-[14px]">
                Couldn&apos;t load the exercises. Check your connection.
              </p>
            ) : loading && empty ? (
              <p className="text-text-3 py-10 text-center text-[14px]">
                Loading…
              </p>
            ) : empty ? (
              <div>
                {/* Same rule as below — the reveal goes last. With nothing in
                  scope, last is also the top, so a search that only matches
                  an imported exercise isn't a dead end. */}
                {revealBlock}
                <div className="px-4 py-10 text-center">
                  <p className="text-text-2 text-[15px]">No exercises match.</p>
                  <Button
                    variant="outline"
                    className="mt-4"
                    onClick={create}
                  >
                    <Plus className="size-4" />
                    Create &ldquo;{query || "custom exercise"}&rdquo;
                  </Button>
                </div>
              </div>
            ) : (
              <>
                {suggested.length > 0 && (
                  <Group title="Similar exercises">
                    {suggested.map((e) => (
                      <Row
                        key={e.id}
                        item={e}
                        selected={selected.includes(e.id)}
                        addedCount={alreadyIn?.[e.id] ?? 0}
                        radio={single}
                        onToggle={() => toggle(e)}
                        onLongPress={() => setInfoFor(e)}
                      />
                    ))}
                  </Group>
                )}
                {shownRecent.length > 0 && (
                  <Group title="Recent">
                    {shownRecent.map((e) => (
                      <Row
                        key={e.id}
                        item={e}
                        selected={selected.includes(e.id)}
                        addedCount={alreadyIn?.[e.id] ?? 0}
                        radio={single}
                        onToggle={() => toggle(e)}
                        onLongPress={() => setInfoFor(e)}
                      />
                    ))}
                  </Group>
                )}
                <Group
                  title={
                    suggested.length || shownRecent.length
                      ? "All exercises"
                      : undefined
                  }
                >
                  {others.map((e) => (
                    <Row
                      key={e.id}
                      item={e}
                      selected={selected.includes(e.id)}
                      addedCount={alreadyIn?.[e.id] ?? 0}
                      radio={single}
                      onToggle={() => toggle(e)}
                      onLongPress={() => setInfoFor(e)}
                    />
                  ))}
                </Group>

                {/* Out-of-scope material never pushes in-scope material down the
                  screen, so the reveal comes after every group. */}
                {revealBlock}

                {/* Below the last row so the next batch is already in flight
                  before the list runs out under a thumb. */}
                {!exhausted && (
                  <div ref={sentinelRef} className="flex justify-center py-4">
                    {loadingMore && (
                      <Loader2 className="text-text-3 size-4 animate-spin" />
                    )}
                  </div>
                )}

              </>
            )}
          </div>
        )}
      </Sheet>

      {/* A sibling, not a child: every Sheet portals to the body, so the one
          mounted second paints over the picker, which keeps its scroll
          position and its ticks underneath. `sheet.tsx` tracks which of the
          two is on top, so Escape closes this one and leaves the list open. */}
      <Sheet
        open={infoItem != null}
        onClose={() => setInfoFor(null)}
        title={infoItem?.name}
        maxHeight="88dvh"
        dismissLabel="Done"
      >
        {infoItem && <ExerciseAboutSheetBody exerciseId={infoItem.id} />}
      </Sheet>
    </>
  );
}

function Group({
  title,
  children,
}: {
  title?: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      {title && (
        <h4 className="text-text-3 bg-surface-1 px-4 pt-3 pb-1 text-[11px] font-semibold tracking-[0.08em] uppercase">
          {title}
        </h4>
      )}
      <div className="divide-hairline divide-y">{children}</div>
    </div>
  );
}

function Row({
  item,
  selected,
  onToggle,
  onLongPress,
  addedCount = 0,
  // A replace picker takes exactly one row, and a checkbox that silently
  // unticks the last one you tapped reads as a bug.
  radio = false,
}: {
  item: ExerciseListItem;
  selected: boolean;
  onToggle: () => void;
  /** Hold to read what the exercise is, without spending the tap. */
  onLongPress: () => void;
  addedCount?: number;
  radio?: boolean;
}) {
  // Everything the hook returns lands on the one button below: its
  // `onClickCapture` is what stops the hold from also ticking the row, and its
  // `style` is what stops the browser raising its own selection over ours —
  // which is why no `select-none` or second inline style goes on this node.
  const hold = useLongPress(onLongPress);

  return (
    <button
      {...hold}
      onClick={onToggle}
      // Volt and pr-gold are indistinguishable to a colourblind reader, so the
      // badge below can't be the only carrier — the count goes in the row's
      // accessible name too. "Added" rather than "in this workout": the routine
      // builder uses this same picker, where there is no workout yet.
      aria-label={
        addedCount > 0
          ? `${item.name}, already added${addedCount > 1 ? ` ${addedCount} times` : ""}`
          : undefined
      }
      className={cn(
        "press flex w-full items-center gap-3 px-4 py-3 text-left transition-colors",
        // A hold being recognised tints the row so the gesture answers before
        // the sheet does; a selected row keeps its volt, since the attribute
        // selector would otherwise outrank it.
        selected ? "bg-volt-fade" : "data-[holding]:bg-surface-2",
      )}
    >
      <span
        className={cn(
          "grid size-6 shrink-0 place-items-center border transition-colors",
          radio ? "rounded-full" : "rounded-md",
          selected
            ? "border-volt bg-volt text-black"
            : "border-hairline-strong",
        )}
      >
        {selected && <Check className="size-4" strokeWidth={3} />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[15px] font-medium">
          <HighlightedText text={item.name} ranges={item.matchRanges} />
        </span>
        <span className="text-text-3 block text-[12px]">
          {labelize(item.primaryMuscle)} · {labelize(item.equipment)}
        </span>
      </span>
      {/* Every imported exercise is custom too, so the more specific label
          wins rather than stacking two badges that say one thing twice. */}
      {item.isImported ? (
        <Badge className="shrink-0">Imported</Badge>
      ) : (
        item.isCustom && <Badge className="shrink-0">Custom</Badge>
      )}
      {addedCount > 0 && (
        // Neutral once the row is selected: a selected row is already volt-tinted
        // with a volt checkbox, and a second volt element on the same row spends
        // the accent on decoration. The marker only needs to shout before you
        // have touched it.
        <Badge
          tone={selected ? "neutral" : "volt"}
          className="shrink-0 whitespace-nowrap"
        >
          Added{addedCount > 1 && <span className="num">×{addedCount}</span>}
        </Badge>
      )}
    </button>
  );
}
