import { Skeleton } from '@/components/ui/skeleton'

/** Placeholder rows shaped like SessionRow, for the first load with no snapshot. */
export function SessionListSkeleton({ rows = 8 }: { rows?: number }) {
  return (
    <div className="flex flex-col gap-2" aria-busy="true" aria-label="Loading sessions">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="rounded-lg px-2.5 py-2">
          <div className="flex items-center gap-2">
            <Skeleton className="h-4 w-2/5" />
            <Skeleton className="ml-auto h-3 w-6" />
          </div>
        </div>
      ))}
    </div>
  )
}
