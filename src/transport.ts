// Transport layer: chunked audio → transcript → suggestions, over one of two
// backends. The Worker backend (the original) POSTs to the user's personal
// Cloudflare Worker; the direct backend (v0.5.0) talks to Deepgram and the
// LLM itself with keys from phone settings, which is what makes Cue
// installable from the store (see providers.ts). Both share the chunking,
// flush, stats and logging below; only "how to transcribe a chunk" and
// "how to get suggestions" differ.
//
// All communication goes through fetch() — never WebSocket — because the
// Even Hub WebView (at least on iOS) blocks outbound `new WebSocket()`
// during handshake even when the network whitelist permits the host.
// `WS open failed` was the symptom; chunked HTTP POST is the workaround.
//
// Two flows:
//   1. POST /transcribe — plugin buffers ~CHUNK_MS of PCM16 audio, then
//      POSTs the raw buffer. Worker wraps as WAV, calls Deepgram batch,
//      returns { text }. Trade-off vs streaming WS: ~CHUNK_MS latency
//      added, no interim transcripts.
//   2. POST /suggest — same as before; sends transcript context, gets
//      back numbered suggestions list.
//
// Both gated on a SHARED_SECRET bearer the user pasted into phone settings.
// If the user hasn't configured a Worker, transport.ready returns false
// and main.ts falls back to mock-mode suggestions.

import {
  transcribeDirect, suggestDirect, buildSystemPrompt, DEEPGRAM_LISTEN_URL,
  ANTHROPIC_MESSAGES_URL, OPENAI_CHAT_URL, toArrayBuffer, type DirectKeys,
} from './providers'
import type { SpeakerRole } from './audio-role'
import type { RoleSpan } from './attribution'
import { usageOf, type TokenUsage } from './rates'
import type { AnswerDetail } from './detail'
import { parseWords, type TranscribedWord } from './speaker-filter'

export interface TranscriptUtterance {
  speaker: number  // Deepgram-assigned speaker id (0, 1, 2, ...), numbered afresh in every chunk
  text: string
  confidence: number
  // v0.8.0: position inside the chunk, from Deepgram's utterance start/end.
  // Absent when the backend did not return timing (older Worker).
  startMs?: number
  endMs?: number
}

export interface TranscriptEvent {
  type: 'transcript'
  text: string  // joined transcript for the chunk (back-compat)
  isFinal: boolean
  // v0.4.0: per-speaker turns within the chunk. Empty array if Deepgram
  // returned no utterances field (older worker, single-speaker chunk, etc).
  utterances: TranscriptUtterance[]
  // v0.8.0: the Even speaker-role tag of every frame in the chunk, as
  // ms spans, so attribution.ts can say who spoke each utterance.
  roles: RoleSpan[]
  // Per-word timing when the backend returns Deepgram words[] (needed for
  // the HandsFree-style self-word filter in others-only mode).
  words?: TranscribedWord[]
  chunkMs: number
  capturedAt?: number
}

export interface CueTransport {
  ready: boolean
  startMicSession: (onTranscript: (e: TranscriptEvent) => void, onError: (msg: string) => void, diarize?: boolean) => Promise<void>
  sendAudioFrame: (frame: Uint8Array, role?: SpeakerRole) => void
  endMicSession: () => Promise<void>
  requestSuggestions: (params: {
    mode: string
    transcript: string
    customPrompt?: string
    /** v0.4.2: rolling list of recent suggestions; worker adds a "don't repeat these" instruction to the LLM prompt. */
    recentSuggestions?: string[]
    detail?: AnswerDetail
    /** Output cap override (rolling-summary calls use a small cap). */
    maxTokens?: number
  }) => Promise<{ ok: true; suggestions: string[]; usage?: TokenUsage } | { ok: false; error: string }>
  /** Diagnostic stats — used by the UI to show whether audio is flowing. */
  stats: () => { framesReceived: number; bytesReceived: number; chunksFlushed: number; chunksOk: number; lastError: string; audioMs: number; diarizedMs: number }
}

// Per-fetch debug log entry — captured for every /transcribe and /suggest
// call so the phone-side debug panel can show exactly what URL was hit,
// what the worker said, and how long it took. Decoupled via a callback
// so transport.ts stays UI-free.
export interface CueFetchLog {
  ts: number
  url: string
  method: string
  status: number | null    // null = network failure / aborted
  ms: number
  ok: boolean
  error?: string           // user-friendly summary
  bytes?: number           // request body size
}

