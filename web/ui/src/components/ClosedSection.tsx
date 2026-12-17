import { useState } from 'react'
import { ChevronRightIcon, EyeIcon, HistoryIcon, Loader2Icon, PlayIcon } from 'lucide-react'

import type { ClosedView } from '@/api/types'
import { ArmButton } from '@/components/DormantSection'
import { HostBadge } from '@/components/HostBadge'
import { PeekDialog, type PeekTarget } from '@/components/PeekDialog'
import { Button } from '@/components/ui/button'
import { useDormant } from '@/hooks/useDormant'
import { closedMeta, dormantTitles, searchDormant } from '@/lib/dormant'
import { cn } from '@/lib/utils'

/**
 * Sessions closed recently within a boot (Close, kill, /exit), per host — collapsed by default.
 * Resume (one at a time: a whole tmux session with its layout, or a Claude session in a new
 * window of its tmux session when that lives on) and Forget. Unlike Dormant: no Resume all, and
 * never on the Board. Nothing when no host has any. `host`: only that host. `query`: the session
 * search — only matching entries, expanded. `belongs`: only the entries of this list (Sessions, Bots, a space).
 */
export function ClosedSection({
  now,
  host = null,
  query = '',
  belongs,
  desktop = false,
  className,
}: {
  now: number
  host?: string | null
  query?: string
  belongs?: (host: string, v: ClosedView) => boolean
  desktop?: boolean
  className?: string
}) {
  const { hosts, busy, resumeClosed, forgetClosed } = useDormant()
  const [open, setOpen] = useState(false)
  const [peek, setPeek] = useState<PeekTarget | null>(null)
  const shown = (host ? hosts.filter((h) => h.host === host) : hosts)
    .map((h) => searchDormant(h, query))
    .map((h) => (belongs ? { ...h, closed: h.closed.filter((v) => belongs(h.host, v)) } : h))
    .filter((h) => h.closed.length > 0)
  if (!shown.length) return null
  const total = shown.reduce((n, h) => n + h.closed.length, 0)
  const size = desktop ? 'sm' : 'lg'
  // A search shows its matches without having to expand the section.
  const expanded = open || !!query.trim()
  return (
    <section aria-label="Recently closed sessions" className={cn('flex flex-col gap-2', className)}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-8 items-center gap-1.5 rounded-md px-2 text-left text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <ChevronRightIcon className={cn('size-3.5 transition-transform', expanded && 'rotate-90')} />
        <HistoryIcon className="size-3.5" />
        Recently closed
        <span className="font-normal text-dimmer tabular-nums">· {total}</span>
      </button>
      {expanded
        ? shown.map((h) => (
            <div key={h.host} className="flex flex-col gap-1.5">
              <div className="flex items-center gap-2 px-1">
                <HostBadge host={h.host} />
                <span className="text-xs text-dimmer tabular-nums">{h.closed.length}</span>
              </div>
              {h.closed.map((v) => (
                <ClosedRow
                  key={`${v.kind}/${v.target}`}
                  view={v}
                  now={now}
                  size={size}
                  busy={busy.has(`${h.host}/closed/${v.target}`)}
                  onResume={() => void resumeClosed(h.host, v.target)}
                  onForget={() => void forgetClosed(h.host, v.target)}
                  onPeek={() => setPeek({ host: h.host, view: v, closed: true })}
                />
              ))}
            </div>
          ))
        : null}
      <PeekDialog
        target={peek}
        desktop={desktop}
        onClose={() => setPeek(null)}
        onResume={(t) => {
          setPeek(null)
          void resumeClosed(t.host, t.view.target)
        }}
      />
    </section>
  )
}

function ClosedRow({
  view: v,
  now,
  size,
  busy,
  onResume,
  onForget,
  onPeek,
}: {
  view: ClosedView
  now: number
  size: 'sm' | 'lg'
  busy: boolean
  onResume: () => void
  onForget: () => void
  onPeek: () => void
}) {
  const titles = dormantTitles(v)
  const how = v.kind === 'tmux' ? 'Recreate the tmux session and resume its Claude sessions' : v.tmuxSession ? `Resume it in a new window of ${v.tmuxSession}` : 'Resume it in a new tmux session'
  return (
    <div className="rounded-lg border border-dashed border-border/50 bg-card/30 px-3 py-2">
      <div className="min-w-0 opacity-70">
        <p className="truncate text-sm font-semibold" title={v.name}>
          {v.name}
        </p>
        {titles && titles !== v.name ? <p className="line-clamp-2 text-xs break-words text-muted-foreground">{titles}</p> : null}
        <p className="mt-0.5 truncate text-[0.6875rem] text-dimmer tabular-nums">{closedMeta(v, now)}</p>
      </div>
      <div className="mt-1.5 flex items-center justify-end gap-1">
        <Button type="button" variant="ghost" size={size} onClick={onPeek} className="mr-auto text-muted-foreground" title="Read its conversation without resuming it">
          <EyeIcon />
          Peek
        </Button>
        <ArmButton confirm="Forget?" onConfirm={onForget} size={size} className="text-dimmer" title="Drop it from the list">
          Forget
        </ArmButton>
        <Button type="button" variant="outline" size={size} disabled={busy} onClick={onResume} title={how}>
          {busy ? <Loader2Icon className="animate-spin" /> : <PlayIcon />}
          Resume
        </Button>
      </div>
    </div>
  )
}
