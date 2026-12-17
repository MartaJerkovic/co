import { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type TouchEvent } from 'react'
import { ArrowDownIcon, ArrowUpIcon, CornerDownLeftIcon, Loader2Icon, MicIcon, PaperclipIcon, SendHorizontalIcon, SquareIcon } from 'lucide-react'

import type { QuickReply, SessionKey } from '@/api/types'
import { CompletionPopup } from '@/components/session/CompletionPopup'
import { Button } from '@/components/ui/button'
import { useAttach } from '@/hooks/useAttach'
import { useCompletions } from '@/hooks/useCompletions'
import { useSettings } from '@/hooks/useSettings'
import { useVoice } from '@/hooks/useVoice'
import { MAX_SEND_CHARS } from '@/lib/chat'
import { applySuggestion, findTrigger, rankSuggestions, toSuggestions, type Suggestion } from '@/lib/complete'
import { saveDraft, takeDraft } from '@/lib/drafts'
import { swipeIntent } from '@/lib/gestures'
import { restoreText } from '@/lib/outbox'
import { cn } from '@/lib/utils'
import { appendTranscript, formatElapsed } from '@/lib/voice'

/** Built-in key chips (not configurable). */
const KEY_CHIPS: { key: SessionKey; label: string; icon?: ReactNode }[] = [
  { key: 'Escape', label: 'Esc' },
  { key: 'Enter', label: 'Enter', icon: <CornerDownLeftIcon /> },
  { key: 'Up', label: 'Up', icon: <ArrowUpIcon /> },
  { key: 'Down', label: 'Down', icon: <ArrowDownIcon /> },
]

// Visually 40px, with the hit area stretched to 44px.
const chipClass = cn(
  'relative h-10 shrink-0 rounded-full border border-border bg-card px-3.5 text-sm font-medium text-muted-foreground transition-colors',
  'after:absolute after:inset-x-0 after:-inset-y-0.5 active:bg-muted active:text-foreground disabled:opacity-50',
  'hover:text-foreground',
)

export interface ComposerProps {
  /** Claude is working: an empty composer's send button becomes Stop. */
  working?: boolean
  /** What Stop does (default: Esc). */
  onStop?: () => void
  /** Claude Code's pre-filled next message; shown as the placeholder, Tab or → puts it in the box. */
  suggestion?: string | null
  /** Rendered before the input row's buttons (the session's Chat / Terminal switch). */
  leading?: ReactNode
  quickReplies: QuickReply[]
  /** Why steering is impossible (gone / unknown backend); null = enabled. */
  lockedReason: string | null
  /**
   * Hands the text to the outbox; true = accepted (the textarea clears at once — delivery, the
   * undo window and errors show in the chat, never as a busy composer).
   */
  onSend: (text: string) => boolean
  onKey: (key: SessionKey) => void
  /**
   * Desktop pane: Enter (or ⌘/Ctrl+Enter) always sends, even on touch-capable laptops;
   * Shift+Enter is a newline; wider column. Mobile (false): Enter sends only on hardware keyboards.
   */
  desktop?: boolean
  /** The textarea, for "reply" shortcuts. */
  inputRef?: React.Ref<HTMLTextAreaElement>
  /** The session's host: attached files are uploaded there. */
  host: string
  /** Receives `attach(files)`, for drop zones around the composer (the session pane). */
  attachRef?: React.Ref<(files: File[]) => void>
  /** `host/id`: keys the unsent draft kept across sessions and restarts (lib/drafts.ts). */
  draftKey?: string
  /** Receives the composer's API: put a cancelled / failed message back (lib/outbox.ts restoreText). */
  apiRef?: React.Ref<ComposerApi>
  /** Who the message goes to, for the placeholder ("Claude", "Codex", "pi"). */
  agent?: string
  /** Words the voice transcriber should expect (session name, repo). */
  voiceHint?: string
  /** The session's id: `@file` / `brain:note` autocomplete (lib/complete.ts) lists on its host. */
  sessionId?: string
  /** `/skill` autocomplete too (Claude sessions). */
  slashCommands?: boolean
}

export interface ComposerApi {
  /** Put `text` back (before anything typed since), focus, caret at the end. */
  restore: (text: string) => void
}

