import { Skeleton, SkeletonCard, SkeletonHeader } from "@/components/ui/skeleton";

export default function FeedLoading() {
  return (
    <div className="pb-6">
      <SkeletonHeader width="30%" />
      <div className="mt-4 space-y-3 px-4">
        {/* The gym presence bar: one short row, not a card. */}
        <Skeleton className="rounded-card h-[42px]" />
        <SkeletonCard />
        <SkeletonCard />
      </div>
    </div>
  );
}
