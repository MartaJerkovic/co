import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ChevronLeftIcon,
  CircleAlertIcon,
  EllipsisIcon,
  FileDiffIcon,
  GlobeIcon,
  MessageSquareTextIcon,
  PanelRightIcon,
  SquareTerminalIcon,
  WifiOffIcon,
  XIcon,
} from 'lucide-react'
import { useLocation } from 'wouter'
import { toast } from 'sonner'
import { copyText } from '@/lib/clipboard'

import { ApiError, api, isAbortError, isSessionGone, sendErrorMessage, sessionErrorMessage } from '@/api/client'
import type { FileStat, Message, SessionKey, TermCursor } from '@/api/types'
import { ContextMeter } from '@/components/ContextMeter'
import { ModelMenu } from '@/components/session/ModelMenu'
import { DropOverlay } from '@/components/DropOverlay'
import { EditableTitle } from '@/components/EditableTitle'
import { HostBadge } from '@/components/HostBadge'
import { PrChip } from '@/components/PrChip'
import { TaskChip } from '@/components/TaskChip'
import { NewSessionDialog, NewSessionDrawer, type SpawnPrefill } from '@/components/NewSessionDrawer'
import { StatusDot } from '@/components/StatusDot'
import { StackBar } from '@/components/stack/StackBar'
import { ChatView } from '@/components/session/ChatView'
import { CompactHint } from '@/components/session/CompactHint'
import { CopyIdChip } from '@/components/session/CopyIdChip'
import { Composer, type ComposerApi } from '@/components/session/Composer'
import { BackgroundPanel } from '@/components/BackgroundWork'
import { FilePreview } from '@/components/session/FilePreview'
import { OutboxBubbles } from '@/components/session/OutboxBubbles'
import type { QuestionActions } from '@/components/session/QuestionCard'
import { DetailsDrawer, DetailsPanel, type DetailsPanelProps } from '@/components/session/DetailsPanel'
import { TermView } from '@/components/session/TermView'
import { ScratchpadButton } from '@/components/Scratchpad'
import { Button } from '@/components/ui/button'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { useFileDrop } from '@/hooks/useAttach'
import { useBrief } from '@/hooks/useBrief'
import { useFileStats } from '@/hooks/useFileLinks'
import { useFleet } from '@/hooks/useFleet'
import { usePreviews } from '@/hooks/usePreviews'
import { useNow } from '@/hooks/useNow'
import { useOutbox } from '@/hooks/useOutbox'
import { usePersistentState } from '@/hooks/usePersistentState'
import { usePoller } from '@/hooks/usePoller'
import { usePrefs } from '@/hooks/usePrefs'
import { useSettings } from '@/hooks/useSettings'
import { openStackLink, openStackSheet, type SiblingTarget } from '@/hooks/useStackUi'
import { useSwipeBack } from '@/hooks/useSwipeBack'
import { useSessionTitle } from '@/hooks/useTitles'
import { CHAT_LIMITS, CHAT_POLL_MS, PEEK_POLL_MS, TERM_LINES, nextChatLimit, parseMode, parseSize, type DetailMode } from '@/lib/chat'
import { continueDraft } from '@/lib/brief'
import { modelLabel, relTime, shortCwd } from '@/lib/format'
import { harnessLabel } from '@/lib/harness'
import { tailAnchor } from '@/lib/outbox'
import { stripAnsi } from '@/lib/ansi'
import { findSession, promptSuggestion, screenTail, statusMeta, workingInfo, type WorkingInfo } from '@/lib/sessions'
import { reviewHref } from '@/lib/review'
import { sessionSpace } from '@/lib/spaces'
import { stacksKnown } from '@/lib/stacks'
import { isUndoBackspace, withHint } from '@/lib/shortcuts'
import { STATUS_TEXT } from '@/lib/styles'
import type { TermInput } from '@/lib/termKeys'
import { cn } from '@/lib/utils'

interface ChatState {
  messages: Message[]
  truncated: boolean
  status: string
  name: string | null
  at: number
  /** JSON of the payload, to skip re-renders when a poll brings nothing new. */
  key: string
}
interface PeekState {
  text: string
  cursor: TermCursor | null
  at: number
}

/** What the desktop shell's shortcuts can ask of the open pane. */
export interface PaneApi {
  setMode: (m: DetailMode) => void
  /** Chat ⇄ Terminal (⌘J). */
  toggleMode: () => void
  focusComposer: () => void
}

