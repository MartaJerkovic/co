import { useCallback, useEffect, useState } from 'react'

import { api, isAbortError } from '@/api/client'
import type { Preview } from '@/api/types'
import { useFleet } from '@/hooks/useFleet'
import { usePersistentState } from '@/hooks/usePersistentState'
import { usePoller } from '@/hooks/usePoller'
import { useSettings } from '@/hooks/useSettings'
import { spaceDir, spaceOf } from '@/lib/spaces'

const POLL_MS = 5000

/**
 * The servers a session started (`…/previews`), looked up every few seconds, in a space that offers
 * them (`previews: true`); [] for any other session, and for one on another host (its localhost is not this machine's).
 * `dismiss(port)` hides a port for this session until nothing listens on it, so a new server there shows again.
 */
export function usePreviews(host: string, id: string, cwd: string | null | undefined): { previews: Preview[]; dismiss: (port: number) => void } {
  const { fleet } = useFleet()
  const space = spaceOf(useSettings().spaces, fleet, host, cwd)
  const enabled = host === fleet?.self && !!space?.previews
  // A session at the space's root shares that directory with the others: only its own processes count.
  const treeOnly = !!cwd && cwd.replace(/\/+$/, '') === spaceDir(fleet, host, space ?? undefined)?.replace(/\/+$/, '')
  const [previews, setPreviews] = useState<Preview[]>([])
  const [polled, setPolled] = useState(false)
  usePoller(
    async (signal) => {
      try {
        const data = await api.previews(host, id, treeOnly, { signal })
        const next = Array.isArray(data.previews) ? data.previews : []
        setPreviews((prev) => (prev.map((p) => p.port).join() === next.map((p) => p.port).join() ? prev : next))
        setPolled(true)
      } catch (err) {
        if (isAbortError(err)) throw err
        setPreviews([])
      }
    },
    POLL_MS,
    { enabled },
  )
  const [dismissedRaw, setDismissedRaw] = usePersistentState<string>(`previews.dismissed.${host}/${id}`, '')
  const dismissed = dismissedRaw.split(',').filter(Boolean).map(Number)
  const listening = previews.map((p) => p.port)
  const kept = dismissed.filter((port) => listening.includes(port))
  const stale = enabled && polled && kept.length !== dismissed.length
  useEffect(() => {
    if (stale) setDismissedRaw(kept.join(','))
  }, [stale, kept, setDismissedRaw])
  const dismiss = useCallback((port: number) => setDismissedRaw([...new Set([...dismissed, port])].join(',')), [dismissed, setDismissedRaw])
  return { previews: enabled ? previews.filter((p) => !dismissed.includes(p.port)) : [], dismiss }
}