const MAX_TEXTAREA_PX = 21 * 5 + 22 // ~5 rows + padding

export function Composer({
  leading,
  working = false,
  onStop,
  suggestion,
  quickReplies,
  lockedReason,
  onSend,
  onKey,
  desktop = false,
  inputRef,
  host,
  attachRef,
  draftKey,
  apiRef,
  agent = 'Claude',
  voiceHint = '',
  sessionId,
  slashCommands = false,
}: ComposerProps) {
  const [text, setText] = useState(() => takeDraft(draftKey))
  useEffect(() => saveDraft(draftKey, text), [draftKey, text])
  const ta = useRef<HTMLTextAreaElement>(null)
  useImperativeHandle(inputRef, () => ta.current as HTMLTextAreaElement, [])
  // Dropped / pasted / picked files: uploaded to the session's host, paths typed at the caret.
  const { attach, onPaste, progress } = useAttach({ host, textarea: ta, setValue: setText, disabledReason: lockedReason })
  useImperativeHandle(attachRef, () => (files: File[]) => void attach(files), [attach])
  const picker = useRef<HTMLInputElement>(null)
  // restore(): the caret goes to the end once the restored text is rendered.
  const caretToEnd = useRef(false)
  useImperativeHandle(
    apiRef,
    () => ({
      restore: (t: string) => {
        caretToEnd.current = true
        setText((cur) => restoreText(t, cur))
      },
    }),
    [],
  )
  // Voice prompts: the mic records, the server transcribes, the text is appended.
  const { voice: voiceEnabled } = useSettings()
  const voice = useVoice({
    hint: voiceHint,
    onText: (t) => {
      caretToEnd.current = true
      setText((cur) => appendTranscript(cur, t))
    },
  })
  const recording = voice.state === 'recording'
  const transcribing = voice.state === 'transcribing'
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!recording) return
    const t = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(t)
  }, [recording])
  const locked = lockedReason != null
  const empty = text.trim().length === 0
  const tooLong = text.length > MAX_SEND_CHARS

  // Autocomplete: `/skill`, `@file`, `brain:note` at the caret → a popup above the input.
  const [caret, setCaret] = useState(0)
  const pendingCaret = useRef<number | null>(null)
  // Esc closes the popup for this word only (until the text leaves it).
  const [dismissed, setDismissed] = useState<string | null>(null)
  const trigger = sessionId && !locked ? findTrigger(text, caret, { skills: slashCommands }) : null
  const triggerKey = trigger ? `${trigger.kind}:${trigger.start}` : null
  const candidate = trigger != null && triggerKey !== dismissed ? trigger : null
  const completeKind = candidate?.kind ?? null
  const completions = useCompletions(host, sessionId, completeKind)
  const allSuggestions = useMemo(() => (completeKind ? toSuggestions(completeKind, completions.data) : []), [completeKind, completions.data])
  const suggestions = useMemo(() => rankSuggestions(allSuggestions, candidate?.query ?? ''), [allSuggestions, candidate?.query])
  // A mid-sentence `/` that matches nothing is probably a path: no popup.
  const completing = candidate?.inline && !completions.loading && suggestions.length === 0 ? null : candidate
  const [activeState, setActiveState] = useState<{ key: string; index: number } | null>(null)
  const activeKey = completing ? `${triggerKey}:${completing.query}` : ''
  const active = activeState?.key === activeKey ? Math.min(activeState.index, Math.max(0, suggestions.length - 1)) : 0
  const setActive = (index: number) => setActiveState({ key: activeKey, index })
  const completionStatus = completions.loading
    ? 'Loading…'
    : completions.error
      ? `Couldn't list: ${completions.error}`
      : completing?.kind === 'brain' && completions.data?.available === false
        ? `No brain on ${host} (no brain_root in ~/.brainrc)`
        : null
  const popupId = useId()
  const pick = (s: Suggestion) => {
    if (!completing) return
    const r = applySuggestion(text, completing, s.insert)
    pendingCaret.current = r.caret
    setText(r.text)
  }
  // Mobile: quick replies + keys live in a mini drawer above the input, hidden until swiped up.
  const [chipsOpen, setChipsOpen] = useState(false)
  // Desktop has no quick-reply / key chips at all.
  const showChips = !desktop && chipsOpen
  const touchY = useRef<number | null>(null)
  const onTouchStart = (e: TouchEvent) => {
    // The textarea keeps its own gestures (scrolling, selection).
    touchY.current = e.target instanceof HTMLTextAreaElement ? null : e.touches[0].clientY
  }
  const onTouchEnd = (e: TouchEvent, onHandle: boolean) => {
    if (touchY.current == null) return
    const intent = swipeIntent(e.changedTouches[0].clientY - touchY.current)
    touchY.current = null
    if (intent === 'open') setChipsOpen(true)
    else if (intent === 'close') setChipsOpen(false)
    else if (intent === 'tap' && onHandle) setChipsOpen((o) => !o)
  }

  // Auto-grow up to ~5 rows, then scroll inside. Measuring needs `height: auto`, which collapses the
  // textarea for a moment: hold its row's height meanwhile, or the chat above grows, clamps its
  // scrollTop and reads that as the user scrolling up (follow lost); keep the textarea's own scroll too.
  useLayoutEffect(() => {
    const el = ta.current
    if (!el) return
    const row = el.parentElement
    const top = el.scrollTop
    if (row) row.style.minHeight = `${row.offsetHeight}px`
    el.style.height = 'auto'
    // scrollHeight leaves out the border (border-box): without it the box is 2px short and shows a scrollbar.
    const full = el.scrollHeight + el.offsetHeight - el.clientHeight
    el.style.height = `${Math.min(MAX_TEXTAREA_PX, Math.max(44, full))}px`
    el.style.overflowY = full > MAX_TEXTAREA_PX ? 'auto' : 'hidden'
    if (row) row.style.minHeight = ''
    el.scrollTop = top
    if (caretToEnd.current) {
      caretToEnd.current = false
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
      el.scrollTop = el.scrollHeight
      setCaret(el.value.length)
    }
    if (pendingCaret.current != null) {
      const at = pendingCaret.current
      pendingCaret.current = null
      el.focus()
      el.setSelectionRange(at, at)
      setCaret(at)
    }
  }, [text])

  const submit = () => {
    if (locked || empty || tooLong) return
    if (onSend(text)) setText('')
  }

  // Attach + mic: inline beside the input on desktop; on mobile they live in the chips drawer
  // so the input keeps its width (recording state also shows under the input, with Done/Cancel).
  const attachProps = {
    'aria-label': 'Attach files',
    title: desktop ? 'Attach files (or drop / paste them)' : 'Attach files',
    disabled: locked || progress != null,
    onClick: () => picker.current?.click(),
    children: progress ? <Loader2Icon className="animate-spin" /> : <PaperclipIcon />,
  }
  const micProps = {
    'aria-label': recording ? 'Stop recording and transcribe' : transcribing ? 'Transcribing' : 'Record a voice message',
    'aria-pressed': recording,
    title: recording ? 'Stop and transcribe (Esc cancels)' : 'Voice input: speak, the text is added to the message',
    disabled: locked || transcribing,
    onClick: () => (recording ? voice.stop() : void voice.start()),
    children: transcribing ? <Loader2Icon className="animate-spin" /> : recording ? <SquareIcon className="size-4 fill-current" /> : <MicIcon />,
  }
  const iconChip = cn(chipClass, 'flex items-center px-3 [&_svg]:size-4')

  // Hardware keyboards send on Enter; touch keyboards keep Enter as a newline.
  const isTouch = typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0

  return (
    <div
      className={cn('shrink-0 bg-background/95 pb-safe px-safe backdrop-blur-md', !desktop && 'border-t')}
      onTouchStart={desktop ? undefined : onTouchStart}
      onTouchEnd={desktop ? undefined : (e) => onTouchEnd(e, false)}
    >
      {desktop ? null : (
        <button
          type="button"
          aria-label={chipsOpen ? 'Hide quick replies' : 'Show quick replies'}
          aria-expanded={chipsOpen}
          className="flex h-5 w-full touch-none items-center justify-center outline-none"
          onTouchStart={(e) => {
            e.stopPropagation()
            touchY.current = e.touches[0].clientY
          }}
          onTouchEnd={(e) => {
            e.stopPropagation()
            e.preventDefault() // no synthetic click after a touch — the touch already decided
            onTouchEnd(e, true)
          }}
          onClick={() => setChipsOpen((o) => !o)}
        >
          <span className={cn('h-1 w-9 rounded-full transition-colors', chipsOpen ? 'bg-muted-foreground/60' : 'bg-muted-foreground/30')} />
        </button>
      )}
      <form
        className={cn(desktop ? 'mx-auto w-full max-w-3xl px-6 pt-1 pb-4' : 'mx-auto w-full max-w-3xl px-3 pb-2', locked && 'opacity-60')}
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        {desktop ? null : (
        <div
          className={cn('grid transition-[grid-template-rows] duration-200 ease-out', showChips ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]')}
          inert={!showChips}
        >
        <div className="min-h-0 overflow-hidden">
        <div className="no-scrollbar -mx-3 flex gap-1.5 overflow-x-auto px-3 pt-0.5 pb-2" role="toolbar" aria-label="Attach, voice, quick replies and keys">
          <button type="button" className={iconChip} {...attachProps} />
          {voiceEnabled ? (
            <button
              type="button"
              {...micProps}
              className={cn(iconChip, recording && 'animate-pulse border-destructive bg-destructive text-white hover:text-white')}
            />
          ) : null}
          <span aria-hidden className="mx-0.5 my-2 w-px shrink-0 bg-border" />
          {quickReplies.map((q) => (
            <button
              key={`${q.label}\u0000${q.text}`}
              type="button"
              className={chipClass}
              disabled={locked}
              title={q.text}
              onClick={() => void onSend(q.text)}
            >
              {q.label}
            </button>
          ))}
          <span aria-hidden className="mx-0.5 my-2 w-px shrink-0 bg-border" />
          {KEY_CHIPS.map((k) => (
            <button
              key={k.key}
              type="button"
              aria-label={`Press ${k.label}`}
              title={`Press ${k.label}`}
              className={cn(
                chipClass,
                'flex items-center px-3 font-mono text-[0.8125rem] text-status-waiting/90 [&_svg]:size-4',
              )}
              disabled={locked}
              onClick={() => onKey(k.key)}
            >
              {k.icon ?? k.label}
            </button>
          ))}
        </div>
        </div>
        </div>
        )}

        <div
          className={cn(
            'relative flex gap-2',
            desktop
              ? cn('flex-wrap items-center gap-1 rounded-3xl border border-calm/45 bg-calm/14 px-2.5 pt-1.5 pb-2 transition-colors focus-within:border-calm/80', tooLong && 'border-destructive')
              : 'items-end',
          )}
        >
          {completing ? (
            <CompletionPopup
              id={popupId}
              kind={completing.kind}
              items={suggestions}
              active={active}
              status={completionStatus}
              desktop={desktop}
              onHover={setActive}
              onPick={pick}
            />
          ) : null}
          {leading}
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            tabIndex={-1}
            onChange={(e) => {
              const files = Array.from(e.target.files ?? [])
              e.target.value = '' // the same file can be picked again
              void attach(files)
            }}
          />
          {desktop ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              {...attachProps}
              className="size-9 shrink-0 rounded-full text-muted-foreground [&_svg:not([class*=size-])]:size-[18px]"
            />
          ) : null}
          {desktop ? <span aria-hidden className="flex-1" /> : null}
          <textarea
            ref={ta}
            rows={1}
            value={text}
            onChange={(e) => {
              setText(e.target.value)
              setCaret(e.target.selectionStart)
              if (dismissed) {
                const t = findTrigger(e.target.value, e.target.selectionStart, { skills: slashCommands })
                if (!t || `${t.kind}:${t.start}` !== dismissed) setDismissed(null)
              }
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
            onPaste={onPaste}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && voice.state !== 'idle') {
                e.preventDefault()
                voice.cancel()
                return
              }
              if (completing && !e.nativeEvent.isComposing) {
                const n = suggestions.length
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setDismissed(triggerKey)
                  return
                }
                if (n > 0 && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || (e.ctrlKey && (e.key === 'n' || e.key === 'p')))) {
                  e.preventDefault()
                  setActive((active + (e.key === 'ArrowDown' || e.key === 'n' ? 1 : n - 1)) % n)
                  return
                }
                // Enter on a word that is already the pick (`/compact`) sends, as without the popup.
                const done = suggestions[active]?.insert === text.slice(completing.start, completing.end)
                if (n > 0 && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !done))) {
                  e.preventDefault()
                  pick(suggestions[active])
                  return
                }
              }
              if (suggestion && !text && (e.key === 'Tab' || e.key === 'ArrowRight') && !e.shiftKey) {
                e.preventDefault()
                setText(suggestion)
                return
              }
              if (isTouch && !desktop) return
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                submit()
              }
            }}
            disabled={locked}
            placeholder={locked ? 'Read-only' : suggestion ? `${suggestion}   (Tab)` : `Message ${agent}…`}
            aria-label="Message"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={completing != null && suggestions.length > 0}
            aria-controls={completing ? popupId : undefined}
            aria-activedescendant={completing && suggestions.length > 0 ? `${popupId}-${active}` : undefined}
            autoCapitalize="sentences"
            autoComplete="off"
            spellCheck={false}
            className={cn(
              'min-h-11 min-w-0 resize-none py-[0.6875rem] text-base leading-[1.3125rem]',
              'transition-colors outline-none placeholder:text-dimmer disabled:cursor-not-allowed',
              desktop
                ? 'order-first basis-full bg-transparent px-2.5'
                : cn('flex-1 rounded-[22px] border border-input bg-card px-4 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/40', tooLong && 'border-destructive'),
            )}
          />
          {desktop && voiceEnabled ? (
            <Button
              type="button"
              variant={recording ? 'destructive' : 'ghost'}
              size="icon"
              {...micProps}
              className={cn(
                'size-9 shrink-0 rounded-full [&_svg:not([class*=size-])]:size-[18px]',
                !recording && 'text-muted-foreground',
                recording && 'animate-pulse',
              )}
            />
          ) : null}
          {working && empty ? (
            // While Claude works and nothing is typed, the button stops it (Esc), as in the terminal.
            <Button
              type="button"
              size="icon"
              variant="secondary"
              aria-label="Stop Claude"
              title="Stop"
              disabled={locked}
              onClick={() => (onStop ? onStop() : onKey('Escape'))}
              className={cn('rounded-full', desktop ? 'size-9' : 'size-11')}
            >
              <SquareIcon className="size-4 fill-current" />
            </Button>
          ) : (
            <Button
              type="submit"
              size="icon"
              aria-label="Send"
              disabled={locked || empty || tooLong}
              className={cn('rounded-full', desktop ? "size-9 [&_svg:not([class*='size-'])]:size-4" : "size-11 [&_svg:not([class*='size-'])]:size-5")}
            >
              <SendHorizontalIcon />
            </Button>
          )}
        </div>
        {voice.state !== 'idle' ? (
          <div className="flex min-w-0 items-center gap-1.5 px-2 pt-1.5 text-xs text-muted-foreground" role="status">
            {recording ? (
              <>
                <span aria-hidden className="size-2 shrink-0 animate-pulse rounded-full bg-destructive" />
                <span className="tabular-nums">Recording {formatElapsed(voice.startedAt ? now - voice.startedAt : 0)}</span>
              </>
            ) : (
              <span>Transcribing…</span>
            )}
            <span className="ml-auto flex shrink-0 items-center gap-3">
              {recording ? (
                <button type="button" className="font-medium text-foreground underline-offset-2 hover:underline" onClick={voice.stop}>
                  Done
                </button>
              ) : null}
              <button type="button" className="underline-offset-2 hover:text-foreground hover:underline" onClick={voice.cancel}>
                Cancel
              </button>
            </span>
          </div>
        ) : progress ? (
          <div className="flex min-w-0 items-center gap-1.5 px-2 pt-1.5 text-xs text-muted-foreground" role="status">
            <span className="truncate">
              Uploading {progress.name}
              {progress.total > 1 ? ` (${progress.index}/${progress.total})` : ''}…
            </span>
          </div>
        ) : lockedReason || text.length > MAX_SEND_CHARS - 1000 ? (
          <div className={cn('px-2 pt-1.5 text-xs', tooLong ? 'text-destructive' : 'text-dimmer')}>
            {lockedReason ?? `${text.length} / ${MAX_SEND_CHARS}`}
          </div>
        ) : null}
      </form>
    </div>
  )
}
