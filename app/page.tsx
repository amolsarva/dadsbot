"use client"
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, FormEvent } from 'react'
import { useRouter } from 'next/navigation'
import { useInterviewMachine } from '@/lib/machine'
import { saveSessionRecording } from '@/lib/save-session-recording'
import { calibrateRMS, recordUntilSilence, blobToBase64, formatFromMimeType } from '@/lib/audio-bridge'
import { createSessionRecorder, SessionRecorder } from '@/lib/session-recorder'
import { SummarizableTurn } from '@/lib/session-title'
import { detectCompletionIntent } from '@/lib/intents'
import {
  ACTIVE_USER_HANDLE_STORAGE_KEY,
  EMAIL_ENABLED_STORAGE_BASE_KEY,
  EMAIL_STORAGE_BASE_KEY,
  KNOWN_USER_HANDLES_STORAGE_KEY,
  SESSION_STORAGE_BASE_KEY,
  buildScopedPath,
  deriveUserScopeKey,
  normalizeHandle,
  scopedStorageKey,
} from '@/lib/user-scope'
import { readDefaultNotifyEmailClient } from '@/lib/default-notify-email.client'
import { maskEmail } from '@/lib/default-notify-email.shared'
import { ChatTab } from '@/components/tabs/chat-tab'
import { HistoryTab } from '@/components/tabs/history-tab'
import { SettingsTab } from '@/components/tabs/settings-tab'
import { FloatingVoiceRecorder } from '@/components/floating-voice-recorder'
import { cancelBrowserVoice, speakWithBrowserVoice } from '@/lib/tts'

const HARD_TURN_LIMIT_MS = 90_000
// How long a pause ends a turn. Older storytellers pause mid-thought far more
// than the ~0.9s this used to allow, and being cut off mid-story is the worst
// thing this app can do to them. Pressing the circle still ends a turn at once.
const TURN_SILENCE_MS = 2_200
const TURN_SILENCE_GRACE_MS = 600
const PERSIST_ATTEMPTS = 3

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Length of a synthesized reply, for the turn record. 0 if it cannot be read. */
function measureAudioDurationMs(base64: string, mime: string): Promise<number> {
  if (typeof window === 'undefined' || typeof Audio === 'undefined') return Promise.resolve(0)
  return new Promise((resolve) => {
    let done = false
    const finish = (value: number) => {
      if (done) return
      done = true
      resolve(Number.isFinite(value) && value > 0 ? Math.round(value * 1000) : 0)
    }
    try {
      const audio = new Audio()
      audio.preload = 'metadata'
      audio.onloadedmetadata = () => finish(audio.duration)
      audio.onerror = () => finish(0)
      audio.src = `data:${mime};base64,${base64}`
      setTimeout(() => finish(0), 1500)
    } catch {
      finish(0)
    }
  })
}
const DEFAULT_BASELINE = 0.004
const MIN_BASELINE = 0.0004
const MAX_BASELINE = 0.05

const clampBaseline = (value: number | null | undefined) => {
  if (!Number.isFinite(value ?? NaN) || !value) {
    return DEFAULT_BASELINE
  }
  const clamped = Math.min(Math.max(value, MIN_BASELINE), MAX_BASELINE)
  return clamped
}

const truncateForLog = (input: string | null | undefined, max: number = 200) => {
  if (!input) return ''
  const normalized = input.replace(/\s+/g, ' ').trim()
  if (normalized.length <= max) return normalized
  return `${normalized.slice(0, Math.max(0, max - 1))}…`
}

const formatPreviewList = (items: string[] | undefined, max: number = 3) => {
  if (!items || !items.length) return ''
  return items
    .filter((item) => typeof item === 'string' && item.trim().length)
    .slice(0, max)
    .map((item) => truncateForLog(item, 80))
    .join(' | ')
}

const DIAGNOSTIC_TRANSCRIPT_STORAGE_KEY = 'diagnostics:lastTranscript'
const DIAGNOSTIC_PROVIDER_ERROR_STORAGE_KEY = 'diagnostics:lastProviderError'
const KNOWN_HANDLE_LIMIT = 8
const SERVER_HANDLE_LIMIT = 12

const _formatClientPersistenceContext = () => ({
  env: {
    vercelEnv: process.env.NEXT_PUBLIC_VERCEL_ENV ?? null,
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL ? 'set' : 'missing',
    supabaseBucket: process.env.NEXT_PUBLIC_SUPABASE_STORAGE_BUCKET ?? null,
    supabaseTurnsTable: process.env.NEXT_PUBLIC_SUPABASE_TURNS_TABLE ?? null,
  },
  location: typeof window !== 'undefined' ? window.location.href : 'server-render',
  userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'server-render',
})

const logClientDiagnostic = (
  _level: 'log' | 'error',
  _event: string,
  _payload?: Record<string, unknown>,
) => {
  // Diagnostic logging disabled - status shown in service grid instead
}

async function extractResponseError(response: Response) {
  let body: any = null
  let message: string | null = null
  try {
    body = await response.clone().json()
    message =
      body?.message ||
      body?.error ||
      body?.diagnostic?.error?.message ||
      body?.diagnostic?.error?.cause?.message ||
      null
  } catch (jsonError) {
    logClientDiagnostic('error', 'persist:response-json-parse-failed', {
      error: jsonError instanceof Error ? jsonError.message : String(jsonError),
    })
    try {
      const text = await response.text()
      body = text
      if (typeof text === 'string' && text.trim().length) {
        message = truncateForLog(text, 240)
      }
    } catch (textError) {
      logClientDiagnostic('error', 'persist:response-text-parse-failed', {
        error: textError instanceof Error ? textError.message : String(textError),
      })
    }
  }

  return {
    status: response.status,
    statusText: response.statusText,
    url: response.url || 'unknown',
    message: message || null,
    body,
  }
}

const _formatSessionEnvSummary = () => ({
  NEXT_PUBLIC_DEFAULT_NOTIFY_EMAIL: process.env.NEXT_PUBLIC_DEFAULT_NOTIFY_EMAIL ?? null,
  DEFAULT_NOTIFY_EMAIL: process.env.DEFAULT_NOTIFY_EMAIL ?? null,
})

const logSessionDiagnostic = (_level: 'log' | 'error', _message: string, _detail?: unknown) => {
  // Diagnostic logging disabled - status shown in service grid instead
}

const mergeKnownHandles = (values: Array<string | null | undefined>, limit: number = KNOWN_HANDLE_LIMIT) => {
  const seen = new Set<string>()
  const merged: string[] = []
  for (const value of values) {
    const normalized = normalizeHandle(value as string | null | undefined)
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    merged.push(normalized)
    if (merged.length >= limit) break
  }
  return merged
}

const extractHandlesFromPayload = (payload: unknown) => {
  if (!payload || typeof payload !== 'object') return []
  const handles = (payload as any).handles
  if (!Array.isArray(handles)) return []
  return mergeKnownHandles(handles as Array<string | null | undefined>, SERVER_HANDLE_LIMIT)
}

type DiagnosticTranscriptPayload = {
  text: string
  turn: number
  at: string
  isEmpty: boolean
  reason?: string
  meta?: {
    started: boolean
    manualStop: boolean
    stopReason: string
  }
  provider?: string | null
}

type DiagnosticProviderErrorPayload = {
  status: number | null
  message: string
  reason?: string
  snippet?: string
  at: string
  resolved?: boolean
  resolvedAt?: string
}

export default function RootPage() {
  const router = useRouter()
  const [resolvedHandle, setResolvedHandle] = useState<string | null | undefined>(undefined)

  useEffect(() => {
    if (typeof window === 'undefined') {
      setResolvedHandle(null)
      return
    }
    try {
      const stored = window.localStorage.getItem(ACTIVE_USER_HANDLE_STORAGE_KEY)
      const normalized = normalizeHandle(stored)
      if (normalized) {
        router.replace(`/u/${normalized}`)
        return
      }
    } catch {}
    setResolvedHandle(null)
  }, [router])

  // Show nothing while checking localStorage / redirecting
  if (resolvedHandle === undefined) return null

  return <Home key="__default__" />
}

type SessionInitSource = 'memory' | 'storage' | 'network'

type SessionInitResult = {
  id: string
  source: SessionInitSource
}

type NetworkSessionResult = {
  id: string
  source: Extract<SessionInitSource, 'network'>
}

type IntroDebugPayload = {
  hasPriorSessions?: boolean
  sessionCount?: number
  rememberedTitles?: string[]
  rememberedDetails?: string[]
  askedQuestionsPreview?: string[]
  primerPreview?: string
  fallbackQuestion?: string
}

type IntroResponse = {
  ok?: boolean
  message?: string
  fallback?: boolean
  reason?: string
  debug?: IntroDebugPayload | null
}

type AskDebugMemory = {
  hasPriorSessions?: boolean
  hasCurrentConversation?: boolean
  highlightDetail?: string | null
  recentConversationPreview?: string
  historyPreview?: string
  questionPreview?: string
  primerPreview?: string
  askedQuestionsPreview?: string[]
}

type AskDebugPayload = {
  sessionId?: string | null
  turn?: number | null
  provider?: string
  usedFallback?: boolean
  reason?: string
  providerResponseSnippet?: string
  providerStatus?: number | null
  providerError?: string | null
  memory?: AskDebugMemory
}

type AskResponse = {
  ok?: boolean
  provider?: string
  reply?: string
  transcript?: string
  end_intent?: boolean
  debug?: AskDebugPayload | null
}

type ScopedSessionState = {
  inMemorySessionId: string | null
  sessionStartPromise: Promise<NetworkSessionResult> | null
}

const scopedSessionStates = new Map<string, ScopedSessionState>()

function getScopedSessionState(handle?: string | null) {
  const key = deriveUserScopeKey(handle)
  let state = scopedSessionStates.get(key)
  if (!state) {
    state = { inMemorySessionId: null, sessionStartPromise: null }
    scopedSessionStates.set(key, state)
  }
  return { key, state }
}

const readStoredSessionId = (handle?: string | null) => {
  if (typeof window === 'undefined') return null
  try {
    const key = scopedStorageKey(SESSION_STORAGE_BASE_KEY, handle)
    const stored = window.sessionStorage.getItem(key)
    return stored && typeof stored === 'string' ? stored : null
  } catch (error) {
    logSessionDiagnostic('error', 'Failed to read session identifier from storage.', {
      handle: handle ?? null,
      error: error instanceof Error ? error.message : 'unknown_error',
    })
    return null
  }
}

const persistSessionId = (id: string, handle?: string | null) => {
  if (typeof window === 'undefined') return
  try {
    const key = scopedStorageKey(SESSION_STORAGE_BASE_KEY, handle)
    window.sessionStorage.setItem(key, id)
  } catch (error) {
    logSessionDiagnostic('error', 'Failed to persist session identifier to storage.', {
      handle: handle ?? null,
      error: error instanceof Error ? error.message : 'unknown_error',
    })
  }
}