export interface SessionScreenProps {
  host: string
  id: string
  /** `screen` (mobile, default): fixed full-screen page. `pane`: the desktop detail pane. */
  layout?: 'screen' | 'pane'
  /** Pane only: show the details column (brief + session details; the header button toggles it). */
  inspector?: boolean
  onToggleInspector?: () => void
  /** Pane only: filled with the pane's API while mounted. */
  paneRef?: React.RefObject<PaneApi | null>
  /** Pane only: focus the composer on mount (opened with Enter). */
  autoFocusComposer?: boolean
  /**
   * Shown beside the diff reviewer (pane) or inside another app (the embed view, screen): no
   * Review / Details / Scratchpad buttons, no stack bar.
   */
  embedded?: boolean
  /** Screen only: Back (and after closing the session) goes here instead of the history / the list. */
  onBack?: () => void
  /** Pane only: a close button in the header (the Board view's flyout). */
  onClose?: () => void
  /** Pane only: the pane is too narrow for a details column — lay it over the chat instead. */
  detailsOverlay?: boolean
}

/**
 * Session detail — `#/s/:host/:id`: Chat (transcript, polls `messages` every 3s) or Term
 * (pane capture, polls `peek` every 2s) — exactly one loop runs, the other is disabled.
 * Shared composer with quick replies + key chips; ⋯ opens the session menu (drawer).
 */