let logSink: ((entry: CueFetchLog) => void) | null = null
export function setTransportLogger(sink: ((entry: CueFetchLog) => void) | null): void {
  logSink = sink
}

function explainHttp(status: number, body: string): string {
  if (status === 401) return 'Worker rejected bearer token. Check SHARED_SECRET in phone settings matches the value you set on the Worker.'
  if (status === 405) return 'Worker rejected the method. Check the Worker URL and deployment.'
  if (status === 404) return 'Worker URL responded but /transcribe route is missing. Re-deploy worker-template/ to pick up the latest endpoint.'
  if (status === 500) {
    if (body.includes('DEEPGRAM_API_KEY not configured')) {
      return 'Worker is missing DEEPGRAM_API_KEY. Run `npx wrangler secret put DEEPGRAM_API_KEY` in worker-template/.'
    }
    return 'Worker internal error. Check deployment.'
  }
  if (status === 429) return 'Deepgram rate-limited the worker. Slow down or check your Deepgram quota.'
  if (status >= 500) return `Worker upstream error (${status}). Try again.`
  if (status === 0) return 'Network failure (CORS, DNS, or no connectivity).'
  return `Worker HTTP ${status}. Check phone settings.`
}

// Audio chunking — keep low enough that the user feels live, high enough
// that Deepgram batch latency + chunk-boundary inaccuracy stays tolerable.
// 2.5s is the empirical sweet spot for a coaching app where the LLM
// /suggest step debounces at 6s anyway.
const SAMPLE_RATE = 16000
const BYTES_PER_SECOND = SAMPLE_RATE * 2 // 16-bit mono
const BYTES_PER_MS = BYTES_PER_SECOND / 1000
const CHUNK_MS = 2500
const CHUNK_BYTES = Math.round((BYTES_PER_SECOND * CHUNK_MS) / 1000)
const MIN_CHUNK_BYTES = Math.round(BYTES_PER_SECOND * 0.5) // 500ms — below this, skip the call
const MAX_PENDING_BYTES = CHUNK_BYTES * 2

/** What differs between the Worker and direct paths. Errors are returned, not
 *  thrown, so the shared flush treats both identically. */
interface TransportBackend {
  ready: boolean
  /** Shown in the phone debug log; must never include a key. */
  transcribeUrl: string
  /** Reachability check before a session; throws with a user-readable message. */
  probe(): Promise<void>
  transcribe(chunk: Uint8Array, diarize: boolean): Promise<
    | { ok: true; text: string; utterances: TranscriptUtterance[]; words?: TranscribedWord[]; diarized?: boolean }
    | { ok: false; status: number | null; error: string }
  >
  suggest(params: { mode: string; transcript: string; customPrompt?: string; recentSuggestions?: string[]; detail?: AnswerDetail; maxTokens?: number }):
    Promise<{ ok: true; suggestions: string[]; usage?: TokenUsage } | { ok: false; error: string }>
}

// Deepgram reports utterance start/end in seconds from the top of the
// audio it was sent, i.e. of the chunk. Both fields or neither.
export function secondsToMs(start: unknown, end: unknown): { startMs?: number; endMs?: number } {
  if (typeof start !== 'number' || typeof end !== 'number' || !Number.isFinite(start) || !Number.isFinite(end)) return {}
  return { startMs: Math.round(start * 1000), endMs: Math.round(end * 1000) }
}