const clearStoredSessionId = (handle?: string | null) => {
  if (typeof window === 'undefined') return
  try {
    const key = scopedStorageKey(SESSION_STORAGE_BASE_KEY, handle)
    window.sessionStorage.removeItem(key)
  } catch (error) {
    logSessionDiagnostic('error', 'Failed to clear session identifier from storage.', {
      handle: handle ?? null,
      error: error instanceof Error ? error.message : 'unknown_error',
    })
  }
}

const readEmailPreferences = (handle?: string | null) => {
  if (typeof window === 'undefined') {
    return { email: readDefaultNotifyEmailClient(), emailsEnabled: true }
  }
  try {
    const emailKey = scopedStorageKey(EMAIL_STORAGE_BASE_KEY, handle)
    const email = window.localStorage.getItem(emailKey) || readDefaultNotifyEmailClient()
    const enabledKey = scopedStorageKey(EMAIL_ENABLED_STORAGE_BASE_KEY, handle)
    const rawEnabled = window.localStorage.getItem(enabledKey)
    const emailsEnabled = rawEnabled === null ? true : rawEnabled !== 'false'
    return { email, emailsEnabled }
  } catch (error) {
    const errorDetail =
      error instanceof Error
        ? { name: error.name, message: error.message, stack: error.stack }
        : { message: String(error) }
    logSessionDiagnostic('error', 'Failed to read email preferences from storage.', {
      handle: handle ?? null,
      error: errorDetail,
    })
    const fallbackEmail = readDefaultNotifyEmailClient()
    logSessionDiagnostic('log', 'Using resolved default email after storage failure.', {
      handle: handle ?? null,
      emailPreview: maskEmail(fallbackEmail),
    })
    return { email: fallbackEmail, emailsEnabled: true }
  }
}

const requestNewSessionId = async (handle?: string | null): Promise<NetworkSessionResult> => {
  const { state } = getScopedSessionState(handle)

  if (typeof window === 'undefined') {
    const message =
      'Session initialization attempted without a browser window; cannot continue without diagnostics.'
    logSessionDiagnostic('error', message, { handle: handle ?? null })
    throw new Error(message)
  }

  const { email, emailsEnabled } = readEmailPreferences(handle)
  logSessionDiagnostic('log', 'Requesting new session identifier from API.', {
    handle: handle ?? null,
    emailsEnabled,
    emailConfigured: Boolean(email),
  })

  let response: Response
  try {
    response = await fetch('/api/session/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, emailsEnabled, userHandle: normalizeHandle(handle) ?? null }),
    })
  } catch (error) {
    const message =
      error instanceof Error
        ? `Session start request failed: ${error.message}`
        : 'Session start request failed: unknown error.'
    logSessionDiagnostic('error', message, { handle: handle ?? null, error })
    throw new Error(message)
  }

  const responseText = await response.text()
  let data: any = {}
  if (responseText.trim().length) {
    try {
      data = JSON.parse(responseText)
    } catch (error) {
      const message = 'Session start response was not valid JSON.'
      logSessionDiagnostic('error', message, {
        handle: handle ?? null,
        responseText: truncateForLog(responseText, 200),
        error: error instanceof Error ? error.message : 'unknown_error',
      })
      throw new Error(message)
    }
  }

  if (!response.ok) {
    const message =
      typeof data?.error === 'string' && data.error.trim().length
        ? `Session start failed: ${data.error.trim()}`
        : `Session start failed with status ${response.status}`
    logSessionDiagnostic('error', message, {
      handle: handle ?? null,
      status: response.status,
      body: data,
    })
    throw new Error(message)
  }

  const id = typeof data?.id === 'string' ? data.id.trim() : ''
  if (!id) {
    const message = 'Session start API did not return a session identifier.'
    logSessionDiagnostic('error', message, {
      handle: handle ?? null,
      body: data,
    })
    throw new Error(message)
  }

  state.inMemorySessionId = id
  persistSessionId(id, handle)
  logSessionDiagnostic('log', 'Session identifier persisted after successful start.', {
    handle: handle ?? null,
    sessionId: id,
  })

  const persistedCheck = readStoredSessionId(handle)
  if (persistedCheck === id) {
    logSessionDiagnostic('log', 'Session identifier verified in sessionStorage.', {
      handle: handle ?? null,
      sessionId: id,
    })
  } else {
    logSessionDiagnostic('error', 'Session identifier mismatch after persistence.', {
      handle: handle ?? null,
      expected: id,
      stored: persistedCheck ?? null,
    })
  }
  return { id, source: 'network' }
}

const ensureSessionIdOnce = async (handle?: string | null): Promise<SessionInitResult> => {
  const { state } = getScopedSessionState(handle)

  if (state.inMemorySessionId) {
    return { id: state.inMemorySessionId, source: 'memory' }
  }

  const stored = readStoredSessionId(handle)
  if (stored) {
    state.inMemorySessionId = stored
    return { id: stored, source: 'storage' }
  }

  if (!state.sessionStartPromise) {
    state.sessionStartPromise = requestNewSessionId(handle).finally(() => {
      const current = getScopedSessionState(handle).state
      current.sessionStartPromise = null
    })
  }

  const result = await state.sessionStartPromise
  return result
}

const STATE_VISUALS: Record<
  | 'idle'
  | 'calibrating'
  | 'recording'
  | 'thinking'
  | 'speakingPrep'
  | 'playing'
  | 'readyToContinue'
  | 'doneSuccess',
  {
    icon: string
    badge: string
    title: string
    description: string
    tone: { accent: string; gradient: string }
  }
> = {
  idle: {
    icon: '',
    badge: '',
    title: 'Start',
    description: 'Press here to begin',
    tone: {
      accent: '#1b8d55',
      gradient: 'linear-gradient(135deg, rgba(255, 186, 102, 0.3), rgba(255, 247, 237, 0.88), rgba(121, 205, 159, 0.32))',
    },
  },
  calibrating: {
    icon: '',
    badge: '',
    title: 'Getting ready',
    description: 'Setting up the microphone…',
    tone: {
      accent: '#0ea5e9',
      gradient: 'linear-gradient(135deg, rgba(125, 211, 161, 0.28), rgba(14, 165, 233, 0.24))',
    },
  },
  recording: {
    icon: '',
    badge: '',
    title: 'Listening',
    description: 'I can hear you — take your time',
    tone: {
      accent: '#f97316',
      gradient: 'linear-gradient(135deg, rgba(255, 186, 102, 0.3), rgba(255, 247, 237, 0.82), rgba(19, 136, 8, 0.22))',
    },
  },
  thinking: {
    icon: '',
    badge: '',
    title: 'Thinking',
    description: 'Thinking about what you said…',
    tone: {
      accent: '#9333ea',
      gradient: 'linear-gradient(135deg, rgba(244, 187, 255, 0.28), rgba(190, 227, 248, 0.26))',
    },
  },
  speakingPrep: {
    icon: '',
    badge: '',
    title: 'Preparing',
    description: 'Getting ready to respond…',
    tone: {
      accent: '#f97316',
      gradient: 'linear-gradient(135deg, rgba(255, 207, 134, 0.34), rgba(255, 247, 237, 0.86))',
    },
  },
  playing: {
    icon: '',
    badge: '',
    title: 'Speaking',
    description: 'Press to skip ahead',
    tone: {
      accent: '#f97316',
      gradient: 'linear-gradient(135deg, rgba(255, 186, 102, 0.32), rgba(255, 247, 237, 0.86))',
    },
  },
  readyToContinue: {
    icon: '',
    badge: '',
    title: 'Continue',
    description: 'Press when you are ready',
    tone: {
      accent: '#1b8d55',
      gradient: 'linear-gradient(135deg, rgba(121, 205, 159, 0.3), rgba(255, 247, 237, 0.8))',
    },
  },
  doneSuccess: {
    icon: '',
    badge: '',
    title: 'All done',
    description: 'Your story is saved',
    tone: {
      accent: '#0f7c4b',
      gradient: 'linear-gradient(135deg, rgba(121, 205, 159, 0.26), rgba(255, 247, 237, 0.82))',
    },
  },
}

type AssistantPlayback = {
  base64: string | null
  mime: string
  durationMs: number
}

type SynthesizedSpeech = { base64: string; mime: string }

/** A recorded answer that has not yet been understood by the server. Kept so a
 *  failed turn can be retried without asking the storyteller to repeat it. */
type PendingAnswer = {
  turnNumber: number
  b64: string
  format: string
  mime: string
  durationMs: number
  recMeta: { started: boolean; stopReason: string }
}

type PersistTaskId = 'save-turn' | 'session-user' | 'session-assistant'

/** A turn that was heard and answered but not yet fully saved. */
type PersistJob = {
  sessionId: string
  turnNumber: number
  b64: string
  mime: string
  durationMs: number
  transcript: string
  reply: string
  assistant: AssistantPlayback
  remaining: PersistTaskId[]
}

type RetryAction = 'session' | 'answer' | 'persist' | 'finalize' | 'intro' | 'resume'