export function SessionScreen({
  host,
  id,
  layout = 'screen',
  inspector = false,
  onToggleInspector,
  paneRef,
  autoFocusComposer = false,
  onClose,
  detailsOverlay = false,
  embedded = false,
  onBack,
}: SessionScreenProps) {
  const pane = layout === 'pane'
  const { fleet, refresh: refreshFleet, dropSession } = useFleet()
  const settings = useSettings()
  const [, navigate] = useLocation()
  const now = useNow(1000)
  const session = findSession(fleet, host, id)
  const hostEntry = fleet?.hosts.find((h) => h.name === host) ?? null

  // View prefs (localStorage). Text size, terminal text and
  // progress notes are global (the Settings screen).
  const [mode, setMode] = usePersistentState<DetailMode>('fleet.detailMode', 'chat', parseMode)
  const [termLines] = usePersistentState<number>('fleet.termLines', 2000, parseSize(TERM_LINES))
  const { termFont, hideNotes, sendDelay } = usePrefs()

  const [menuOpen, setMenuOpen] = useState(false)
  const [jumpSignal, setJumpSignal] = useState(0)
  // Paths in Claude's messages that exist on the host → links → this preview.
  const sessionKey = `${host}/${id}`
  const [previewOf, setPreviewOf] = useState<{ key: string; file: FileStat } | null>(null)
  const preview = previewOf?.key === sessionKey ? previewOf.file : null
  const openPreview = useCallback((file: FileStat) => setPreviewOf({ key: sessionKey, file }), [sessionKey])
  const fileLinks = useFileStats(host, id, openPreview)

  // Brief: the top of the Details panel — the desktop column (open state owned by the shell)
  // or the mobile drawer (⋯). Polled only while it shows.
  const brief = useBrief(host, id, pane ? inspector : menuOpen)
  // "Continue in new session" → the New session form, prefilled (host, this cwd, the brief's prompt).
  const [continueWith, setContinueWith] = useState<SpawnPrefill | null>(null)

  const composerRef = useRef<HTMLTextAreaElement>(null)
  const modeRef = useRef(mode)
  useEffect(() => {
    modeRef.current = mode
  }, [mode])
  useEffect(() => {
    if (!paneRef) return
    paneRef.current = {
      setMode,
      toggleMode: () => setMode(modeRef.current === 'chat' ? 'term' : 'chat'),
      focusComposer: () => composerRef.current?.focus(),
    }
    return () => {
      paneRef.current = null
    }
  }, [paneRef, setMode])
  useEffect(() => {
    if (autoFocusComposer) composerRef.current?.focus()
  }, [autoFocusComposer])

  // --- chat loop -----------------------------------------------------------
  const [chat, setChat] = useState<ChatState | null>(null)
  const [chatErr, setChatErr] = useState<ApiError | Error | null>(null)
  const [chatLimit, setChatLimit] = useState<number>(CHAT_LIMITS[0])
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [msgBackend, setMsgBackend] = useState<string | null>(null)

  // --- term loop -----------------------------------------------------------
  const [peek, setPeek] = useState<PeekState | null>(null)
  const [peekErr, setPeekErr] = useState<ApiError | Error | null>(null)
  const [peekBackend, setPeekBackend] = useState<string | null>(null)

  const [gone, setGone] = useState(false)

  const pollChat = useCallback(
    async (signal: AbortSignal) => {
      try {
        const data = await api.messages(host, id, chatLimit, { signal })
        const messages = Array.isArray(data.messages) ? data.messages : []
        const truncated = data.truncated === true
        const status = String(data.status || 'unknown')
        const name = typeof data.name === 'string' && data.name ? data.name : null
        const key = JSON.stringify([messages, truncated, status, name])
        const at = data.capturedAt || Date.now()
        setChat((prev) => (prev?.key === key ? { ...prev, at } : { messages, truncated, status, name, at, key }))
        if (data.backend) setMsgBackend(String(data.backend))
        setChatErr(null)
        setGone(false)
      } catch (err) {
        if (isAbortError(err)) throw err
        // 404 is usually "no transcript on disk yet"; "unknown session" means it is gone.
        setChatErr(err as Error)
        if (isSessionGone(err)) setGone(true)
      } finally {
        if (!signal.aborted) setLoadingOlder(false)
      }
    },
    [host, id, chatLimit],
  )

  const pollPeek = useCallback(
    async (signal: AbortSignal) => {
      try {
        const data = await api.peek(host, id, termLines, { signal }, true)
        const text = typeof data.text === 'string' ? data.text : ''
        const at = data.capturedAt || Date.now()
        const cursor = data.cursor ?? null
        setPeek((prev) => (prev && prev.text === text && prev.cursor?.x === cursor?.x && prev.cursor?.below === cursor?.below && prev.cursor?.alternate === cursor?.alternate ? { ...prev, at } : { text, cursor, at }))
        setPeekBackend(String(data.backend || 'unknown'))
        setPeekErr(null)
        setGone(false)
      } catch (err) {
        if (isAbortError(err)) throw err
        setPeekErr(err as Error)
        if (err instanceof ApiError && err.status === 404) setGone(true)
        if (err instanceof ApiError && err.status === 409) setPeekBackend('unknown')
      }
    },
    [host, id, termLines],
  )

  // Read from the terminal while the chat view is open: Claude Code's pre-filled prompt when idle
  // (accept with Tab), and what it is doing when busy (spinner, current step, to-dos).
  const [suggestion, setSuggestion] = useState<string | null>(null)
  const [working, setWorking] = useState<WorkingInfo | null>(null)
  // The bottom of the terminal, shown in the chat when Claude waits on something only the terminal shows.
  const [tail, setTail] = useState<string | null>(null)
  const pollScreen = useCallback(
    async (signal: AbortSignal) => {
      try {
        const data = await api.peek(host, id, SCREEN_LINES, { signal }, true)
        const screen = typeof data.text === 'string' ? data.text : ''
        const text = stripAnsi(screen)
        setSuggestion(promptSuggestion(text))
        setWorking(workingInfo(text))
        setTail(screenTail(screen))
      } catch (err) {
        if (isAbortError(err)) throw err
        setSuggestion(null)
        setWorking(null)
        setTail(null)
      }
    },
    [host, id],
  )
  // Before the first prompt there is no transcript to load: the fleet row says how the session is.
  const chatStatus = mode === 'chat' ? (chat?.status ?? session?.status) : null
  const chatIdle = !!chat && chatStatus === 'idle'
  const chatBusy = !!chat && chatStatus === 'busy'
  const chatWaiting = chatStatus === 'waiting'
  // The servers a session in a previews space started, offered as Preview links in the header.
  const { previews, dismiss: dismissPreview } = usePreviews(host, id, session?.cwd)
  const refreshScreen = usePoller(pollScreen, chatBusy || chatWaiting ? WORKING_POLL_MS : SUGGESTION_POLL_MS, { enabled: chatIdle || chatBusy || chatWaiting })

  useEffect(() => {
    if (chatWaiting) refreshScreen()
  }, [chatWaiting, refreshScreen])

  const refreshChat = usePoller(pollChat, chatBusy || chatWaiting ? WORKING_POLL_MS : CHAT_POLL_MS, { enabled: mode === 'chat' })

  const refreshPeek = usePoller(pollPeek, PEEK_POLL_MS, { enabled: mode === 'term' })
  const refreshActive = mode === 'chat' ? refreshChat : refreshPeek

  // Limit / lines changes re-poll now (the poller always calls the latest fn).
  const firstLimit = useRef(true)
  useEffect(() => {
    if (firstLimit.current) {
      firstLimit.current = false
      return
    }
    refreshChat()
  }, [chatLimit, refreshChat])
  const firstLines = useRef(true)
  useEffect(() => {
    if (firstLines.current) {
      firstLines.current = false
      return
    }
    setPeek(null)
    refreshPeek()
  }, [termLines, refreshPeek])

  // Follow-up polls after steering, so the answer shows up quickly.
  const followUps = useRef(new Set<ReturnType<typeof setTimeout>>())
  useEffect(() => {
    const timers = followUps.current
    return () => {
      for (const t of timers) clearTimeout(t)
      timers.clear()
    }
  }, [])
  const refreshActiveRef = useRef(refreshActive)
  useEffect(() => {
    refreshActiveRef.current = refreshActive
  }, [refreshActive])
  const scheduleFollowUps = () => {
    for (const delay of [800, 2000]) {
      const t = setTimeout(() => {
        followUps.current.delete(t)
        refreshActiveRef.current()
      }, delay)
      followUps.current.add(t)
    }
  }

  // --- derived -------------------------------------------------------------
  const backend = (() => {
    if (peekBackend === 'unknown' || (peekErr instanceof ApiError && peekErr.status === 409)) return 'unknown'
    return peekBackend || msgBackend || (session?.backend ? String(session.backend) : null)
  })()
  const status = gone ? 'unknown' : mode === 'chat' && chat ? chat.status : String(session?.status || 'unknown')
  const meta = statusMeta(status)
  const updatedAt = mode === 'chat' ? chat?.at : peek?.at
  const lockedReason = gone
    ? 'Session is gone — nothing to steer.'
    : backend === 'unknown'
      ? "Backend is unknown — this session can't be steered."
      : null

  // Files dropped anywhere on the session go through the composer (upload → path at the caret).
  const attachRef = useRef<(files: File[]) => void>(null)
  const drop = useFileDrop((files) => attachRef.current?.(files), lockedReason == null)

  const activeErr = mode === 'chat' ? chatErr : peekErr
  const noTranscript = mode === 'chat' && chatErr instanceof ApiError && chatErr.status === 404 && !isSessionGone(chatErr)
  const errText = !activeErr || gone ? null : noTranscript ? (chat ? 'No transcript for this session yet' : null) : sessionErrorMessage(activeErr)
  const hostDown = hostEntry?.ok === false
  const missing = !!fleet && !hostDown && !session

  // --- actions -------------------------------------------------------------
  const afterSteer = () => {
    setJumpSignal((n) => n + 1)
    scheduleFollowUps()
  }
  const steerError = (err: unknown) => {
    if (isAbortError(err)) return
    if (err instanceof ApiError && err.status === 404) setGone(true)
    toast.error(sessionErrorMessage(err))
  }

  // Messages go through the outbox (lib/outbox.ts): an undo window (Settings → Send delay), then
  // one POST at a time; the composer never waits. Keys stay immediate.
  const composerApi = useRef<ComposerApi>(null)
  const chatRef = useRef(chat)
  useEffect(() => {
    chatRef.current = chat
  }, [chat])
  const { box, items: outbox } = useOutbox({
    host,
    id,
    onSent: () => {
      // The terminal view has no bubble to turn into "Sent".
      if (modeRef.current !== 'chat') toast.success('Sent', { duration: 1500 })
      afterSteer()
    },
    onError: (err, _item, mounted) => {
      if (isAbortError(err)) return
      if (mounted && err instanceof ApiError && err.status === 404) setGone(true)
      // In the chat the bubble says it (Retry / Edit); elsewhere only a toast can.
      if (!mounted || modeRef.current !== 'chat') toast.error(`Not sent: ${sendErrorMessage(err)}`)
    },
  })
  // The real message arrived → drop its optimistic bubble.
  useEffect(() => {
    if (chat) box.reconcile(chat.messages)
  }, [chat, box])
  const hasPending = outbox.some((it) => it.state === 'pending')

  // A bare /model opens Claude Code's picker, which this view can't show or drive: the header's model menu instead.
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
  const send = (text: string): boolean => {
    if (lockedReason || !text.trim()) return false
    const cmd = text.trim()
    if (cmd === '/model' && (session?.harness || 'claude') === 'claude') {
      setModelMenuOpen(true)
      return true
    }
    // /usage is Fleet's own Usage screen (the same numbers); it opens there in any session.
    if (cmd === '/usage') {
      navigate('/usage')
      return true
    }
    box.add(text, sendDelay, tailAnchor(chatRef.current?.messages))
    setJumpSignal((n) => n + 1)
    return true
  }
  const undo = () => {
    const it = box.cancel()
    if (it) composerApi.current?.restore(it.text)
  }
  const editFailed = (itemId: number) => {
    const text = box.discard(itemId)
    if (text != null) composerApi.current?.restore(text)
  }
  const retryFailed = (itemId: number) => box.retry(itemId, tailAnchor(chatRef.current?.messages))

  // Backspace cancels the pending message (not while it edits text: in a non-empty field it
  // deletes as usual) — capture phase, only while one counts down, not over a dialog.
  const undoRef = useRef(undo)
  useEffect(() => {
    undoRef.current = undo
  })
  useEffect(() => {
    if (!hasPending) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isUndoBackspace(e, e.target) || e.defaultPrevented) return
      if (document.querySelector('[role="dialog"][data-state="open"], [data-vaul-drawer][data-state="open"]')) return
      e.preventDefault()
      e.stopPropagation()
      undoRef.current()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [hasPending])

  // Stop: Esc. A second Esc right after would open Claude Code's rewind, so Stop rests for a moment.
  const [stopping, setStopping] = useState(false)
  const stop = () => {
    if (stopping) return
    setStopping(true)
    setTimeout(() => setStopping(false), STOP_REST_MS)
    void sendKey('Escape')
  }

  const sendKey = async (key: SessionKey) => {
    if (lockedReason) return
    try {
      await api.keys(host, id, key)
      toast.success(key === 'Escape' ? 'Stopped' : `${key} sent`, { duration: 1200 })
      afterSteer()
    } catch (err) {
      steerError(err)
    }
  }

  // Keystrokes from the terminal view, sent one request at a time in order; letters typed while a
  // request is out go together as one piece of text.
  const termQueue = useRef<TermInput[]>([])
  const termSending = useRef(false)
  const typeInTerm = async (input: TermInput) => {
    const q = termQueue.current
    const last = q[q.length - 1]
    if ('text' in input && last && 'text' in last) q[q.length - 1] = { text: last.text + input.text }
    else q.push(input)
    if (termSending.current) return
    termSending.current = true
    try {
      for (let next = q.shift(); next; next = q.shift()) {
        if ('key' in next) await api.keys(host, id, next.key)
        else await api.type(host, id, next.text)
      }
      await new Promise((r) => setTimeout(r, KEY_ECHO_MS))
      refreshPeek()
      refreshScreen()
      refreshChat()
    } catch (err) {
      q.length = 0
      steerError(err)
    } finally {
      termSending.current = false
    }
  }

  const questionActions: QuestionActions | null = lockedReason
    ? null
    : {
        answer: async (toolUseId, answers) => {
          try {
            await api.answer(host, id, toolUseId, answers)
            afterSteer()
          } catch (err) {
            steerError(err)
            throw err
          }
        },
        dismiss: async () => {
          try {
            await api.keys(host, id, 'Escape')
            afterSteer()
            composerRef.current?.focus()
          } catch (err) {
            steerError(err)
            throw err
          }
        },
      }

  const outboxView = (variant: 'chat' | 'strip') => (
    <OutboxBubbles items={outbox} desktop={pane} onUndo={undo} onRetry={retryFailed} onEdit={editFailed} variant={variant} />
  )

  const back = () => {
    if (onBack) onBack()
    else if (window.history.length > 1) window.history.back()
    else navigate('/', { replace: true })
  }
  // Mobile: swipe right anywhere on the screen = Back (the installed PWA has no native back swipe).
  const screenRef = useRef<HTMLDivElement>(null)
  useSwipeBack(screenRef, back, !pane && !menuOpen && !continueWith)

  const loadOlder = () => {
    const next = nextChatLimit(chatLimit)
    if (!next) return
    setLoadingOlder(true)
    setChatLimit(next)
  }

  const titleKey = `${host}/${id}`
  const { title: shownTitle } = useSessionTitle(session, titleKey)
  const name = session ? shownTitle : chat?.name || id.slice(0, 8)

  // Mobile: one drawer at a time — Details closes, then the next one opens.
  const fromMenu = (fn: () => void) => {
    if (pane) return fn()
    setMenuOpen(false)
    setTimeout(fn, 300)
  }
  const stackRef = session?.stack ?? null
  const stackHome = stackRef ? stackRef.host || host : host
  // The form's Sibling mode (hosts that predate stacks: Hand off only). A member off the
  // stack's home host spawns from the stack; otherwise from this session (creating the stack).
  const siblingTarget: SiblingTarget | null = !session || !stacksKnown(session)
    ? null
    : {
        host: stackHome,
        ...(stackRef && stackHome !== host ? { stackId: stackRef.id } : { sessionId: id }),
        cwd: session.cwd ?? null,
        cwdHost: host,
        label: stackRef ? stackRef.label : shownTitle,
        creates: !stackRef,
      }
  const newFromHere = () => {
    const prompt = brief.brief?.continuePrompt
    const prefill: SpawnPrefill = {
      host,
      dir: session?.cwd ?? null,
      prompt: prompt ? continueDraft(prompt) : '',
      space: session ? sessionSpace(settings.spaces, fleet, session)?.id : undefined,
      jobRun: session?.origin ? `${session.origin.job}/${session.origin.run}` : undefined,
      sibling: siblingTarget,
    }
    fromMenu(() => setContinueWith(prefill))
  }
  const stackMenu: DetailsPanelProps['stack'] =
    session && stacksKnown(session)
      ? {
          label: stackRef ? stackRef.label : null,
          onOpen: stackRef ? () => fromMenu(() => openStackSheet(stackHome, stackRef.id)) : undefined,
          onLink: () => fromMenu(() => openStackLink(host, id)),
        }
      : null

  const menuProps: DetailsPanelProps = {
    open: menuOpen,
    onOpenChange: setMenuOpen,
    host,
    id,
    session,
    brief: { host, brief, fileLinks },
    onNewFromHere: session ? newFromHere : undefined,
    onClose: pane ? onToggleInspector : undefined,
    stack: embedded ? null : stackMenu,
    onClosed: () => {
      // Drop it from the list now and keep stale polls from bringing it back.
      dropSession(host, id)
      setTimeout(refreshFleet, 2500)
      if (onBack) onBack()
      else navigate('/', { replace: true })
    },
  }

  const NewSession = pane ? NewSessionDialog : NewSessionDrawer
  const continueForm = (
    <NewSession
      open={continueWith != null}
      onOpenChange={(o) => !o && setContinueWith(null)}
      onOpenSession={(href) => navigate(href)}
      prefill={continueWith}
    />
  )

  const column = (
    <>
      <header
        data-tauri-drag-region={pane ? 'deep' : undefined}
        className={cn('z-20 shrink-0 bg-background/90 pt-safe px-safe backdrop-blur-md backdrop-saturate-150', !pane && 'border-b')}
      >
        <div
          className={
            pane
              ? 'titlebar titlebar-lead flex w-full items-center gap-1 py-1.5 pr-2 pl-4 [--titlebar-pad:1rem]'
              : 'mx-auto flex w-full max-w-3xl items-center gap-1 py-1.5 pr-2 pl-1'
          }
        >
          {pane ? null : (
            <Button variant="ghost" size="icon" aria-label="Back" onClick={back} className="size-11 shrink-0 rounded-xl">
              <ChevronLeftIcon className="size-6" />
            </Button>
          )}
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 text-[0.9375rem] leading-tight font-semibold">
              {session ? <EditableTitle session={session} scope="header" tapToEdit className="text-[0.9375rem] font-semibold" /> : <span className="truncate">{name}</span>}
            </div>
            <div className="mt-1 flex min-w-0 items-center gap-2 overflow-hidden text-xs whitespace-nowrap text-muted-foreground">
              <StatusDot status={status} className="size-2" />
              <span className={cn('shrink-0', STATUS_TEXT[meta.key])}>{gone ? 'gone' : meta.label}</span>
              {settings.hosts.length > 1 ? <HostBadge host={host} className="h-4 px-1 text-[0.625rem]" /> : null}
              {session?.session_id ? <PrChip session={{ host, session_id: session.session_id }} className="h-4" /> : null}
              {session?.session_id ? <TaskChip session={{ host, session_id: session.session_id }} className="h-4" /> : null}
              {session?.session_id ? <CopyIdChip sessionId={session.session_id} /> : null}
              {(session?.harness || 'claude') === 'claude' ? (
                <ModelMenu context={session?.context} open={modelMenuOpen} onOpenChange={setModelMenuOpen} onSend={send} disabled={!!lockedReason || gone} />
              ) : session?.context?.model ? (
                <span className="shrink-0 text-dim" title={session.context.model}>
                  {modelLabel(session.context.model)}
                </span>
              ) : null}
              <ContextMeter context={session?.context} />
              {chat && !lockedReason && !gone && !outbox.some((it) => it.state !== 'sent' && it.text.trim() === '/compact') ? (
                <CompactHint inline context={session?.context} onCompact={() => send('/compact')} />
              ) : null}
              {pane && !inspector && session?.cwd ? (
                <span className="min-w-0 shrink truncate font-mono text-[0.6875rem] text-dimmer" title={session.cwd}>
                  · {shortCwd(session.cwd, 60)}
                </span>
              ) : null}
              <span className="truncate text-dimmer tabular-nums">
                {updatedAt ? `· ${relTime(updatedAt, now)} ago` : '· connecting…'}
              </span>
            </div>
          </div>
          {previews.map((p) => (
            <span key={p.port} className="flex shrink-0 items-center">
              <Button asChild variant="ghost" size="sm" className="h-9 gap-1.5 rounded-xl rounded-r-none pr-1 pl-2.5 text-muted-foreground">
                <a href={p.url} target="_blank" rel="noopener noreferrer" title={`Open ${p.url} (${p.command})`}>
                  <GlobeIcon className="size-4" />
                  Preview{previews.length > 1 ? ` :${p.port}` : ''}
                </a>
              </Button>
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Hide preview :${p.port}`}
                title={`Hide :${p.port} until it stops listening`}
                onClick={() => dismissPreview(p.port)}
                className="size-9 rounded-xl rounded-l-none text-dimmer"
              >
                <XIcon className="size-3.5" />
              </Button>
            </span>
          ))}
          {session?.cwd && !embedded ? (
            <Button
              variant="ghost"
              size="icon"
              aria-label="Review changes"
              title="Review changes (diff)"
              onClick={() => navigate(reviewHref(host, id))}
              className="size-11 shrink-0 rounded-xl text-muted-foreground"
            >
              <FileDiffIcon className="size-5" />
            </Button>
          ) : null}
          {pane && !embedded ? (
            <Button
              variant="ghost"
              size="icon"
              aria-label="Details panel"
              title={withHint('Details', 'inspector')}
              aria-pressed={inspector}
              onClick={onToggleInspector}
              className={cn('size-11 shrink-0 rounded-xl', inspector && 'bg-muted text-foreground')}
            >
              <PanelRightIcon className="size-5" />
            </Button>
          ) : (
            <>
            {embedded ? null : <ScratchpadButton className="size-11 shrink-0 rounded-xl text-muted-foreground [&_svg:not([class*='size-'])]:size-5" />}
            <Button
              variant="ghost"
              size="icon"
              aria-label="More"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen(true)}
              className="size-11 shrink-0 rounded-xl"
            >
              <EllipsisIcon className="size-5" />
            </Button>
            </>
          )}
          {pane && onClose ? (
            <Button variant="ghost" size="icon" aria-label="Close session" title="Close (Esc)" onClick={onClose} className="size-11 shrink-0 rounded-xl">
              <XIcon className="size-5" />
            </Button>
          ) : null}
        </div>
      </header>

      {session?.stack && !embedded ? <StackBar session={session} pane={pane} /> : null}

      {hostDown || missing ? (
        <div className="shrink-0 px-3 px-safe">
          <div
            className={cn(
              pane
                ? 'mx-auto mt-2 flex max-w-3xl items-start gap-2 rounded-lg border px-3 py-2 text-xs'
                : 'mx-auto mt-2 flex max-w-3xl items-start gap-2 rounded-lg border px-3 py-2 text-xs',
              hostDown ? 'border-destructive/40 bg-destructive/10 text-destructive' : 'border-border bg-card text-muted-foreground',
            )}
          >
            {hostDown ? <WifiOffIcon className="mt-px size-3.5 shrink-0" /> : <CircleAlertIcon className="mt-px size-3.5 shrink-0" />}
            <span className="break-words">
              {hostDown
                ? `${host} unreachable: ${hostEntry?.error || 'no response'}`
                : gone
                  ? 'This session has ended.'
                  : 'Not in the fleet list right now — it may have ended.'}
            </span>
          </div>
        </div>
      ) : null}

      <main className="relative flex min-h-0 flex-1 flex-col" onMouseUp={copySelection}>
        {mode === 'chat' ? (
          <ChatView
            messages={chat?.messages ?? null}
            noTranscript={noTranscript}
            gone={gone}
            hideNotes={hideNotes}
            status={status}
            waitingFor={session?.waiting_for}
            working={chatBusy ? working : null}
            screenTail={chatBusy || chatWaiting ? tail : null}
            onTermInput={backend === 'tmux' && !lockedReason ? typeInTerm : undefined}
            canLoadOlder={!!chat?.truncated && chatLimit < CHAT_LIMITS[CHAT_LIMITS.length - 1]}
            loadingOlder={loadingOlder}
            onLoadOlder={loadOlder}
            jumpSignal={jumpSignal}
            wide={pane}
            fileLinks={fileLinks}
            outbox={outboxView('chat')}
            outboxKey={outbox.map((it) => `${it.id}:${it.state}`).join(',')}
            questionActions={questionActions}
            bot={!!session?.origin?.job && !chat?.truncated}
          />
        ) : (
          <TermView
            text={peek?.text ?? null}
            failed={!!peekErr}
            fontSize={termFont}
            jumpSignal={jumpSignal}
            fileLinks={fileLinks}
            cursor={peek?.cursor}
            onInput={lockedReason || backend !== 'tmux' ? undefined : typeInTerm}
          />
        )}
        {pane && inspector && detailsOverlay ? (
          // A narrow pane: the details lie over the chat (header and composer stay usable).
          <aside
            aria-label="Session details"
            className="absolute inset-y-0 right-0 z-30 w-80 max-w-[90%] border-l bg-background shadow-xl xl:w-96"
          >
            <DetailsPanel {...menuProps} open variant="panel" />
          </aside>
        ) : null}
        {errText ? (
          <div className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center px-3">
            <div className="flex max-w-full items-center gap-2 rounded-full border border-destructive/40 bg-popover/95 px-3 py-1.5 text-xs text-destructive shadow-md backdrop-blur-sm">
              <CircleAlertIcon className="size-3.5 shrink-0" />
              <span className="truncate">{errText}</span>
            </div>
          </div>
        ) : null}
      </main>

      {mode === 'term' && outbox.some((it) => it.state !== 'sent') ? (
        <div className={cn('shrink-0 px-safe', pane ? 'mx-auto w-full max-w-3xl px-6 pt-2' : 'mx-auto w-full max-w-3xl px-3 pt-2')}>
          {outboxView('strip')}
        </div>
      ) : null}
      <BackgroundPanel session={session} desktop={pane} />
      <Composer
        leading={
          pane ? (
            <ToggleGroup
              type="single"
              value={mode}
              onValueChange={(v) => v && setMode(v as DetailMode)}
              spacing={0}
              aria-label="View mode"
              className="shrink-0 rounded-full bg-calm/8 p-0.5"
            >
              <ToggleGroupItem value="chat" aria-label="Chat view" title={withHint('Chat', 'mode')} className={modeItem}>
                <MessageSquareTextIcon />
              </ToggleGroupItem>
              <ToggleGroupItem value="term" aria-label="Terminal view" title={withHint('Terminal: tools, diffs and progress as in the terminal', 'mode')} className={modeItem}>
                <SquareTerminalIcon />
              </ToggleGroupItem>
            </ToggleGroup>
          ) : null
        }
        suggestion={chatIdle ? suggestion : null}
        working={status === 'busy' && !stopping}
        onStop={stop}
        quickReplies={settings.quickReplies}
        lockedReason={lockedReason}
        onSend={send}
        onKey={sendKey}
        desktop={pane}
        inputRef={composerRef}
        host={host}
        attachRef={attachRef}
        draftKey={sessionKey}
        apiRef={composerApi}
        agent={harnessLabel(session?.harness)}
        voiceHint={[name, session?.cwd?.split('/').pop()].filter(Boolean).join(', ')}
        sessionId={id}
        slashCommands={(session?.harness || 'claude') === 'claude'}
      />
      <DropOverlay show={drop.dragging} hint={`Uploaded to ${host}; the path goes into the message`} />
      <FilePreview host={host} id={id} file={preview} onClose={() => setPreviewOf(null)} desktop={pane} />
    </>
  )

  if (pane) {
    return (
      <div className="flex h-full min-w-0 flex-1 overflow-hidden bg-background">
        <section aria-label={`Session ${name}`} className="relative flex min-w-0 flex-1 flex-col" {...drop.bind}>
          {column}
        </section>
        {inspector && !detailsOverlay ? (
          <aside aria-label="Session details" className="w-80 shrink-0 border-l border-border/60 bg-background xl:w-96">
            <DetailsPanel {...menuProps} open variant="panel" />
          </aside>
        ) : null}
        {continueForm}
      </div>
    )
  }

  return (
    <div ref={screenRef} className="fixed-app flex flex-col overflow-hidden bg-background" {...drop.bind}>
      {column}
      <DetailsDrawer {...menuProps} />
      {continueForm}
    </div>
  )
}

/** Copy on select: text selected in the chat or terminal goes to the clipboard when the mouse lets go. */
function copySelection(e: React.MouseEvent) {
  if ((e.target as HTMLElement).closest('input, textarea, [contenteditable="true"]')) return
  const text = window.getSelection()?.toString() ?? ''
  if (!text.trim()) return
  void copyText(text).then((ok) => ok && toast.success('Copied to clipboard', { duration: 1200 }))
}

/** How long Stop rests after a press (Esc twice opens Claude Code's rewind). */
const STOP_REST_MS = 3000

/** How often, and how many terminal lines, to read the screen for the suggestion (idle) and the working line (busy). */
const SUGGESTION_POLL_MS = 4000
const SCREEN_LINES = 60
const WORKING_POLL_MS = 1000
/** Claude Code redraws the terminal a moment after a key; the screen is read again after this. */
const KEY_ECHO_MS = 80

const modeItem =
  'size-8 rounded-full! text-dimmer data-[state=on]:bg-calm/20 data-[state=on]:text-foreground [&_svg:not([class*=size-])]:size-4'