function workerBackend(workerUrl: string, bearerToken: string): TransportBackend {
  const baseHttp = workerUrl.replace(/\/$/, '')
  return {
    ready: !!workerUrl && !!bearerToken,
    transcribeUrl: `${baseHttp}/transcribe`,
    async probe() {
      // Probe /healthz (unauthenticated) to confirm reachability; the bearer
      // is validated by the first /transcribe POST, which gives a clearer
      // 401 than a failed probe would.
      try {
        const probeCtrl = new AbortController()
        const probeTimer = setTimeout(() => probeCtrl.abort(), 5_000)
        const probe = await fetch(`${baseHttp}/healthz`, { signal: probeCtrl.signal }).finally(() =>
          clearTimeout(probeTimer),
        )
        if (!probe.ok) throw new Error(`worker /healthz returned ${probe.status}`)
      } catch {
        throw new Error('Worker unreachable. Check connection and setup.')
      }
    },
    async transcribe(chunk, diarize) {
      // Body as Blob, not raw ArrayBuffer — WKWebView's fetch handles
      // Blobs more consistently across iOS versions, especially with
      // CORS preflight where some implementations refuse raw binary.
      const body = new Blob([toArrayBuffer(chunk)], { type: 'application/octet-stream' })
      const resp = await fetch(`${baseHttp}/transcribe${diarize ? '' : '?diarize=0'}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bearerToken}` },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      })
      if (!resp.ok) {
        const txt = await resp.text().catch(() => '')
        return { ok: false, status: resp.status, error: explainHttp(resp.status, txt) }
      }
      const json = (await resp.json()) as {
        ok: boolean
        text?: string
        error?: string
        diarized?: boolean
        words?: unknown
        utterances?: Array<{ speaker?: number; text?: string; confidence?: number; start?: number; end?: number }>
      }
      if (!json.ok) return { ok: false, status: resp.status, error: 'Worker transcription failed.' }
      const utterances: TranscriptUtterance[] = (json.utterances ?? [])
        .map(u => ({
          speaker: typeof u.speaker === 'number' ? u.speaker : 0,
          text: (u.text ?? '').trim(),
          confidence: typeof u.confidence === 'number' ? u.confidence : 0,
          ...secondsToMs(u.start, u.end),
        }))
        .filter(u => u.text.length > 0)
      const words = parseWords(json.words)
      return {
        ok: true,
        text: (json.text ?? '').trim(),
        utterances,
        ...(words ? { words } : {}),
        diarized: json.diarized !== false,
      }
    },
    async suggest({ mode, transcript, customPrompt, recentSuggestions, detail, maxTokens }) {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 12_000)
      try {
        const resp = await fetch(`${baseHttp}/suggest`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${bearerToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode, transcript, customPrompt: detail ? buildSystemPrompt({ mode, customPrompt, detail }) : customPrompt?.slice(0, 6000),
            recentSuggestions: recentSuggestions?.slice(-12).map(s => s.slice(0, 240)),
            ...(maxTokens ? { maxTokens } : {}),
          }),
          signal: ctrl.signal,
          redirect: 'error',
        })
        if (!resp.ok) return { ok: false as const, error: `Worker HTTP ${resp.status}` }
        const result = (await resp.json()) as { ok?: boolean; suggestions?: unknown; usage?: TokenUsage }
        if (!result.ok || !Array.isArray(result.suggestions)) return { ok: false as const, error: 'Worker could not suggest a reply.' }
        const suggestions = result.suggestions.filter((s): s is string => typeof s === 'string' && !!s.trim())
        if (!suggestions.length) return { ok: false as const, error: 'Worker returned no answer text.' }
        const u = result.usage
        const usage = u && typeof u.model === 'string' ? usageOf(u.model, u.input, u.output) : undefined
        return { ok: true as const, suggestions, ...(usage ? { usage } : {}) }
      } catch {
        return { ok: false as const, error: 'Worker network failure. Check connection.' }
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

function directBackend(keys: DirectKeys): TransportBackend {
  const ready = !!keys.deepgramKey.trim() && !!keys.llmKey.trim()
  return {
    ready,
    transcribeUrl: DEEPGRAM_LISTEN_URL,
    async probe() {
      // No health endpoint to hit without spending a request; the first chunk
      // surfaces a bad key with a provider-specific message instead.
    },
    async transcribe(chunk, diarize) {
      return transcribeDirect(chunk, keys.deepgramKey.trim(), fetch, AbortSignal.timeout(15_000), diarize)
    },
    async suggest({ mode, transcript, customPrompt, recentSuggestions, detail, maxTokens }) {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 12_000)
      try {
        const r = await suggestDirect({
          provider: keys.llmProvider,
          apiKey: keys.llmKey.trim(),
          systemPrompt: buildSystemPrompt({ mode, customPrompt, recentSuggestions, detail }),
          transcript,
          signal: ctrl.signal,
          ...(maxTokens ? { maxTokens } : {}),
        })
        return r.ok ? r : { ok: false as const, error: r.error }
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

/** Worker path: the user's personal Cloudflare Worker proxies to the providers. */
export function createTransport(workerUrl: string, bearerToken: string): CueTransport {
  return createChunkedTransport(workerBackend(workerUrl, bearerToken), 'Worker not configured')
}

/** Direct path (v0.5.0): keys from phone settings, providers called from the plugin. */
export function createDirectTransport(keys: DirectKeys): CueTransport {
  return createChunkedTransport(directBackend(keys), 'API keys not configured')
}

/** Pick the backend from what the user has configured. Precedence: complete
 *  provider keys win (the distributable path), then a configured Worker, and
 *  otherwise a not-ready transport so main.ts falls back to mock mode. */
export function createBestTransport(cfg: { keys: DirectKeys; workerUrl: string; bearerToken: string }): CueTransport {
  const direct = createDirectTransport(cfg.keys)
  if (direct.ready) return direct
  return createTransport(cfg.workerUrl, cfg.bearerToken)
}

/** URL the debug log shows for the LLM call on each backend. */
export function suggestUrlFor(provider: DirectKeys['llmProvider']): string {
  return provider === 'anthropic' ? ANTHROPIC_MESSAGES_URL : OPENAI_CHAT_URL
}

function createChunkedTransport(backend: TransportBackend, notReadyMessage: string): CueTransport {
  const ready = backend.ready

  let onTranscriptCb: ((e: TranscriptEvent) => void) | null = null
  let onErrorCb: ((msg: string) => void) | null = null
  const pending = new Uint8Array(MAX_PENDING_BYTES)
  let pendingBytes = 0
  let pendingSince = 0
  // Speaker-role tag per stretch of `pending`, in ms from its start.
  // Consecutive same-role frames extend one span, so a 2.5 s chunk is
  // usually one to three entries.
  let pendingSpans: RoleSpan[] = []
  let inFlight: Promise<void> | undefined
  let stopping: Promise<void> | undefined
  let retryAt = 0
  let consecutiveFailures = 0
  let active = false
  // Diagnostic counters — surface via stats() so the UI can show whether
  // audio is flowing (most common silent failure mode: SDK starts mic but
  // never emits audio events to our handler).
  let framesReceived = 0
  let bytesReceived = 0
  let chunksFlushed = 0
  let chunksOk = 0
  let audioMs = 0
  let diarizedMs = 0
  let diarize = true
  let lastError = ''

  function deferTranscription(): void {
    retryAt = Date.now() + Math.min(30_000, 1000 * 2 ** Math.min(5, ++consecutiveFailures))
    pendingBytes = 0
    pendingSpans = []
  }

  // POST one accumulated chunk to the worker. We never block the audio
  // pipeline on a slow request — `inFlight` gates concurrency and any
  // bytes that arrive while a request is in flight just keep accumulating
  // in `pending` for the next flush.
  async function flush(force = false): Promise<void> {
    // `force` lets endMicSession drain the trailing partial chunk
    // even after `active` has been cleared. Without it, the
    // post-session flush is a silent no-op (caught while writing
    // v0.4.0 utterance tests; previously the trailing 5-30s of a
    // session was being dropped on the floor).
    if ((!active && !force) || pendingBytes < MIN_CHUNK_BYTES || Date.now() < retryAt) return
    chunksFlushed += 1
    const chunk = pending.slice(0, pendingBytes)
    const roles = pendingSpans
    const chunkMs = chunk.byteLength / BYTES_PER_MS
    const capturedAt = pendingSince
    audioMs += chunkMs
    if (diarize) diarizedMs += chunkMs
    pendingBytes = 0
    pendingSpans = []
    const url = backend.transcribeUrl
    const startedAt = Date.now()
    try {
      const result = await backend.transcribe(chunk, diarize)
      if (result.ok && !diarize && result.diarized) diarizedMs += chunkMs
      if (!result.ok) {
        if (result.status === 429 || result.status === null || result.status >= 500) deferTranscription()
        lastError = result.status === null
          ? `network: ${result.error.slice(0, 70)}`
          : `HTTP ${result.status} ${result.error.slice(0, 60)}`
        logSink?.({
          ts: startedAt, url, method: 'POST',
          status: result.status, ms: Date.now() - startedAt, ok: false,
          error: result.error, bytes: chunk.byteLength,
        })
        onErrorCb?.(result.status === null
          ? `transcribe network error: ${result.error.slice(0, 80)}`
          : `transcribe HTTP ${result.status}: ${result.error.slice(0, 80)}`)
        return
      }
      chunksOk += 1
      consecutiveFailures = 0
      lastError = '' // success — clear stale error
      logSink?.({
        ts: startedAt, url, method: 'POST',
        status: 200, ms: Date.now() - startedAt, ok: true, bytes: chunk.byteLength,
      })
      if (result.text && onTranscriptCb) {
        onTranscriptCb({
          type: 'transcript',
          text: result.text,
          isFinal: true,
          utterances: result.utterances,
          roles,
          chunkMs,
          capturedAt,
          ...(result.words ? { words: result.words } : {}),
        })
      }
    } catch {
      // Worker fetch can reject on network loss instead of returning an HTTP status.
      deferTranscription()
      lastError = 'network: transcription failed'
      logSink?.({
        ts: startedAt, url, method: 'POST',
        status: null, ms: Date.now() - startedAt, ok: false,
        error: 'Network failure: transcription failed', bytes: chunk.byteLength,
      })
      onErrorCb?.('Transcription network error. Check connection.')
    }
  }

  function scheduleFlush(force = false): Promise<void> {
    if (inFlight) return inFlight
    inFlight = Promise.resolve().then(() => flush(force)).finally(() => { inFlight = undefined })
    return inFlight
  }

  return {
    ready,
    async startMicSession(onTranscript, onError, useDiarization = true) {
      if (!ready) {
        throw new Error(notReadyMessage)
      }
      if (stopping) await stopping
      await backend.probe()
      onTranscriptCb = onTranscript
      onErrorCb = onError
      pendingBytes = 0
      pendingSpans = []
      retryAt = 0
      consecutiveFailures = 0
      framesReceived = bytesReceived = chunksFlushed = chunksOk = audioMs = 0
      lastError = ''
      active = true
      diarize = useDiarization
      diarizedMs = 0
    },
    sendAudioFrame(frame, role = 'unknown') {
      if (!active) return
      framesReceived += 1
      bytesReceived += frame.byteLength
      if (Date.now() < retryAt || !frame.byteLength) return
      const count = Math.min(MAX_PENDING_BYTES - pendingBytes, frame.byteLength)
      if (!count) return
      if (!pendingBytes) pendingSince = performance.now()
      const startMs = pendingBytes / BYTES_PER_MS
      const endMs = startMs + count / BYTES_PER_MS
      const lastSpan = pendingSpans[pendingSpans.length - 1]
      if (lastSpan && lastSpan.role === role) lastSpan.endMs = endMs
      else pendingSpans.push({ startMs, endMs, role })
      // Accumulate. Each incoming frame is small (~10-40ms typically); we
      // append until we hit CHUNK_BYTES, then trigger an async flush.
      pending.set(frame.subarray(0, count), pendingBytes)
      pendingBytes += count
      if (pendingBytes >= CHUNK_BYTES) void scheduleFlush()
    },
    async endMicSession() {
      // Final flush for the trailing partial chunk so a quick utterance
      // ending mid-buffer isn't dropped. `force` is required because the
      // active-flag check would otherwise skip the trailing send (set
      // active=false BEFORE awaiting so no new sendAudioFrame races in).
      if (stopping) return stopping
      stopping = (async () => {
        // The already scheduled flush must be allowed to claim its chunk.
        await inFlight
        await scheduleFlush(true)
      })().finally(() => {
        pendingBytes = 0
        pendingSpans = []
        onTranscriptCb = null
        onErrorCb = null
        stopping = undefined
      })
      active = false
      return stopping
    },
    stats() {
      return { framesReceived, bytesReceived, chunksFlushed, chunksOk, lastError, audioMs, diarizedMs }
    },
    async requestSuggestions({ mode, transcript, customPrompt, recentSuggestions, detail, maxTokens }) {
      if (!ready) return { ok: false as const, error: notReadyMessage }
      return backend.suggest({ mode, transcript, customPrompt, recentSuggestions, detail, maxTokens })
    },
  }
}