export function Home({ userHandle }: { userHandle?: string }) {
  const normalizedHandle = normalizeHandle(userHandle) ?? null
  const displayHandle = userHandle?.trim() || null
  const router = useRouter()
  const diagnosticsHref = buildScopedPath('/diagnostics', normalizedHandle)
  const _historyHref = buildScopedPath('/history', normalizedHandle)
  const _settingsHref = buildScopedPath('/settings', normalizedHandle)
  const [handleInput, setHandleInput] = useState(displayHandle ?? '')
  const [knownHandles, setKnownHandles] = useState<string[]>([])
  const [isAccountMenuOpen, setIsAccountMenuOpen] = useState(false)
  const [isAddingNewUser, setIsAddingNewUser] = useState(false)
  const [newUserError, setNewUserError] = useState<string | null>(null)
  const closeAccountMenu = useCallback(() => {
    setIsAccountMenuOpen(false)
    setIsAddingNewUser(false)
    setNewUserError(null)
  }, [])

  const rememberHandle = useCallback(
    (handle?: string | null) => {
      if (typeof window === 'undefined') return
      try {
        const raw = window.localStorage.getItem(KNOWN_USER_HANDLES_STORAGE_KEY)
        const parsed = raw ? JSON.parse(raw) : null
        const existing = Array.isArray(parsed)
          ? parsed
              .map((entry) => (typeof entry === 'string' ? normalizeHandle(entry) : undefined))
              .filter((entry): entry is string => Boolean(entry))
          : []
        const normalized = normalizeHandle(handle)
        const next = mergeKnownHandles([normalized, ...existing])
        window.localStorage.setItem(KNOWN_USER_HANDLES_STORAGE_KEY, JSON.stringify(next))
        setKnownHandles(next)
      } catch {
        const normalized = normalizeHandle(handle)
        if (!normalized) return
        setKnownHandles((prev) => mergeKnownHandles([normalized, ...prev]))
      }
    },
    [],
  )
  const machineState = useInterviewMachine((state) => state.state)
  const pushLog = useInterviewMachine((state) => state.pushLog)
  const toDone = useInterviewMachine((state) => state.toDone)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [turn, setTurn] = useState<number>(0)
  const [hasStarted, setHasStarted] = useState(false)
  const [finishRequested, setFinishRequested] = useState(false)
  const [manualStopRequested, setManualStopRequested] = useState(false)
  const [audioLevel, setAudioLevel] = useState(0)
  const [providerError, setProviderError] = useState<DiagnosticProviderErrorPayload | null>(null)
  const [startupError, setStartupError] = useState<string | null>(null)
  const [startupDetails, setStartupDetails] = useState<string[]>([])
  const [fatalError, setFatalError] = useState<string | null>(null)
  const [fatalDetails, setFatalDetails] = useState<string[]>([])
  const [activeTab, setActiveTab] = useState<'chat' | 'history' | 'settings'>('chat')
  const inTurnRef = useRef(false)
  const manualStopRef = useRef(false)
  const recorderRef = useRef<SessionRecorder | null>(null)
  const sessionAudioUrlRef = useRef<string | null>(null)
  const sessionAudioDurationRef = useRef<number>(0)
  const baselineRef = useRef<number | null>(null)
  const finishRequestedRef = useRef(false)
  const lastAnnouncedSessionIdRef = useRef<string | null>(null)
  const lastLoggedHandleRef = useRef<string | null>(null)
  const conversationRef = useRef<SummarizableTurn[]>([])
  const autoAdvanceTimeoutRef = useRef<number | null>(null)
  const providerErrorRef = useRef<DiagnosticProviderErrorPayload | null>(null)
  const fatalErrorRef = useRef<string | null>(null)
  const startupErrorRef = useRef<string | null>(null)
  const accountSwitcherRef = useRef<HTMLDivElement | null>(null)
  const newUserInputRef = useRef<HTMLInputElement | null>(null)
  const maintenanceRanRef = useRef(false)
  // The turn counter lives in a ref because the loop re-enters itself from a
  // timer. Reading `turn` state there captured a stale value, so every answer
  // after the first was numbered 1 — overwriting turn 1's audio and colliding
  // with the (session_id, turn) unique index, which halted every interview at
  // the second answer.
  const turnRef = useRef(0)
  const runTurnLoopRef = useRef<() => Promise<void>>(async () => {})
  const pendingAnswerRef = useRef<PendingAnswer | null>(null)
  const pendingPersistRef = useRef<PersistJob | null>(null)
  const pendingRecordingRef = useRef<{ blob: Blob; mimeType: string; durationMs: number } | null>(null)
  const retryActionRef = useRef<RetryAction | null>(null)
  const introDoneRef = useRef(false)
  const [currentPrompt, setCurrentPrompt] = useState<string | null>(null)
  // Counts questions actually asked (the opener is question 1). `turn` counts
  // saved answers, which lags by one while a reply is being spoken.
  const [questionNumber, setQuestionNumber] = useState(0)

  const stopAutoAdvance = useCallback(() => {
    if (typeof window !== 'undefined' && autoAdvanceTimeoutRef.current !== null) {
      window.clearTimeout(autoAdvanceTimeoutRef.current)
    }
    autoAdvanceTimeoutRef.current = null
  }, [])


  useEffect(() => {
    if (typeof window === 'undefined') {
      setKnownHandles(normalizedHandle ? [normalizedHandle] : [])
      return
    }
    try {
      const raw = window.localStorage.getItem(KNOWN_USER_HANDLES_STORAGE_KEY)
      if (!raw) {
        setKnownHandles(normalizedHandle ? [normalizedHandle] : [])
        return
      }
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        const candidates = (parsed as unknown[]).map((entry) =>
          typeof entry === 'string' ? entry : undefined,
        ) as Array<string | undefined>
        const next = mergeKnownHandles([...candidates, normalizedHandle])
        setKnownHandles(next)
      } else if (normalizedHandle) {
        setKnownHandles([normalizedHandle])
      } else {
        setKnownHandles([])
      }
    } catch {
      if (normalizedHandle) {
        setKnownHandles([normalizedHandle])
      } else {
        setKnownHandles([])
      }
    }
  }, [normalizedHandle])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const controller = new AbortController()
    let cancelled = false

    const loadHandles = async () => {
      try {
        const res = await fetch(`/api/users?limit=${SERVER_HANDLE_LIMIT}`, {
          method: 'GET',
          cache: 'no-store',
          signal: controller.signal,
        })
        if (!res.ok) return
        const data = await res.json().catch(() => null)
        if (cancelled) return
        const handles = extractHandlesFromPayload(data)
        if (!handles.length) return
        setKnownHandles((prev) => {
          const merged = mergeKnownHandles([...handles, ...prev, normalizedHandle])
          try {
            window.localStorage.setItem(KNOWN_USER_HANDLES_STORAGE_KEY, JSON.stringify(merged))
          } catch {}
          return merged
        })
      } catch (error: any) {
        if (error?.name === 'AbortError') return
      }
    }

    loadHandles().catch(() => undefined)

    return () => {
      cancelled = true
      controller.abort()
    }
  }, [normalizedHandle])

  useEffect(() => {
    setHandleInput(displayHandle ?? '')
  }, [displayHandle])

  // Run background maintenance on startup so AI digests are ready before session intros
  useEffect(() => {
    if (maintenanceRanRef.current) return
    maintenanceRanRef.current = true

    fetch('/api/maintenance', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: normalizedHandle }),
    }).catch(() => {})
  }, [normalizedHandle])

  const availableHandles = useMemo(
    () =>
      knownHandles.filter((handle) => {
        const normalized = normalizeHandle(handle)
        if (!normalized) return false
        return normalized !== normalizedHandle
      }),
    [knownHandles, normalizedHandle],
  )

  useEffect(() => {
    if (!isAccountMenuOpen) return
    const handlePointerDown = (event: PointerEvent) => {
      if (!accountSwitcherRef.current) return
      if (!accountSwitcherRef.current.contains(event.target as Node)) {
        closeAccountMenu()
        setHandleInput(displayHandle ?? '')
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        closeAccountMenu()
        setHandleInput(displayHandle ?? '')
      }
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isAccountMenuOpen, closeAccountMenu, displayHandle])

  useEffect(() => {
    if (!isAddingNewUser) return
    if (typeof window === 'undefined') return
    const frame = window.requestAnimationFrame(() => {
      newUserInputRef.current?.focus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [isAddingNewUser])

  useEffect(() => {
    if (!normalizedHandle) return
    rememberHandle(normalizedHandle)
  }, [normalizedHandle, rememberHandle])

  const handleNewUserSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      const normalized = normalizeHandle(handleInput)
      if (!normalized) {
        setNewUserError('Please type a name.')
        return
      }
      rememberHandle(normalized)
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.setItem(ACTIVE_USER_HANDLE_STORAGE_KEY, normalized)
        } catch {}
      }
      setHandleInput(normalized)
      setNewUserError(null)
      router.push(buildScopedPath('/', normalized))
      closeAccountMenu()
    },
    [handleInput, rememberHandle, router, closeAccountMenu],
  )

  const handleKnownSelect = useCallback(
    (value: string) => {
      const normalized = normalizeHandle(value)
      if (!normalized) return
      rememberHandle(normalized)
      setHandleInput(normalized)
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.setItem(ACTIVE_USER_HANDLE_STORAGE_KEY, normalized)
        } catch {}
      }
      closeAccountMenu()
      router.push(buildScopedPath('/', normalized))
    },
    [rememberHandle, router, closeAccountMenu],
  )

  const handleClearSelection = useCallback(() => {
    setHandleInput('')
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.removeItem(ACTIVE_USER_HANDLE_STORAGE_KEY)
      } catch {}
    }
    closeAccountMenu()
    router.push('/')
  }, [router, closeAccountMenu])

  const easternTimeFormatter = useMemo(
    () =>
      typeof Intl !== 'undefined'
        ? new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/New_York',
            dateStyle: 'medium',
            timeStyle: 'short',
          })
        : null,
    [],
  )

  const updateMachineState = useCallback(
    (
      next:
        | 'idle'
        | 'calibrating'
        | 'recording'
        | 'thinking'
        | 'speakingPrep'
        | 'playing'
        | 'readyToContinue'
        | 'doneSuccess',
    ) => {
      useInterviewMachine.setState((prev) => (prev.state === next ? prev : { ...prev, state: next }))
    },
    [],
  )

  useEffect(() => {
    finishRequestedRef.current = finishRequested
  }, [finishRequested])

  useEffect(() => {
    fatalErrorRef.current = fatalError
  }, [fatalError])

  useEffect(() => {
    startupErrorRef.current = startupError
  }, [startupError])

  useEffect(() => {
    if (typeof window === 'undefined') return
    if (normalizedHandle) {
      window.localStorage.setItem(ACTIVE_USER_HANDLE_STORAGE_KEY, normalizedHandle)
    } else {
      window.localStorage.removeItem(ACTIVE_USER_HANDLE_STORAGE_KEY)
    }
  }, [normalizedHandle])

  useEffect(() => {
    if (!normalizedHandle) {
      lastLoggedHandleRef.current = null
      return
    }
    if (lastLoggedHandleRef.current === normalizedHandle) return
    lastLoggedHandleRef.current = normalizedHandle
    pushLog(`Viewing account: /u/${normalizedHandle}`)
  }, [normalizedHandle, pushLog])

  useEffect(() => {
    setStartupError(null)
    setStartupDetails([])
    setFatalError(null)
    setFatalDetails([])
  }, [normalizedHandle])

  const sessionInitGenerationRef = useRef(0)

  const initSession = useCallback(() => {
    if (typeof window === 'undefined') return
    const generation = ++sessionInitGenerationRef.current
    const cancelled = () => generation !== sessionInitGenerationRef.current

    ensureSessionIdOnce(normalizedHandle)
      .then((result) => {
        if (cancelled()) return
        if (!result.id || !result.id.trim().length) {
          const message = 'Session initialization returned an empty identifier.'
          logSessionDiagnostic('error', message, { result })
          pushLog('Session initialization failed: empty identifier returned')
          setStartupError('We could not get things ready. Please try again in a moment.')
          setStartupDetails([
            'The session API returned an empty identifier.',
            'Open Diagnostics and review the failing checks before retrying.',
          ])
          const { state } = getScopedSessionState(normalizedHandle)
          state.inMemorySessionId = null
          clearStoredSessionId(normalizedHandle)
          setSessionId(null)
          return
        }
        setStartupError(null)
        setStartupDetails([])
        setSessionId(result.id)

        if (lastAnnouncedSessionIdRef.current === result.id) return
        lastAnnouncedSessionIdRef.current = result.id

        if (result.source === 'network') {
          pushLog('Session started: ' + result.id)
        } else {
          pushLog('Session resumed: ' + result.id)
        }
      })
      .catch((error) => {
        if (cancelled()) return
        const detail = error instanceof Error ? error.message : 'Unknown error'
        const detailMessage = truncateForLog(detail, 200)
        pushLog('Session initialization failed: ' + detailMessage)
        setStartupError('We could not get things ready. Please try again in a moment.')
        setStartupDetails([`Reason: ${detailMessage}`])
        const { state } = getScopedSessionState(normalizedHandle)
        state.inMemorySessionId = null
        clearStoredSessionId(normalizedHandle)
        setSessionId(null)
      })
  }, [normalizedHandle, pushLog])

  /** Forgets the current session so the next story starts a fresh one. */
  const discardSession = useCallback(() => {
    const { state } = getScopedSessionState(normalizedHandle)
    state.inMemorySessionId = null
    state.sessionStartPromise = null
    clearStoredSessionId(normalizedHandle)
    lastAnnouncedSessionIdRef.current = null
    setSessionId(null)
  }, [normalizedHandle])

  useEffect(() => {
    if (typeof window === 'undefined') return
    // No run-once guard: ensureSessionIdOnce de-duplicates concurrent starts,
    // and a guard combined with this cleanup left React's dev double-mount
    // with a cancelled first run and no second one.

    // A provider error from an earlier visit is kept for /diagnostics, but it is
    // not shown here: greeting someone with "I'm having trouble hearing you"
    // before they have said a word is alarming and not actionable.
    try {
      const raw = window.localStorage.getItem(DIAGNOSTIC_PROVIDER_ERROR_STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as DiagnosticProviderErrorPayload
        if (parsed && typeof parsed === 'object') {
          providerErrorRef.current = parsed
        }
      }
    } catch {}

    initSession()
    return () => {
      sessionInitGenerationRef.current += 1
    }
  }, [initSession])

  useEffect(() => {
    return () => {
      try {
        recorderRef.current?.cancel()
      } catch {}
      recorderRef.current = null
      stopAutoAdvance()
    }
  }, [stopAutoAdvance])

  const playReadySound = useCallback(async () => {
    if (typeof window === 'undefined') return
    try {
      const audio = new Audio('/sounds/bing.wav')
      audio.volume = 0.3
      await audio.play()
    } catch (err) {
      /* Silently fail - audio not critical */
    }
  }, [])

  const playDoneDetectingSound = useCallback(async () => {
    if (typeof window === 'undefined') return
    try {
      const audio = new Audio('/sounds/done.wav')
      audio.volume = 0.3
      await audio.play()
    } catch (err) {
      /* Silently fail - audio not critical */
    }
  }, [])

  const ensureSessionRecorder = useCallback(async () => {
    if (typeof window === 'undefined') return null
    if (!recorderRef.current) {
      recorderRef.current = createSessionRecorder()
    }
    try {
      await recorderRef.current.start()
      return recorderRef.current
    } catch (err) {
      recorderRef.current?.cancel()
      recorderRef.current = null
      throw err
    }
  }, [])

  // Whatever is currently speaking, so "skip ahead" can stop it whichever of
  // the three playback paths is in use.
  const stopActiveSpeechRef = useRef<(() => void) | null>(null)

  const skipSpeech = useCallback(() => {
    try {
      recorderRef.current?.skipPlayback()
    } catch {}
    try {
      stopActiveSpeechRef.current?.()
    } catch {}
    cancelBrowserVoice()
  }, [])

  const playWithAudioElement = useCallback(
    async (
      base64: string,
      mime: string,
      options?: {
        onStart?: () => void
      },
    ) => {
      if (typeof window === 'undefined') return 0
      return await new Promise<number>((resolve) => {
        let settled = false
        const settle = (value: number) => {
          if (settled) return
          settled = true
          stopActiveSpeechRef.current = null
          resolve(value)
        }
        try {
          const audio = new Audio(`data:${mime};base64,${base64}`)
          let started = false
          const ensureStarted = () => {
            if (started) return
            started = true
            try {
              options?.onStart?.()
            } catch {}
          }
          stopActiveSpeechRef.current = () => {
            try {
              audio.pause()
            } catch {}
            settle(Math.round((audio.currentTime || 0) * 1000))
          }
          audio.onended = () => settle(Math.round((audio.duration || 0) * 1000))
          audio.onerror = () => settle(0)
          audio.onplay = ensureStarted
          audio.onplaying = ensureStarted
          const playPromise = audio.play()
          if (playPromise && typeof playPromise.then === 'function') {
            playPromise.then(ensureStarted).catch(() => settle(0))
          } else {
            ensureStarted()
          }
        } catch {
          settle(0)
        }
      })
    },
    [],
  )

  /** Fetches the hosted voice for `text`. Returns null if it is unavailable. */
  const synthesizeSpeech = useCallback(
    async (text: string): Promise<SynthesizedSpeech | null> => {
      if (!text) return null
      try {
        const res = await fetch('/api/tts', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text, speed: 1.22 }),
        })
        if (!res.ok) throw new Error(`tts_http_${res.status}`)
        const data = await res.json()
        if (!data?.audioBase64 || typeof data.audioBase64 !== 'string') throw new Error('tts_invalid')
        return { base64: data.audioBase64, mime: typeof data.mime === 'string' ? data.mime : 'audio/mpeg' }
      } catch (err) {
        pushLog(`Hosted voice unavailable: ${truncateForLog(err instanceof Error ? err.message : String(err), 120)}`)
        return null
      }
    },
    [pushLog],
  )

  /**
   * Says `text` out loud and resolves when it has finished (or been skipped).
   * Never throws: if the hosted voice fails it falls back to the browser's own
   * voice, and the words are always shown on screen as well. A failed voice
   * used to stop the whole interview and discard the answer just given.
   */
  const playAssistantResponse = useCallback(
    async (
      text: string,
      options?: {
        onPlaybackStart?: () => void
        speech?: SynthesizedSpeech | null
      },
    ): Promise<AssistantPlayback> => {
      if (!text) return { base64: null, mime: 'audio/mpeg', durationMs: 0 }
      setCurrentPrompt(text)
      setQuestionNumber((value) => value + 1)
      let playbackStartFired = false
      const firePlaybackStart = () => {
        if (playbackStartFired) return
        playbackStartFired = true
        try {
          options?.onPlaybackStart?.()
        } catch {}
      }
      const speech = options && 'speech' in options ? options.speech ?? null : await synthesizeSpeech(text)
      if (speech) {
        pushLog('Assistant reply ready → playing')
        let durationMs = 0
        const recorder = recorderRef.current
        if (recorder) {
          try {
            // Mark as speaking before awaiting: the promise only resolves when
            // playback ends, so firing afterwards meant "skip ahead" never worked.
            const playback = recorder.playAssistantBase64(speech.base64, speech.mime)
            firePlaybackStart()
            durationMs = (await playback)?.durationMs ?? 0
            return { base64: speech.base64, mime: speech.mime, durationMs }
          } catch {
            pushLog('Recorder playback failed, falling back to direct audio')
            try {
              recorder.skipPlayback()
            } catch {}
          }
        }
        durationMs = await playWithAudioElement(speech.base64, speech.mime, { onStart: firePlaybackStart })
        if (durationMs > 0 || playbackStartFired) {
          return { base64: speech.base64, mime: speech.mime, durationMs }
        }
        pushLog('Audio element playback failed; trying browser voice')
      }
      const spoke = await speakWithBrowserVoice(text, { onStart: firePlaybackStart })
      pushLog(spoke ? 'Spoke with browser voice' : 'No voice available — question shown on screen only')
      return { base64: speech?.base64 ?? null, mime: speech?.mime ?? 'audio/mpeg', durationMs: 0 }
    },
    [playWithAudioElement, pushLog, synthesizeSpeech],
  )

  const requestManualStop = useCallback(() => {
    if (!inTurnRef.current) return
    if (manualStopRef.current) return
    manualStopRef.current = true
    setManualStopRequested(true)
    pushLog('Manual stop requested')
  }, [manualStopRef, pushLog])

  const publishTranscriptSynopsis = useCallback((payload: DiagnosticTranscriptPayload) => {
    if (typeof window === 'undefined') return
    try {
      window.localStorage.setItem(DIAGNOSTIC_TRANSCRIPT_STORAGE_KEY, JSON.stringify(payload))
    } catch {}
  }, [])

  const publishProviderError = useCallback((payload: DiagnosticProviderErrorPayload | null) => {
    if (typeof window === 'undefined') return
    try {
      if (payload) {
        window.localStorage.setItem(DIAGNOSTIC_PROVIDER_ERROR_STORAGE_KEY, JSON.stringify(payload))
      } else {
        window.localStorage.removeItem(DIAGNOSTIC_PROVIDER_ERROR_STORAGE_KEY)
      }
    } catch {}
  }, [])

  /**
   * Stops the conversation and shows one plain sentence plus a Try again
   * button. `retry` says what Try again should do, so it resumes exactly where
   * things went wrong instead of starting over.
   */
  const recordFatal = useCallback(
    (message: string, details: string[] = [], retry: RetryAction = 'resume') => {
      const normalized = details.filter((detail) => typeof detail === 'string' && detail.trim().length)
      retryActionRef.current = retry
      setFatalError(message)
      setFatalDetails(normalized)
      fatalErrorRef.current = message
      stopAutoAdvance()
      finishRequestedRef.current = true
      setFinishRequested(false)
      manualStopRef.current = false
      setManualStopRequested(false)
      inTurnRef.current = false
      updateMachineState('idle')
      pushLog(`[fatal] ${truncateForLog(message, 200)}`)
      normalized.forEach((detail) => pushLog(`[fatal] detail → ${truncateForLog(detail, 200)}`))
    },
    [pushLog, stopAutoAdvance, updateMachineState],
  )

  const sendPersistTask = useCallback(async (job: PersistJob, id: PersistTaskId): Promise<string | null> => {
    let response: Response
    try {
      if (id === 'save-turn') {
        response = await fetch('/api/save-turn', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: job.sessionId,
            turn: job.turnNumber,
            wav: job.b64,
            // The container the browser really recorded — Safari records mp4.
            mime: job.mime,
            duration_ms: job.durationMs,
            reply_text: job.reply,
            transcript: job.transcript,
            provider: 'google',
            assistant_wav: job.assistant.base64 || undefined,
            assistant_mime: job.assistant.mime || undefined,
            assistant_duration_ms: job.assistant.durationMs || 0,
          }),
        })
      } else {
        const role = id === 'session-user' ? 'user' : 'assistant'
        response = await fetch(`/api/session/${job.sessionId}/turn`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ role, text: role === 'user' ? job.transcript || '' : job.reply || '' }),
        })
      }
    } catch (error) {
      return `${id}: request failed — ${truncateForLog(error instanceof Error ? error.message : String(error), 120)}`
    }
    if (response.ok) return null
    const detail = await extractResponseError(response)
    // A retry after a lost response finds the row already written. That is a
    // success, not a reason to stop the storyteller.
    if (id === 'save-turn' && /duplicate key|unique constraint/i.test(detail.message || '')) return null
    return `${id}: HTTP ${detail.status}${detail.message ? ` — ${truncateForLog(detail.message, 160)}` : ''}`
  }, [])

  /**
   * Saves a turn, retrying with backoff. Only the parts that failed are sent
   * again, and the two timeline entries stay in order (the storyteller's words,
   * then the reply). Returns the failures still outstanding, empty on success.
   */
  const runPersistJob = useCallback(
    async (job: PersistJob): Promise<string[]> => {
      let failures: string[] = []
      for (let attempt = 0; attempt < PERSIST_ATTEMPTS && job.remaining.length; attempt += 1) {
        if (attempt > 0) await sleep(1000 * attempt)
        const wantsSaveTurn = job.remaining.includes('save-turn')
        const timeline = job.remaining.filter((id) => id !== 'save-turn')
        const saveTurnPromise = wantsSaveTurn ? sendPersistTask(job, 'save-turn') : Promise.resolve(null)
        const timelinePromise = (async () => {
          for (let i = 0; i < timeline.length; i += 1) {
            const error = await sendPersistTask(job, timeline[i])
            if (error) return { left: timeline.slice(i), error }
          }
          return { left: [] as PersistTaskId[], error: null as string | null }
        })()
        const [saveTurnError, timelineResult] = await Promise.all([saveTurnPromise, timelinePromise])
        failures = [saveTurnError, timelineResult.error].filter((value): value is string => Boolean(value))
        job.remaining = [...(saveTurnError ? (['save-turn'] as PersistTaskId[]) : []), ...timelineResult.left]
        if (failures.length) pushLog(`[turn ${job.turnNumber}] Save attempt ${attempt + 1} failed: ${failures.join(' | ')}`)
      }
      return job.remaining.length ? failures : []
    },
    [pushLog, sendPersistTask],
  )

  const finalizeNow = useCallback(async () => {
    if (!sessionId) return
    // Prevent any auto-advance from firing during or after finalization
    stopAutoAdvance()
    finishRequestedRef.current = true
    setFinishRequested(true)
    setManualStopRequested(false)
    manualStopRef.current = false
    updateMachineState('thinking')
    try {
      // An answer that was heard but not yet saved goes first, so pressing
      // "I'm finished" can never drop the last thing someone said.
      if (pendingPersistRef.current) {
        const failures = await runPersistJob(pendingPersistRef.current)
        if (failures.length) throw new Error(`Unsaved answer: ${failures.join(' | ')}`)
        pendingPersistRef.current = null
      }

      let sessionAudioUrl = sessionAudioUrlRef.current
      let sessionAudioDurationMs = sessionAudioDurationRef.current

      if (!sessionAudioUrl && !pendingRecordingRef.current && recorderRef.current) {
        try {
          const recording = await recorderRef.current.stop()
          recorderRef.current = null
          sessionAudioDurationMs = recording.durationMs
          if (recording.blob.size) pendingRecordingRef.current = recording
        } catch {
          pushLog('Session audio capture failed')
          try {
            recorderRef.current?.cancel()
          } catch {}
          recorderRef.current = null
        }
      }

      // The recording is held in a ref until it uploads, so a retry of a failed
      // finalize uploads the same recording rather than an empty one.
      if (!sessionAudioUrl && pendingRecordingRef.current) {
        const recording = pendingRecordingRef.current
        const saved = await saveSessionRecording({
          sessionId,
          blob: recording.blob,
          mimeType: recording.mimeType || 'audio/webm',
          durationMs: recording.durationMs,
        })
        if (saved.ok) {
          sessionAudioUrl = saved.url
          if (typeof saved.durationMs === 'number') sessionAudioDurationMs = saved.durationMs
          pendingRecordingRef.current = null
          if (saved.via === 'inline') pushLog('Session audio stored via inline fallback')
        } else {
          pushLog(`Failed to store session audio (${saved.reason})`)
        }
      }

      sessionAudioUrlRef.current = sessionAudioUrl
      sessionAudioDurationRef.current = sessionAudioDurationMs

      const { email: preferredEmail, emailsEnabled } = readEmailPreferences(normalizedHandle)
      const trimmedEmail = preferredEmail && preferredEmail.trim().length ? preferredEmail.trim() : undefined
      const emailForSession = emailsEnabled ? trimmedEmail : undefined

      const payload = {
        sessionId,
        sessionAudioUrl: sessionAudioUrl || undefined,
        sessionAudioDurationMs: sessionAudioDurationMs || undefined,
        email: emailForSession,
        emailsEnabled,
      }

      async function inspect(label: string, response: Response | null, options?: { optional?: boolean }) {
        if (!response) {
          pushLog(`${label} failed: no response`)
          return false
        }
        let body: any = null
        try {
          body = await response.clone().json()
          pushLog(`${label}: ${truncateForLog(JSON.stringify(body), 300)}`)
        } catch {
          pushLog(`${label}: status ${response.status}`)
        }
        const payloadError = body && typeof body.error === 'string' ? body.error : null
        const shouldIgnoreMissingSession = options?.optional && payloadError && /session not found/i.test(payloadError)
        if (!response.ok || (body && body.ok === false)) {
          if (shouldIgnoreMissingSession) {
            pushLog(`${label} skipped (stateless runtime)`)
            return true
          }
          pushLog(`${label} not ok (status ${response.status})`)
          return false
        }
        return true
      }

      const legacyRes = await fetch(`/api/finalize-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (!(await inspect('Finalized (blob)', legacyRes))) throw new Error('Finalize failed')

      const memRes = await fetch(`/api/session/${sessionId}/finalize`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clientDurationMs: sessionAudioDurationMs,
          sessionAudioUrl: sessionAudioUrl || undefined,
        }),
      })
      if (!(await inspect('Finalized (mem)', memRes, { optional: true }))) throw new Error('Finalize failed')

      conversationRef.current = []
      pendingRecordingRef.current = null
      toDone()
      // This session is closed. "Start again" must open a new one: reusing it
      // restarted turn numbering at 1 against the same session id, and the
      // (session_id, turn) unique index rejected every turn of the next story.
      discardSession()
    } catch (error) {
      recordFatal(
        'I could not finish saving just now. Your answers are kept — press Try again.',
        [`Reason: ${truncateForLog(error instanceof Error ? error.message : String(error), 200)}`],
        'finalize',
      )
    }
  }, [
    discardSession,
    normalizedHandle,
    pushLog,
    recordFatal,
    runPersistJob,
    sessionId,
    stopAutoAdvance,
    toDone,
    updateMachineState,
  ])

  /** Records a turn as done, then ends the session or listens for the next answer. */
  const completeTurn = useCallback(
    async (turnNumber: number, endAfter: boolean) => {
      turnRef.current = turnNumber
      setTurn(turnNumber)
      inTurnRef.current = false
      pushLog('Finished playing → ready')

      if (finishRequestedRef.current || endAfter) {
        if (!finishRequestedRef.current) {
          finishRequestedRef.current = true
          setFinishRequested(true)
        }
        await finalizeNow()
        return
      }
      updateMachineState('readyToContinue')
      if (fatalErrorRef.current || startupErrorRef.current || typeof window === 'undefined') return
      stopAutoAdvance()
      autoAdvanceTimeoutRef.current = window.setTimeout(() => {
        autoAdvanceTimeoutRef.current = null
        if (!finishRequestedRef.current && !fatalErrorRef.current && !startupErrorRef.current) {
          // Through the ref: calling `runTurnLoop` directly from inside itself
          // re-ran the copy from the first render, with stale state.
          runTurnLoopRef.current().catch(() => {})
        }
      }, 50)
    },
    [finalizeNow, pushLog, stopAutoAdvance, updateMachineState],
  )

  const runTurnLoop = useCallback(async () => {
    if (!sessionId) return
    if (startupErrorRef.current || fatalErrorRef.current) return
    if (inTurnRef.current) return
    stopAutoAdvance()
    inTurnRef.current = true
    manualStopRef.current = false
    setManualStopRequested(false)
    const currentTurnNumber = turnRef.current + 1
    let diagnosticSynopsis: DiagnosticTranscriptPayload | null = null
    try {
      let answer = pendingAnswerRef.current
      if (answer && answer.turnNumber !== currentTurnNumber) answer = null

      if (answer) {
        pushLog(`[turn ${currentTurnNumber}] Sending the saved answer again — no need to repeat it`)
      } else {
        let baselineToUse = baselineRef.current ?? DEFAULT_BASELINE
        // Only calibrate on the first turn; later turns reuse the baseline.
        if (!baselineRef.current) {
          updateMachineState('calibrating')
          pushLog('Calibrating microphone baseline')
          try {
            const measured = clampBaseline(await calibrateRMS(0.5))
            baselineToUse = measured
            baselineRef.current = measured
            pushLog(`Baseline ready: ${measured.toFixed(4)}`)
          } catch {
            baselineToUse = DEFAULT_BASELINE
            pushLog(`Baseline calibration failed. Using default value ${baselineToUse.toFixed(4)}.`)
          }
        }

        updateMachineState('recording')
        pushLog(`Recording started (baseline ${baselineToUse.toFixed(4)})`)
        let rec: Awaited<ReturnType<typeof recordUntilSilence>>
        try {
          const hardStopAt = Date.now() + HARD_TURN_LIMIT_MS
          rec = await recordUntilSilence({
            baseline: baselineToUse,
            minDurationMs: 800,
            maxDurationMs: HARD_TURN_LIMIT_MS,
            silenceMs: TURN_SILENCE_MS,
            graceMs: TURN_SILENCE_GRACE_MS,
            startRatio: 2.4,
            stopRatio: 1.8,
            quietStreak: 6,
            shouldForceStop: () => {
              if (finishRequestedRef.current) return true
              if (manualStopRef.current) return true
              return Date.now() >= hardStopAt
            },
            onAudioLevel: (level: number) => setAudioLevel(Math.min(level, 10)),
          })
        } catch (error) {
          // This used to send a one-byte placeholder to the model as if it were
          // an answer. A microphone that cannot open is something the
          // storyteller can usually fix, so say so.
          recordFatal(
            'I can’t hear the microphone. Please allow microphone access, then press Try again.',
            [`Reason: ${truncateForLog(error instanceof Error ? error.message : String(error), 160)}`],
            'resume',
          )
          return
        }

        const recDuration = rec.durationMs || 0
        const recMeta = { started: Boolean(rec.started), stopReason: rec.stopReason || 'unknown' }
        const manualStopDuringTurn = manualStopRef.current
        if (recDuration < 100 && !recMeta.started) {
          pushLog(`No voice detected (${Math.round(recDuration)}ms) — returning to ready state.`)
          await playDoneDetectingSound()
          publishTranscriptSynopsis({
            text: '',
            turn: currentTurnNumber,
            at: new Date().toISOString(),
            isEmpty: true,
            reason: manualStopDuringTurn ? 'manual_stop' : 'no_voice_detected',
            meta: { ...recMeta, manualStop: manualStopDuringTurn },
            provider: null,
          })
          manualStopRef.current = false
          setManualStopRequested(false)
          inTurnRef.current = false
          if (finishRequestedRef.current) {
            await finalizeNow()
          } else {
            updateMachineState('readyToContinue')
          }
          return
        }
        if (recDuration < 100) {
          pushLog(`Warning: captured very short audio (${Math.round(recDuration)}ms, stop_reason=${recMeta.stopReason}).`)
          diagnosticSynopsis = {
            text: '',
            turn: currentTurnNumber,
            at: new Date().toISOString(),
            isEmpty: true,
            reason: manualStopDuringTurn ? 'manual_stop' : 'short_audio',
            meta: { ...recMeta, manualStop: manualStopDuringTurn },
            provider: null,
          }
        }
        const mime = rec.mimeType || rec.blob?.type || 'audio/webm'
        answer = {
          turnNumber: currentTurnNumber,
          b64: await blobToBase64(rec.blob),
          format: formatFromMimeType(mime),
          mime,
          durationMs: recDuration,
          recMeta,
        }
        // Held until the server has understood it, so a failure can be retried
        // without asking the storyteller to say it all again.
        pendingAnswerRef.current = answer
        manualStopRef.current = false
        setManualStopRequested(false)
        pushLog('Recording stopped → thinking')
        await playDoneDetectingSound()
      }

      updateMachineState('thinking')
      const turnNumber = currentTurnNumber

      let askRes: AskResponse | null = null
      let askResStatus: number | null = null
      let providerErrorForTurn: DiagnosticProviderErrorPayload | null = null
      let askRawSnippet = ''
      try {
        const res = await fetch('/api/ask-audio', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ audio: answer.b64, format: answer.format, sessionId, turn: turnNumber }),
        })
        askResStatus = res.status
        const rawText = await res.text()
        askRawSnippet = rawText ? truncateForLog(rawText, 200) : ''
        if (!res.ok) {
          providerErrorForTurn = {
            status: askResStatus,
            message: res.statusText || 'ask-audio request failed',
            reason: 'ask_audio_http_error',
            snippet: askRawSnippet || undefined,
            at: new Date().toISOString(),
          }
        } else if (rawText && rawText.length) {
          try {
            askRes = JSON.parse(rawText) as AskResponse
          } catch {
            providerErrorForTurn = {
              status: askResStatus,
              message: 'ask-audio returned invalid JSON',
              reason: 'ask_audio_invalid_json',
              snippet: askRawSnippet || undefined,
              at: new Date().toISOString(),
            }
          }
        } else {
          providerErrorForTurn = {
            status: askResStatus,
            message: 'ask-audio returned an empty response',
            reason: 'ask_audio_empty_response',
            at: new Date().toISOString(),
          }
        }
      } catch (err) {
        providerErrorForTurn = {
          status: null,
          message: err instanceof Error ? err.message : 'Request failed',
          reason: 'ask_audio_network_error',
          at: new Date().toISOString(),
        }
      }

      const answerNotUnderstood = (details: string[]) =>
        recordFatal(
          'I didn’t quite catch that. Press Try again — I still have your answer, so there’s no need to repeat it.',
          details,
          'answer',
        )

      if (!askRes) {
        const detailParts: string[] = []
        if (typeof providerErrorForTurn?.status === 'number') detailParts.push(`Status: ${providerErrorForTurn.status}`)
        if (providerErrorForTurn?.message) detailParts.push(`Message: ${truncateForLog(providerErrorForTurn.message, 160)}`)
        if (askRawSnippet) detailParts.push(`Response: ${askRawSnippet}`)
        if (!detailParts.length) detailParts.push('ask-audio returned no usable reply.')
        if (providerErrorForTurn) {
          providerErrorRef.current = { ...providerErrorForTurn, resolved: false }
          publishProviderError(providerErrorRef.current)
          pushLog(
            `[turn ${turnNumber}] Provider error flagged → ${
              providerErrorForTurn.status ? `HTTP ${providerErrorForTurn.status}` : 'request failed'
            } [${providerErrorForTurn.reason || 'unknown'}] ${truncateForLog(providerErrorForTurn.message || '', 160)}`,
          )
        }
        answerNotUnderstood(detailParts)
        return
      }

      const rawReply = typeof askRes.reply === 'string' ? askRes.reply.trim() : ''
      const transcript: string = askRes?.transcript || ''
      const endIntent: boolean = askRes?.end_intent === true
      const askDebug = askRes?.debug
      const providerStatus = typeof askDebug?.providerStatus === 'number' ? askDebug.providerStatus : null
      const providerErrorMessage =
        typeof askDebug?.providerError === 'string' && askDebug.providerError.trim().length
          ? askDebug.providerError.trim()
          : undefined
      if (askDebug?.reason === 'provider_error' || (typeof providerStatus === 'number' && providerStatus >= 400)) {
        providerErrorForTurn = {
          status: providerStatus ?? null,
          message: providerErrorMessage || 'Provider request failed',
          reason: askDebug?.reason || 'provider_error',
          snippet: askDebug?.providerResponseSnippet ? truncateForLog(askDebug.providerResponseSnippet, 200) : undefined,
          at: new Date().toISOString(),
        }
      }
      if (!providerErrorForTurn && askRes.ok === false) {
        providerErrorForTurn = {
          status: providerStatus ?? askResStatus,
          message: providerErrorMessage || 'ask-audio returned an error',
          reason: askDebug?.reason || 'ask_audio_error',
          snippet: askDebug?.providerResponseSnippet ? truncateForLog(askDebug.providerResponseSnippet, 200) : undefined,
          at: new Date().toISOString(),
        }
      }
      if (providerErrorForTurn) {
        providerErrorRef.current = { ...providerErrorForTurn, resolved: false }
        publishProviderError(providerErrorRef.current)
        pushLog(
          `[turn ${turnNumber}] Provider error flagged → ${
            providerErrorForTurn.status ? `HTTP ${providerErrorForTurn.status}` : 'request failed'
          } [${providerErrorForTurn.reason || 'unknown'}] ${truncateForLog(providerErrorForTurn.message, 160)}`,
        )
      } else if (providerErrorRef.current && providerErrorRef.current.resolved !== true) {
        const resolvedPayload: DiagnosticProviderErrorPayload = {
          ...providerErrorRef.current,
          resolved: true,
          resolvedAt: new Date().toISOString(),
        }
        providerErrorRef.current = resolvedPayload
        publishProviderError(resolvedPayload)
      }
      setProviderError(null)

      // A fallback here means the model never heard the answer (no transcript).
      // Moving on would silently drop it from the record, so keep the audio and
      // offer to send it again.
      if (askDebug?.usedFallback) {
        const fallbackDetails: string[] = []
        if (askDebug.reason) fallbackDetails.push(`Reason: ${truncateForLog(askDebug.reason, 160)}`)
        if (askDebug.providerResponseSnippet) {
          fallbackDetails.push(`Provider snippet: ${truncateForLog(askDebug.providerResponseSnippet, 200)}`)
        }
        answerNotUnderstood(fallbackDetails)
        return
      }

      if (!rawReply) {
        answerNotUnderstood(
          askDebug?.providerResponseSnippet
            ? [`Provider snippet: ${truncateForLog(askDebug.providerResponseSnippet, 200)}`]
            : ['The assistant reply was empty.'],
        )
        return
      }

      // Understood: the held recording is no longer needed for a retry.
      pendingAnswerRef.current = null
      const reply = rawReply

      if (askDebug?.memory) {
        const memoryParts: string[] = []
        memoryParts.push(`prior sessions: ${askDebug.memory.hasPriorSessions ? 'yes' : 'no'}`)
        memoryParts.push(`current turns: ${askDebug.memory.hasCurrentConversation ? 'yes' : 'no'}`)
        if (askDebug.memory.highlightDetail) {
          memoryParts.push(`highlight: ${truncateForLog(askDebug.memory.highlightDetail || '', 120)}`)
        }
        pushLog(`[turn ${turnNumber}] Memory snapshot → ${memoryParts.join(' · ')}`)
        const avoidList = formatPreviewList(askDebug.memory.askedQuestionsPreview, 4)
        if (avoidList) pushLog(`[turn ${turnNumber}] Avoid repeating → ${avoidList}`)
      }

      const providerLabel = askDebug?.provider || askRes?.provider || 'assistant'
      const transcriptLog = transcript.trim().length ? truncateForLog(transcript, 200) : ''
      if (transcriptLog) {
        pushLog(`[turn ${turnNumber}] Heard → ${transcriptLog}`)
        publishTranscriptSynopsis({
          text: transcriptLog,
          turn: turnNumber,
          at: new Date().toISOString(),
          isEmpty: false,
          meta: { ...answer.recMeta, manualStop: false },
          provider: providerLabel,
        })
        diagnosticSynopsis = null
      } else {
        pushLog(`[turn ${turnNumber}] Heard → (no transcript captured)`)
        publishTranscriptSynopsis(
          diagnosticSynopsis
            ? { ...diagnosticSynopsis, provider: providerLabel }
            : {
                text: '',
                turn: turnNumber,
                at: new Date().toISOString(),
                isEmpty: true,
                reason: 'no_transcript_returned',
                meta: { ...answer.recMeta, manualStop: false },
                provider: providerLabel,
              },
        )
        diagnosticSynopsis = null
      }
      pushLog(`[turn ${turnNumber}] Reply via ${providerLabel} → ${truncateForLog(reply, 200)}`)

      if (transcript) conversationRef.current.push({ role: 'user', text: transcript })
      conversationRef.current.push({ role: 'assistant', text: reply })

      const completionIntent = detectCompletionIntent(transcript)
      const completionDetected = completionIntent.shouldStop && completionIntent.confidence !== 'low'
      if (completionIntent.shouldStop) {
        const match = completionIntent.matchedPhrases.join(', ')
        pushLog(
          `${completionDetected ? 'Completion intent detected' : 'Low-confidence completion intent ignored'} (${
            completionIntent.confidence
          })${match ? `: ${match}` : ''}`,
        )
      }
      if (endIntent && !completionDetected && !finishRequestedRef.current) {
        pushLog('Provider end intent ignored—no user stop detected')
      }

      // Fetch the voice first so its audio is saved with the turn, then save
      // while it plays. Saving used to wait for playback to finish, so a voice
      // failure — or closing the tab mid-reply — lost an answer that had
      // already been understood.
      updateMachineState('speakingPrep')
      const speech = await synthesizeSpeech(reply)
      const assistantDurationMs = speech ? await measureAudioDurationMs(speech.base64, speech.mime) : 0
      const job: PersistJob = {
        sessionId,
        turnNumber,
        b64: answer.b64,
        mime: answer.mime,
        durationMs: answer.durationMs,
        transcript,
        reply,
        assistant: { base64: speech?.base64 ?? null, mime: speech?.mime ?? 'audio/mpeg', durationMs: assistantDurationMs },
        remaining: ['save-turn', 'session-user', 'session-assistant'],
      }
      pendingPersistRef.current = job
      const persistPromise = runPersistJob(job)

      await playAssistantResponse(reply, {
        speech,
        onPlaybackStart: () => updateMachineState('playing'),
      })

      updateMachineState('thinking')
      const persistFailures = await persistPromise
      if (persistFailures.length) {
        recordFatal(
          'I heard you, but I could not save that answer yet. Press Try again to save it.',
          persistFailures,
          'persist',
        )
        return
      }
      pendingPersistRef.current = null
      await completeTurn(turnNumber, completionDetected)
    } catch (error) {
      if (diagnosticSynopsis) {
        publishTranscriptSynopsis({
          ...diagnosticSynopsis,
          at: new Date().toISOString(),
          reason: diagnosticSynopsis.reason || 'turn_error',
        })
      }
      const reason = error instanceof Error ? error.message : 'Unknown turn error'
      recordFatal('Something went wrong, so I paused. Press Try again to carry on.', [
        `Reason: ${truncateForLog(reason, 160)}`,
      ])
    }
  }, [
    completeTurn,
    finalizeNow,
    manualStopRef,
    playDoneDetectingSound,
    publishProviderError,
    publishTranscriptSynopsis,
    playAssistantResponse,
    pushLog,
    recordFatal,
    runPersistJob,
    sessionId,
    startupErrorRef,
    stopAutoAdvance,
    synthesizeSpeech,
    fatalErrorRef,
    updateMachineState,
  ])
  runTurnLoopRef.current = runTurnLoop

  const startingRef = useRef(false)

  const startSession = useCallback(async () => {
    if (startingRef.current) return
    if (startupErrorRef.current || fatalErrorRef.current) return
    startingRef.current = true
    introDoneRef.current = false
    conversationRef.current = []
    setFinishRequested(false)
    finishRequestedRef.current = false
    setManualStopRequested(false)
    manualStopRef.current = false
    setHasStarted(true)
    updateMachineState('speakingPrep')

    // A fresh session may still be on its way (e.g. right after "Start again").
    let activeSessionId = sessionId
    if (!activeSessionId) {
      try {
        activeSessionId = (await ensureSessionIdOnce(normalizedHandle)).id
        setSessionId(activeSessionId)
      } catch (error) {
        startingRef.current = false
        recordFatal(
          'I could not get ready to talk. Please press Try again.',
          [`Reason: ${truncateForLog(error instanceof Error ? error.message : String(error), 160)}`],
          'intro',
        )
        return
      }
    }

    let introMessage = ''
    try {
      try {
        await ensureSessionRecorder()
      } catch {
        pushLog('Session recorder unavailable; proceeding without combined audio')
      }

      const res = await fetch(`/api/session/${activeSessionId}/intro`, { method: 'POST' })
      const json = (await res.json().catch(() => null)) as IntroResponse | null
      if (!res.ok || !json || typeof json.message !== 'string' || !json.message.trim().length) {
        const snippet = json ? truncateForLog(JSON.stringify(json), 200) : ''
        startingRef.current = false
        recordFatal(
          'I could not think of a first question. Please press Try again.',
          [`Status: ${res.status}`, ...(snippet ? [`Body: ${snippet}`] : [])],
          'intro',
        )
        return
      }
      // The server's fallback opener is curated copy written for exactly this
      // case. It used to be treated as fatal, which defeated its purpose.
      if (json.fallback) {
        pushLog(`[init] Using fallback opener${json.reason ? ` (${truncateForLog(json.reason, 120)})` : ''}`)
      }
      introMessage = json.message.trim()
      const introDebug = json.debug ?? null
      if (introDebug) {
        const parts: string[] = [
          introDebug.hasPriorSessions
            ? `history sessions: ${typeof introDebug.sessionCount === 'number' ? introDebug.sessionCount : 'yes'}`
            : 'history sessions: none yet',
        ]
        const rememberedDetails = formatPreviewList(introDebug.rememberedDetails, 3)
        if (rememberedDetails) parts.push(`details: ${rememberedDetails}`)
        pushLog(`[init] Memory snapshot → ${parts.join(' · ')}`)
      }
    } catch (error) {
      startingRef.current = false
      recordFatal(
        'I could not get ready to talk. Please press Try again.',
        [`Reason: ${truncateForLog(error instanceof Error ? error.message : 'Unknown intro error', 160)}`],
        'intro',
      )
      return
    }

    pushLog(`[init] Intro message (model): ${truncateForLog(introMessage, 220)}`)
    conversationRef.current.push({ role: 'assistant', text: introMessage })
    fetch(`/api/session/${activeSessionId}/turn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'assistant', text: introMessage }),
    }).catch(() => {})

    pushLog('Intro message ready → playing')
    await playAssistantResponse(introMessage, {
      onPlaybackStart: () => updateMachineState('playing'),
    })
    introDoneRef.current = true
    startingRef.current = false

    if (fatalErrorRef.current || startupErrorRef.current || finishRequestedRef.current) return
    updateMachineState('readyToContinue')
    if (typeof window !== 'undefined') {
      stopAutoAdvance()
      autoAdvanceTimeoutRef.current = window.setTimeout(() => {
        autoAdvanceTimeoutRef.current = null
        if (!finishRequestedRef.current && !fatalErrorRef.current && !startupErrorRef.current) {
          runTurnLoopRef.current().catch(() => {})
        }
      }, 700)
    }
  }, [
    ensureSessionRecorder,
    manualStopRef,
    playAssistantResponse,
    pushLog,
    recordFatal,
    normalizedHandle,
    sessionId,
    startupErrorRef,
    stopAutoAdvance,
    fatalErrorRef,
    updateMachineState,
  ])
  const startSessionRef = useRef(startSession)
  startSessionRef.current = startSession

  /**
   * "Try again" on any alert. It used to call the Start-again reset, which
   * cleared none of the errors, so the button did nothing and the big circle
   * stayed disabled until the page was reloaded.
   */
  const handleRetry = useCallback(() => {
    const action: RetryAction = startupErrorRef.current ? 'session' : retryActionRef.current ?? 'resume'
    retryActionRef.current = null
    pushLog(`Retry requested (${action})`)
    setFatalError(null)
    setFatalDetails([])
    fatalErrorRef.current = null
    setStartupError(null)
    setStartupDetails([])
    startupErrorRef.current = null
    setProviderError(null)
    manualStopRef.current = false
    setManualStopRequested(false)
    stopAutoAdvance()

    if (action === 'session') {
      discardSession()
      initSession()
      return
    }
    if (action === 'finalize') {
      finalizeNow().catch(() => {})
      return
    }
    finishRequestedRef.current = false
    setFinishRequested(false)
    if (action === 'intro' || !introDoneRef.current) {
      startingRef.current = false
      startSessionRef.current().catch(() => {})
      return
    }
    if (action === 'persist' && pendingPersistRef.current) {
      const job = pendingPersistRef.current
      inTurnRef.current = true
      updateMachineState('thinking')
      runPersistJob(job)
        .then((failures) => {
          if (failures.length) {
            recordFatal(
              'I heard you, but I could not save that answer yet. Press Try again to save it.',
              failures,
              'persist',
            )
            return
          }
          pendingPersistRef.current = null
          return completeTurn(job.turnNumber, false)
        })
        .catch(() => {})
      return
    }
    // 'answer' re-sends the held recording; 'resume' simply listens again.
    updateMachineState('readyToContinue')
    runTurnLoopRef.current().catch(() => {})
  }, [
    completeTurn,
    discardSession,
    finalizeNow,
    initSession,
    pushLog,
    recordFatal,
    runPersistJob,
    stopAutoAdvance,
    updateMachineState,
  ])

  const requestFinish = useCallback(async () => {
    if (finishRequestedRef.current) return
    setFinishRequested(true)
    pushLog('Finish requested by user')
    if (inTurnRef.current) {
      pushLog('Finishing after the current turn completes')
      requestManualStop()
      return
    }
    await finalizeNow()
  }, [finalizeNow, pushLog, requestManualStop])

  // Note: we intentionally do NOT auto-start the interview. The session only
  // begins when the user taps the hero button (see handleHeroPress). A real
  // user gesture is required for microphone access and audio playback.

  useEffect(() => {
    if (machineState === 'readyToContinue' && hasStarted) {
      playReadySound()
    }
  }, [machineState, hasStarted, playReadySound])

  // Typing detection during voice recording
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      // Only trigger if actively recording
      if (machineState !== 'recording') return

      // Ignore modifier-only keys (Ctrl, Alt, Shift, Cmd, etc)
      const modifierKeys = ['Control', 'Alt', 'Shift', 'Meta', 'AltGraph']
      if (modifierKeys.includes(event.key)) return

      // Don't stop if user is pressing Escape (might be trying to close something)
      if (event.key === 'Escape') return

      // User typed something - stop voice recording gracefully
      pushLog('Typing detected → stopping voice recording')
      requestManualStop()
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', handleKeyDown)
    }

    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', handleKeyDown)
      }
    }
  }, [machineState, requestManualStop, pushLog])


  const handleHeroPress = useCallback(() => {
    if (startupError || fatalError) return
    if (!hasStarted && machineState === 'idle') {
      // Explicit user gesture is required before we can request microphone
      // access and play the intro audio — browsers block autoplay otherwise.
      startSession().catch(() => {})
      return
    }
    if (machineState === 'recording') {
      requestManualStop()
    } else if (machineState === 'playing') {
      skipSpeech()
    }
  }, [fatalError, hasStarted, machineState, requestManualStop, skipSpeech, startSession, startupError])

  const handleStartAgain = useCallback(() => {
    stopAutoAdvance()
    skipSpeech()
    try {
      recorderRef.current?.cancel()
    } catch {}
    recorderRef.current = null
    sessionAudioUrlRef.current = null
    sessionAudioDurationRef.current = 0
    pendingAnswerRef.current = null
    pendingPersistRef.current = null
    pendingRecordingRef.current = null
    retryActionRef.current = null
    conversationRef.current = []
    turnRef.current = 0
    introDoneRef.current = false
    startingRef.current = false
    inTurnRef.current = false
    setCurrentPrompt(null)
    setQuestionNumber(0)
    setHasStarted(false)
    setTurn(0)
    setFinishRequested(false)
    finishRequestedRef.current = false
    manualStopRef.current = false
    setManualStopRequested(false)
    updateMachineState('idle')
    // The finished session was discarded on finalize; open the next one now so
    // it is ready by the time the circle is pressed.
    initSession()
  }, [initSession, skipSpeech, stopAutoAdvance, updateMachineState])

  const handleNameYourself = useCallback(() => {
    setIsAccountMenuOpen(true)
    setIsAddingNewUser(true)
    setNewUserError(null)
    setHandleInput('')
  }, [])

  const visual = STATE_VISUALS[machineState] ?? STATE_VISUALS.idle
  const _isInitialState = !hasStarted && machineState === 'idle'
  const heroBadge = '' // Badge removed — title + description are sufficient
  const heroIcon = finishRequested ? '' : manualStopRequested ? '' : visual.icon
  // Once saved, "All done" — it used to keep saying "Wrapping Up" forever.
  const isWrappingUp = finishRequested && machineState !== 'doneSuccess'
  const heroTitle = isWrappingUp
    ? 'Saving'
    : manualStopRequested
      ? 'One moment'
      : visual.title
  const heroDescription = isWrappingUp
    ? 'Saving your story…'
    : manualStopRequested
      ? 'Finishing what you said…'
      : visual.description
  const heroDisabled = Boolean(startupError || fatalError)
  const heroAriaLabel = machineState === 'doneSuccess'
    ? 'All done. Your story is saved.'
    : isWrappingUp
    ? 'Saving your story'
    : manualStopRequested
      ? 'Stopping the recording'
      : machineState === 'recording'
        ? 'Listening. Tap to finish your turn.'
        : machineState === 'playing'
          ? 'Speaking. Tap to skip ahead.'
          : machineState === 'calibrating'
            ? 'Calibrating the microphone baseline'
            : machineState === 'speakingPrep'
              ? 'Preparing to speak'
              : 'Session status indicator'
  const statusMessage = (() => {
    if (startupError) {
      return 'We could not get things ready. Please try again in a moment.'
    }
    if (fatalError) {
      return 'Something went wrong, so I stopped. Your saved stories are safe.'
    }
    if (!hasStarted) {
      return 'Press the circle when you are ready and I will ask the first question.'
    }
    if (finishRequested) {
      return 'Saving your story…'
    }
    if (manualStopRequested) {
      return 'One moment…'
    }
    switch (machineState) {
      case 'calibrating':
        return 'Getting the microphone ready…'
      case 'recording':
        return 'I am listening. Take your time — press the circle when you have finished talking.'
      case 'thinking':
        return 'Thinking about what you said…'
      case 'speakingPrep':
        return 'Getting ready to answer…'
      case 'playing':
        return 'Speaking now — have a listen.'
      case 'readyToContinue':
        return 'Ready when you are — just start talking.'
      case 'doneSuccess':
        return 'All saved. Press “Start again” whenever you would like to tell another story.'
      default:
        return 'Getting ready…'
    }
  })()

  const showSkipButton =
    !heroDisabled && !finishRequested && machineState === 'recording' && !manualStopRequested && hasStarted
  const statusHint = manualStopRequested
    ? 'One moment — finishing what you said…'
    : showSkipButton
      ? 'Press if you are ready for the next question.'
      : null

  const _providerErrorTimestamp = providerError?.at
    ? (() => {
        const parsed = new Date(providerError.at)
        if (Number.isNaN(parsed.valueOf())) return 'time unknown'
        if (easternTimeFormatter) {
          try {
            return `${easternTimeFormatter.format(parsed)} Eastern Time`
          } catch {
            return parsed.toLocaleString()
          }
        }
        return parsed.toLocaleString()
      })()
    : null
  const _providerErrorStatusLabel = providerError?.status
    ? `HTTP ${providerError.status}`
    : providerError
    ? 'Request failed'
    : null

  // Memoize FloatingVoiceRecorder props to prevent unnecessary re-renders that restart voice
  const floatingRecorderProps = useMemo(() => {
    const buttonClasses = ['hero-button']
    if (isWrappingUp) {
      buttonClasses.push('is-finishing')
    } else if (manualStopRequested) {
      buttonClasses.push('is-stopping')
    } else if (machineState === 'recording') {
      buttonClasses.push('is-recording')
    }
    if (heroDisabled) {
      buttonClasses.push('is-disabled')
    }
    const tone = isWrappingUp
      ? { accent: '#f97316', gradient: 'linear-gradient(135deg, rgba(255, 186, 102, 0.36), rgba(255, 247, 237, 0.88))' }
      : manualStopRequested
        ? { accent: '#ef4444', gradient: 'linear-gradient(135deg, rgba(248, 113, 113, 0.26), rgba(244, 114, 182, 0.22))' }
        : visual.tone
    const styles = {
      '--hero-accent': tone.accent,
      '--hero-gradient': tone.gradient,
    } as CSSProperties
    return {
      sessionId,
      machineState,
      turn,
      hasStarted,
      finishRequested,
      audioLevel,
      providerError,
      startupError,
      startupDetails,
      fatalError,
      fatalDetails,
      handleHeroPress,
      requestFinish,
      requestManualStop,
      heroButtonClasses: buttonClasses,
      heroStyles: styles,
      heroAriaLabel,
      heroIcon,
      heroBadge,
      heroTitle,
      heroDescription,
      heroDisabled,
      statusMessage,
      showSkipButton,
      statusHint,
      diagnosticsHref,
      accountHandle: displayHandle,
      onNameYourself: handleNameYourself,
      onStartAgain: handleStartAgain,
      onRetry: handleRetry,
      currentPrompt,
      questionNumber,
    }
  }, [
    sessionId, machineState, turn, hasStarted, finishRequested, isWrappingUp, audioLevel,
    providerError, startupError, startupDetails, fatalError, fatalDetails,
    handleHeroPress, requestFinish, requestManualStop, manualStopRequested,
    visual, heroAriaLabel, heroIcon, heroBadge, heroTitle, heroDescription,
    heroDisabled, statusMessage, showSkipButton, statusHint, diagnosticsHref,
    displayHandle, handleNameYourself, handleStartAgain, handleRetry, currentPrompt, questionNumber,
  ])

  return (
    <main className="home-main">
      <div className="home-shell">
        {/* The recorder stays mounted while tabs change. It sits in the content
            column on wide screens (it used to float above the whole grid,
            pushing the sidebar below it) and comes first on a phone. */}
        <div className="home-recorder">
          <FloatingVoiceRecorder {...floatingRecorderProps} />
        </div>

        <aside className="home-sidebar">
          <div className="account-switcher" ref={accountSwitcherRef}>
            <button
              type="button"
              className="account-switcher__trigger"
              aria-haspopup="listbox"
              aria-expanded={isAccountMenuOpen}
              onClick={() => {
                if (isAccountMenuOpen) {
                  closeAccountMenu()
                  setHandleInput(displayHandle ?? '')
                } else {
                  setIsAccountMenuOpen(true)
                  setIsAddingNewUser(false)
                  setNewUserError(null)
                  setHandleInput(displayHandle ?? '')
                }
              }}
            >
              <span className="account-switcher__label">Who&apos;s talking</span>
              <span className="account-switcher__value">
                {normalizedHandle ? `@${normalizedHandle}` : 'Guest'}
              </span>
              <span
                className={`account-switcher__chevron${
                  isAccountMenuOpen ? ' account-switcher__chevron--open' : ''
                }`}
                aria-hidden="true"
              />
            </button>
            {isAccountMenuOpen ? (
              <div className="account-switcher__menu" role="menu">
                {normalizedHandle ? (
                  <button
                    type="button"
                    className="account-switcher__option"
                    role="menuitem"
                    onClick={handleClearSelection}
                  >
                    Someone else (guest)
                  </button>
                ) : null}
                {availableHandles.map((handle) => (
                  <button
                    key={handle}
                    type="button"
                    className="account-switcher__option"
                    role="menuitem"
                    onClick={() => handleKnownSelect(handle)}
                  >
                    @{handle}
                  </button>
                ))}
                <button
                  type="button"
                  className="account-switcher__option"
                  role="menuitem"
                  onClick={() => {
                    setIsAddingNewUser((prev) => {
                      const next = !prev
                      if (next) {
                        setHandleInput('')
                      } else {
                        setHandleInput(displayHandle ?? '')
                      }
                      setNewUserError(null)
                      return next
                    })
                  }}
                >
                  Add a new person
                </button>
                {isAddingNewUser ? (
                  <form className="account-switcher__new" onSubmit={handleNewUserSubmit}>
                    <input
                      ref={newUserInputRef}
                      value={handleInput}
                      onChange={(event) => {
                        setHandleInput(event.target.value)
                        if (newUserError) setNewUserError(null)
                      }}
                      placeholder="Your first name"
                      aria-label="Your first name"
                      autoComplete="off"
                      inputMode="text"
                    />
                    {newUserError ? <p className="account-switcher__error">{newUserError}</p> : null}
                    <div className="account-switcher__actions">
                      <button
                        type="button"
                        className="account-switcher__cancel"
                        onClick={() => {
                          setIsAddingNewUser(false)
                          setHandleInput(displayHandle ?? '')
                          setNewUserError(null)
                        }}
                      >
                        Cancel
                      </button>
                      <button type="submit" className="account-switcher__confirm">
                        Open
                      </button>
                    </div>
                  </form>
                ) : null}
              </div>
            ) : null}
          </div>

          <nav className="home-nav" aria-label="Sections">
            <button
              type="button"
              className={`home-nav__button${activeTab === 'chat' ? ' home-nav__button--active' : ''}`}
              onClick={() => setActiveTab('chat')}
              aria-current={activeTab === 'chat' ? 'page' : undefined}
            >
              Talk
            </button>
            <button
              type="button"
              className={`home-nav__button${activeTab === 'history' ? ' home-nav__button--active' : ''}`}
              onClick={() => setActiveTab('history')}
              aria-current={activeTab === 'history' ? 'page' : undefined}
            >
              My stories
            </button>
            <button
              type="button"
              className={`home-nav__button${activeTab === 'settings' ? ' home-nav__button--active' : ''}`}
              onClick={() => setActiveTab('settings')}
              aria-current={activeTab === 'settings' ? 'page' : undefined}
            >
              Settings
            </button>
          </nav>
        </aside>

        <section className="home-content">
          <div className="tab-content">
            {activeTab === 'chat' && (
              <ChatTab normalizedHandle={normalizedHandle} />
            )}
            {activeTab === 'history' && (
              <HistoryTab handle={normalizedHandle} currentSessionId={sessionId} />
            )}
            {activeTab === 'settings' && <SettingsTab handle={normalizedHandle} />}
          </div>

          {/* The services panel named Gemini, Voice and Storage on the home
              screen — meaningless to a storyteller, and alarming when a dot
              turned red. It lives on /diagnostics now. If something is actually
              missing, the recorder says so in plain words instead. */}
        </section>
      </div>
    </main>
  )
}
