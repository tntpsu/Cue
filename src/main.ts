// Cue — multi-mode conversation coach for Even G2 glasses.
//
// See ~/Documents/Pulse/ROADMAP.md § "Plan: Cue" for the full plan.

import { connectEvenRuntime, type EvenRuntime, type InputSource, type SwipeDir } from './even'
import { summarizeDirections } from './audio-role'
import {
  type AttributionStats,
  attribute,
  confirmedOther,
  emptyAttributionStats,
  summarizeAttribution,
  tallyAttribution,
} from './attribution'
import { CUE_MENU, menuActionFor } from './menu'
import { DEFAULT_MODE, MODES, type Mode, type ModeId, modeById, nextMode } from './modes'
import { nextMockExchange, nextMockProactiveTopics, resetMock } from './mock'
import {
  DEFAULT_IDLE_AUTO_PAUSE_MIN,
  DEFAULT_WEARER_SPEAKER_ID,
  getCustomPrompt,
  getIdleAutoPauseMin,
  getMode,
  getShowDebugOverlay,
  getWearerSpeakerId,
  getDropSelfAudio,
  getAutoWearer,
  getWorkerToken,
  getWorkerUrl,
  hasAgreedToPrivacy,
  setCustomPrompt,
  setIdleAutoPauseMin,
  setMode,
  setPrivacyAgreed,
  appendSessionRecord,
  clearSessionHistory,
  getCalibrating,
  loadSessionHistory,
  setCalibrating,
  setShowDebugOverlay,
  setStorageBridge,
  setWearerSpeakerId,
  setDropSelfAudio,
  setAutoWearer,
  getDirectKeys,
  setDirectKeys,
  setWorkerToken,
  setWorkerUrl,
  clearMetrics, loadMetrics, saveMetrics,
} from './storage'
import { createBestTransport, setTransportLogger, type CueFetchLog, type CueTransport, type TranscriptEvent } from './transport'
import { isAllowedWorker, validateDirectKeys, WORKER_ORIGINS } from './setup'
import { exportMetrics, SessionMetrics } from './metrics'
import { costLimitReached, formatCost, parseCostCap } from './cost-cap'
import { CLASSIFIER_PROMPT, classifierAnswer, isQuestion, questionScore, type QuestionSensitivity } from './questions'
import { ANSWER_DETAIL, displayFrame, displayRows, isAnswerDetail, type AnswerDetail } from './detail'
import { captionSpeakerTag, chooseQuestionText } from './speaker-filter'
import { RollingSummary, buildSuggestionTranscript, SUMMARY_SYSTEM_PROMPT, SUMMARY_MAX_TOKENS, type SpeakerSide } from './summary'
import {
  appendTurn,
  batteryHeaderSuffix,
  DEFAULT_TRIGGER,
  pruneTurns,
  shouldRequestSuggestion,
  trimToSentences,
  wrapWords,
  type ConversationTurn,
} from './utterance'

// simulator-test only — dynamic so production builds drop the fixtures.
type SimHarness = typeof import('./sim-harness')
let sim: SimHarness | null = null
async function loadSimHarness(): Promise<SimHarness | null> {
  if (import.meta.env.MODE !== 'simulator-test') return null
  sim ??= await import('./sim-harness')
  return sim
}

// --- module state ---

let even: EvenRuntime | null = null
let currentMode: ModeId = DEFAULT_MODE
let micOn = false
let agreedToPrivacy = false
let lastTranscript = ''
let suggestions: string[] = []
let proactiveActive = false // true when user just ring-tapped for topics
let mockTimer: number | null = null
// Single tick while mic is on — handles the silence-based suggestion
// trigger, idle auto-pause, battery refresh, and stats-line repaint.
let micTickTimer: number | null = null

const MOCK_TICK_MS = 8_000

// Sliding transcript window we send to the LLM. Char budget is soft —
// trimToSentences may emit slightly less to keep sentence boundaries clean.
const TRANSCRIPT_WINDOW_CHARS = 1500
// How often the mic-tick fires while listening. 1s is fast enough to feel
// reactive on a sentence-final pause, slow enough not to hammer BLE.
const MIC_TICK_MS = 1_000
// Auto-pause after this much idle. Idle = no non-empty transcript chunk.
// 0 disables. Sourced from phone settings on bootstrap; falls back to default.
let idleAutoPauseMs = DEFAULT_IDLE_AUTO_PAUSE_MIN * 60_000

let transport: CueTransport | null = null
let sessionTransport: CueTransport | null = null
let sessionId = 0
let metrics: SessionMetrics | null = null
let displayFailuresAtStart = 0
let micTransition = false
let transcriptRevision = 0
let attemptedRevision = 0
let candidateQuestion = false
let questionText = ''
let lastAudioAt = 0
let audioFramesSeen = 0
let sessionSpeakerLabels = false
let sessionOthersOnly = false
let sessionCostCap: number | null = null
let capReached = false
let isRealMode = false // true when transport.ready (provider keys or Worker configured)
// v0.5.0: provider keys from phone settings. Hydrated at bootstrap; the
// transport is rebuilt from these + the Worker fields whenever either changes.
let directKeys: { deepgramKey: string; llmProvider: 'anthropic' | 'openai'; llmKey: string } = { deepgramKey: '', llmProvider: 'anthropic', llmKey: '' }
function rebuildTransport(workerUrl: string, bearerToken: string): void {
  const url = workerUrl.trim()
  transport = createBestTransport({ keys: directKeys, workerUrl: isAllowedWorker(url) ? url : '', bearerToken: bearerToken.trim() })
  isRealMode = transport.ready
}
let liveTranscript = '' // accumulated final transcripts
let lastSuggestionAt = 0
let suggestionInFlight = false
// Tracking for shouldRequestSuggestion — set on each non-empty transcript chunk.
let lastChunkText = ''
let lastChunkAt = 0
// Tracking for idle auto-pause — set on every non-empty transcript chunk
// AND on mic-on (so the timer doesn't fire instantly on a quiet start).
let lastTranscriptAt = 0
// Cached so renderGlasses doesn't have to await. Refreshed on the mic tick.
let cachedBatteryLevel: number | undefined
// One-shot reason string shown on the idle screen after auto-pause.
// Cleared when the user manually re-engages the mic.
let autoPausedReason = ''

// v0.4.0 settings — hydrated from storage on bootstrap.
let showDebugOverlay = false  // diagnostic stats line on glasses
let dropSelfAudio = false     // v0.6.0: glasses-side wearer frame drop
let wearerSpeakerId = DEFAULT_WEARER_SPEAKER_ID  // -1 = none / no filter
// v0.8.0: who spoke each utterance comes from the Even speaker tag over
// the utterance's span; the picker above is the fallback when the tag
// says nothing (phone mic) or this is off.
let autoWearer = true
let attributionStats: AttributionStats = emptyAttributionStats()

// Live transport health, so a failing session is visible instead of silent.
//
// Per-chunk errors used to go only to console.warn, and the glasses `err:` line
// is gated behind the diagnostic overlay, which is OFF by default. That made
// the most likely real-world failure — a Deepgram quota running out mid
// conversation — indistinguishable from nobody talking: every chunk 429s, the
// last suggestion stays on screen, and the wearer assumes it is just quiet.
//
// One transient blip is not worth alarming about (the next chunk usually
// succeeds), so the banner only appears after CHUNK_FAIL_ALERT_AT consecutive
// failures and clears on the first success.
const CHUNK_FAIL_ALERT_AT = 2
let consecutiveChunkFailures = 0
let transportAlert: string | null = null

/** Compact, glasses-sized label for a transport error. The full sentence from
 *  transport's explainHttp is right for the phone and far too long for a
 *  576px line. */
function shortTransportAlert(msg: string): string {
  const m = /HTTP (\d+)/.exec(msg)
  const status = m ? Number(m[1]) : null
  if (status === 401 || status === 403) return 'key rejected'
  if (status === 429) return 'rate limited'
  if (status === 404 || status === 405) return 'worker URL wrong'
  if (status !== null && status >= 500) return 'worker error'
  if (/network/i.test(msg)) return 'no connection'
  return 'transcribe failing'
}
// v0.4.2: when true, the next non-empty utterance's speaker is anchored
// as wearer + the flag is cleared. Set by phone-side "Calibrate me".
let calibratingNow = false
// Short-lived line on the glasses for menu actions (calibration prompt,
// "got it", why a command did nothing). Cleared by timer.
let glassesNotice = ''
let glassesNoticeTimer: number | undefined
function setGlassesNotice(text: string, ms: number): void {
  glassesNotice = text
  if (glassesNoticeTimer !== undefined) window.clearTimeout(glassesNoticeTimer)
  glassesNoticeTimer = window.setTimeout(() => { glassesNotice = ''; void paint() }, ms)
  void paint()
}

// v0.4.3: session-record bookkeeping — captures mic-on → mic-off as
// one entry in the persisted session-history. Resets on each mic-on.
let sessionStartedAt = 0
let sessionSuggestionCount = 0

// v0.4.0 transcript display: per-speaker rolling buffer. Pure helpers
// in utterance.ts (appendTurn / pruneTurns / speakerLabel) — covered
// by unit tests there.
const conversation: ConversationTurn[] = []
// Me:/Them: labeled context + rolling summary of older turns for the LLM.
const rollingSummary = new RollingSummary()
const MAX_DISPLAYED_TURNS = 4

// Phone-side fetch debug log. Captures every /transcribe + /suggest
// call so we can see exactly what URL / status / error is happening
// when mic-on doesn't produce transcripts. In-memory, capped.
const FETCH_LOG_CAP = 50
const fetchLog: CueFetchLog[] = []
function pushFetchLog(entry: CueFetchLog): void {
  fetchLog.unshift(entry)
  if (fetchLog.length > FETCH_LOG_CAP) fetchLog.length = FETCH_LOG_CAP
  renderFetchLog()
}

function fmtAgo(ts: number): string {
  const sec = Math.round((Date.now() - ts) / 1000)
  if (sec < 60) return `${sec}s ago`
  if (sec < 3600) return `${Math.round(sec / 60)}m ago`
  return `${Math.round(sec / 3600)}h ago`
}

function renderFetchLog(): void {
  if (!fetchLogEl) return
  if (fetchLog.length === 0) {
    fetchLogEl.innerHTML = '<div style="color: #7b7b7b;">No fetches yet. Tap to start a mic session — chunks POST to /transcribe every ~2.5s.</div>'
    return
  }
  fetchLogEl.innerHTML = fetchLog
    .map(e => {
      const statusBadge = e.ok
        ? `<span style="color: #2a2;">${e.status ?? '?'}</span>`
        : `<span style="color: #c00;">${e.status ?? 'NET'}</span>`
      const ms = `${e.ms}ms`
      const bytes = e.bytes !== undefined ? ` ${(e.bytes / 1024).toFixed(1)}KB` : ''
      const err = e.error ? `<div style="color: #c00; margin-top: .15rem;">↳ ${escapeHtml(e.error)}</div>` : ''
      const url = e.url.length > 70 ? `${e.url.slice(0, 67)}…` : e.url
      return `<div style="padding: .35rem 0; border-bottom: 1px solid #f0f0f0;">
        <div style="display: flex; gap: .5rem; align-items: center;">
          <span style="color: #999; min-width: 6em;">${fmtAgo(e.ts)}</span>
          ${statusBadge}
          <span style="color: #555;">${e.method} ${ms}${bytes}</span>
        </div>
        <div style="color: #232323; word-break: break-all;">${escapeHtml(url)}</div>
        ${err}
      </div>`
    })
    .join('')
}

// --- DOM scaffold (phone-side) ---

const root = document.querySelector<HTMLDivElement>('#app')
if (!root) throw new Error('App root missing')

root.innerHTML = `
  <main style="font-family: system-ui; padding: 1rem; max-width: 720px; margin: 0 auto; color: #232323; overflow-x: hidden; overscroll-behavior: contain;">
    <h1 style="margin: 0 0 .25rem 0;">Cue <span style="font-size: .55em; color: #7b7b7b; font-weight: 400;">v${__APP_VERSION__}</span></h1>
    <p style="color: #7b7b7b; margin: 0 0 1rem 0;">Helps you say the right thing.</p>
    <p id="status" style="margin: 0 0 1rem 0;">Connecting…</p>

    <div id="privacy-modal" style="display: none; position: fixed; inset: 0; background: rgba(0,0,0,.6); align-items: center; justify-content: center; z-index: 100;">
      <div style="background: #fff; max-width: 520px; padding: 1.5rem; border-radius: 8px; box-shadow: 0 10px 40px rgba(0,0,0,.3);">
        <h2 style="margin: 0 0 .5rem 0;">Before you start</h2>
        <p>
          Cue records audio from the glasses microphone to suggest responses.
          Audio streams to Deepgram for transcription (with your own API key, or
          via your personal Worker) and is dropped — Cue never stores recordings.
          Transcript text goes to the LLM you chose (Anthropic or OpenAI).
        </p>
        <p style="font-weight: 600;">
          You are responsible for ensuring this is legal where you are.
          Recording someone without their knowledge is illegal in some
          jurisdictions (CA, FL, IL, MD, MA, MT, NH, PA, WA in the US, and
          many countries).
        </p>
        <p>
          The mic is OFF by default and requires explicit opt-in each
          session. The mic indicator stays visible whenever Cue is listening.
        </p>
        <div style="display: flex; gap: .5rem; justify-content: flex-end; margin-top: 1rem;">
          <button id="privacy-decline" type="button" style="padding: .5rem 1rem; cursor: pointer; background: #eee;">No thanks</button>
          <button id="privacy-accept" type="button" style="padding: .5rem 1rem; cursor: pointer; background: #232323; color: #fff;">I understand — continue</button>
        </div>
      </div>
    </div>

    <section>
      <h2 style="font-size: 1.1em; margin: 1rem 0 .5rem 0;">Mode</h2>
      <div id="mode-list" style="display: grid; gap: .5rem; max-width: 520px;"></div>
    </section>

    <section>
      <h2 style="font-size: 1.1em; margin: 1.5rem 0 .5rem 0;">Custom prompt (used when Mode = Custom)</h2>
      <textarea id="custom-prompt" rows="4" style="width: 100%; max-width: 520px; padding: .5rem; box-sizing: border-box; font-family: ui-monospace, monospace; font-size: .9em;" placeholder="You are a... Suggest 2-3 short responses, numbered, no preamble."></textarea>
      <button id="save-custom" type="button" style="margin-top: .35rem; padding: .35rem .7rem; cursor: pointer;">Save custom prompt</button>
    </section>

    <section>
      <h2 style="font-size: 1.1em; margin: 1.5rem 0 .5rem 0;">Your API keys</h2>
      <p style="color: #7b7b7b; font-size: .9em; max-width: 520px;">
        Cue sends audio to Deepgram for transcription and the transcript to the
        LLM you pick, using keys you paste here. Keys stay on this phone and go
        only to those providers; you pay them for usage. Get keys at
        console.deepgram.com and console.anthropic.com or platform.openai.com.
        Test and save sends a short silent sample and canned text (provider charges may apply).
        Leave both fields empty to use the Worker below or try demo mode.
      </p>
      <div style="display: grid; gap: .25rem; max-width: 520px;">
        <label>LLM provider
          <select id="llm-provider" style="padding: .35rem; margin-left: .5rem; max-width: 100%; box-sizing: border-box;">
            <option value="anthropic">Anthropic (Claude)</option>
            <option value="openai">OpenAI</option>
          </select>
        </label>
        <label>LLM API key <input id="llm-key" type="password" autocomplete="off" placeholder="sk-ant-... or sk-..." style="padding: .35rem; width: 100%; box-sizing: border-box; font-family: monospace;" /></label>
        <label>Deepgram API key <input id="deepgram-key" type="password" autocomplete="off" placeholder="40-character key" style="padding: .35rem; width: 100%; box-sizing: border-box; font-family: monospace;" /></label>
        <button id="save-keys" type="button" style="margin-top: .25rem; padding: .35rem .7rem; cursor: pointer; max-width: 200px;">Test and save keys</button>
        <p id="keys-status" role="status" style="color: #2a2; font-size: .85em; min-height: 1.2em;"></p>
      </div>
    </section>

    <section>
      <h2 style="font-size: 1.1em; margin: 1.5rem 0 .5rem 0;">Advanced: personal Worker</h2>
      <p style="color: #7b7b7b; font-size: .9em; max-width: 520px;">
        Instead of pasting provider keys, you can route audio through your own
        Cloudflare Worker that holds them (see worker-template/). Only used when
        the keys above are not both set. This build permits only ${WORKER_ORIGINS.join(', ')}.
      </p>
      <div style="display: grid; gap: .25rem; max-width: 520px;">
        <label>Worker URL <input id="worker-url" type="url" placeholder="${WORKER_ORIGINS[0] ?? ''}" style="padding: .35rem; width: 100%; box-sizing: border-box;" /></label>
        <label>Bearer token <input id="worker-token" type="password" placeholder="(SHARED_SECRET from Worker)" style="padding: .35rem; width: 100%; box-sizing: border-box; font-family: monospace;" /></label>
        <button id="save-worker" type="button" style="margin-top: .25rem; padding: .35rem .7rem; cursor: pointer; max-width: 200px;">Save Worker config</button>
        <p id="worker-status" style="color: #2a2; font-size: .85em; min-height: 1.2em;"></p>
      </div>
    </section>

    <section>
      <h2 style="font-size: 1.1em; margin: 1.5rem 0 .5rem 0;">Behavior</h2>
      <div style="display: grid; gap: .5rem; max-width: 520px;">
        <label>Auto-pause after idle (minutes; 0 disables) <input id="idle-auto-pause-min" type="number" min="0" step="1" style="padding: .35rem; width: 6em; box-sizing: border-box;" /></label>
        <button id="save-idle" type="button" style="padding: .35rem .7rem; cursor: pointer; max-width: 200px;">Save</button>
        <p id="idle-status" style="color: #2a2; font-size: .85em; min-height: 1.2em; margin: 0;"></p>

        <hr style="border: 0; border-top: 1px solid #eee; margin: .5rem 0;" />

        <label style="display: flex; align-items: center; gap: .5rem; cursor: pointer;">
          <input id="show-debug-overlay" type="checkbox" />
          Show diagnostic overlay on glasses (audio frames / chunks / errors)
        </label>
        <p style="color: #7b7b7b; font-size: .85em; margin: 0;">Off by default. Turn on when something isn't working and you want to see what's happening on-glasses.</p>

        <hr style="border: 0; border-top: 1px solid #eee; margin: .5rem 0;" />

        <label style="display: flex; align-items: center; gap: .5rem; cursor: pointer;">
          <input id="auto-wearer" type="checkbox" />
          Spot my voice with the glasses' speaker tag (recommended)
        </label>
        <p style="color: #7b7b7b; font-size: .85em; margin: 0;">On by default. The Even app tags each audio frame as you or someone else; Cue lines that up with what Deepgram heard, so your lines show as "(you)" and stay out of the suggestion prompt without any setup. Utterances the tag cannot place fall back to the picker below. The diagnostic overlay's "who" line counts each verdict.</p>

        <label>Which speaker is you? (fallback)
          <select id="wearer-speaker-id" style="padding: .35rem; margin-left: .5rem; max-width: 100%; box-sizing: border-box;">
            <option value="-1">None / auto-detect (don't filter)</option>
            <option value="0">S1 is me</option>
            <option value="1">S2 is me</option>
            <option value="2">S3 is me</option>
            <option value="3">S4 is me</option>
          </select>
        </label>
        <p style="color: #7b7b7b; font-size: .85em; margin: 0;">A rough fallback when labels are on and the G2 tag is absent. Labels can reset between audio chunks. Confirmed-other mode never trusts this picker.</p>
        <p id="wearer-status" style="color: #2a2; font-size: .85em; min-height: 1.2em; margin: 0;"></p>

        <button id="calibrate-me" type="button" style="padding: .35rem .7rem; cursor: pointer; max-width: 220px; margin-top: .25rem;">Calibrate me (one-tap)</button>
        <p style="color: #7b7b7b; font-size: .85em; margin: 0;">Tap, put on glasses, say "this is me" — the next utterance Deepgram detects becomes your speaker ID. Replaces the dropdown above.</p>
        <p id="calibrate-status" style="color: #2a2; font-size: .85em; min-height: 1.2em; margin: 0;"></p>

        <hr style="border: 0; border-top: 1px solid #eee; margin: .5rem 0;" />

        <label style="display: flex; align-items: center; gap: .5rem; cursor: pointer;">
          <input id="drop-self-audio" type="checkbox" />
          Skip my own voice at the glasses (experimental)
        </label>
        <p style="color: #7b7b7b; font-size: .85em; margin: 0;">The Even app tags each audio frame as you or someone else from the glasses' direction sensor. When on, frames tagged as you are never sent for transcription, so your lines vanish from the transcript and the speaker picker above becomes a fallback. Off by default: if the tag is wrong, the other person goes missing instead. Check the diagnostic overlay's role counts before trusting it.</p>
      </div>
    </section>

    <section style="margin-top: 2rem;">
      <details>
        <summary style="cursor: pointer; color: #232323;">Past sessions (review your conversations)</summary>
        <p style="color: #7b7b7b; margin: .5rem 0; font-size: .85em; max-width: 520px;">
          Last 50 mic sessions. Stored locally on this device (Even Hub's
          per-app storage) — never sent to any server beyond what the live
          /transcribe + /suggest calls already do.
        </p>
        <div style="display: flex; gap: .5rem; margin-bottom: .5rem;">
          <button id="session-history-clear" type="button" style="padding: .35rem .7rem; cursor: pointer; background: #eee;">Clear all</button>
          <button id="session-history-refresh" type="button" style="padding: .35rem .7rem; cursor: pointer; background: #eee;">Refresh</button>
        </div>
        <div id="session-history" style="max-width: 720px; max-height: 360px; overflow-y: auto; font-size: .85em; border: 1px solid #ddd; padding: .5rem;"></div>
      </details>
    </section>

    <section style="margin-top: 2rem;">
      <details>
        <summary style="cursor: pointer; color: #232323;">Recent fetches (debug)</summary>
        <p style="color: #7b7b7b; margin: .5rem 0; font-size: .85em; max-width: 520px;">
          Last 50 transcription and suggestion calls (to the providers, or your Worker) with status, latency,
          and any error message. Use this to figure out why mic-on isn't producing
          transcripts — 405 = wrong/old worker URL, 401 = bearer mismatch,
          500 with "DEEPGRAM_API_KEY" = worker secret missing.
        </p>
        <div style="display: flex; gap: .5rem; margin-bottom: .5rem;">
          <button id="fetch-log-clear" type="button" style="padding: .35rem .7rem; cursor: pointer; background: #eee;">Clear</button>
          <button id="fetch-log-refresh" type="button" style="padding: .35rem .7rem; cursor: pointer; background: #eee;">Refresh</button>
        </div>
        <div id="fetch-log" style="max-width: 720px; max-height: 320px; overflow-y: auto; font-family: ui-monospace, monospace; font-size: .8em; border: 1px solid #ddd; padding: .5rem;"></div>
      </details>
    </section>

    <section style="margin-top: 2rem; color: #7b7b7b; font-size: .85em;">
      <h3 style="font-size: 1em; margin: 0 0 .5rem 0;">How to use</h3>
      <ol style="padding-left: 1.25rem; line-height: 1.5;">
        <li>Pick a mode from the list above.</li>
        <li>Put on the glasses and open Cue from the Even Hub launcher.</li>
        <li>Tap glasses to toggle mic on/off (privacy escape: glasses double-tap or remove glasses).</li>
        <li>v0.1.0 produces mock suggestions on a timer so you can try the flow. Real STT + LLM lands in v0.2+.</li>
      </ol>
    </section>
  </main>
`

const status = document.querySelector<HTMLParagraphElement>('#status')!
const modeList = document.querySelector<HTMLDivElement>('#mode-list')!
const customPromptInput = document.querySelector<HTMLTextAreaElement>('#custom-prompt')!
const saveCustomBtn = document.querySelector<HTMLButtonElement>('#save-custom')!
const workerUrlInput = document.querySelector<HTMLInputElement>('#worker-url')!
const llmProviderSelect = document.querySelector<HTMLSelectElement>('#llm-provider')!
const llmKeyInput = document.querySelector<HTMLInputElement>('#llm-key')!
const deepgramKeyInput = document.querySelector<HTMLInputElement>('#deepgram-key')!
const saveKeysBtn = document.querySelector<HTMLButtonElement>('#save-keys')!
const keysStatus = document.querySelector<HTMLParagraphElement>('#keys-status')!
const workerTokenInput = document.querySelector<HTMLInputElement>('#worker-token')!
const saveWorkerBtn = document.querySelector<HTMLButtonElement>('#save-worker')!
const workerStatus = document.querySelector<HTMLParagraphElement>('#worker-status')!
const privacyModal = document.querySelector<HTMLDivElement>('#privacy-modal')!
const privacyAccept = document.querySelector<HTMLButtonElement>('#privacy-accept')!
const privacyDecline = document.querySelector<HTMLButtonElement>('#privacy-decline')!
const idleAutoPauseInput = document.querySelector<HTMLInputElement>('#idle-auto-pause-min')!
const saveIdleBtn = document.querySelector<HTMLButtonElement>('#save-idle')!
const idleStatus = document.querySelector<HTMLParagraphElement>('#idle-status')!
const showDebugOverlayInput = document.querySelector<HTMLInputElement>('#show-debug-overlay')!
const wearerSpeakerSelect = document.querySelector<HTMLSelectElement>('#wearer-speaker-id')!
const wearerStatus = document.querySelector<HTMLParagraphElement>('#wearer-status')!
const calibrateBtn = document.querySelector<HTMLButtonElement>('#calibrate-me')!
const calibrateStatus = document.querySelector<HTMLParagraphElement>('#calibrate-status')!
const dropSelfAudioInput = document.querySelector<HTMLInputElement>('#drop-self-audio')!
const autoWearerInput = document.querySelector<HTMLInputElement>('#auto-wearer')!

autoWearerInput.addEventListener('change', async () => {
  autoWearer = autoWearerInput.checked
  await setAutoWearer(autoWearer)
})

dropSelfAudioInput.addEventListener('change', async () => {
  dropSelfAudio = dropSelfAudioInput.checked
  await setDropSelfAudio(dropSelfAudio)
})

let calibrateStatusTimer: number | undefined
function showCalibrateStatus(text: string, color: string, ms: number): void {
  if (calibrateStatusTimer !== undefined) window.clearTimeout(calibrateStatusTimer)
  calibrateStatus.style.color = color
  calibrateStatus.textContent = text
  calibrateStatusTimer = window.setTimeout(() => { calibrateStatus.textContent = '' }, ms)
}

// Why calibration cannot anchor anything right now, or null if it can.
// onTranscript only anchors when sessionSpeakerLabels && !sessionOthersOnly,
// and those are snapshotted from the checkboxes at mic-on. While idle, the
// checkboxes are what the next session will use.
function calibrationBlockedReason(): 'others-only' | 'labels-off' | null {
  const labels = micOn ? sessionSpeakerLabels : speakerLabels.checked
  const others = micOn ? sessionOthersOnly : othersOnly.checked
  if (others) return 'others-only'
  if (!labels) return 'labels-off'
  return null
}

async function beginCalibration(): Promise<void> {
  const blocked = calibrationBlockedReason()
  if (blocked) {
    // Never arm a timer that cannot save anything; say why instead.
    calibratingNow = false
    await setCalibrating(false)
    if (blocked === 'others-only') {
      showCalibrateStatus("Calibrate me isn't used in confirmed-other mode (uses G2 speaker tag).", '#c60', 12_000)
      setGlassesNotice('Calibrate n/a: confirmed-other uses G2 tag', 8_000)
    } else {
      showCalibrateStatus(micOn
        ? 'Deepgram speaker labels were off when the mic started. Turn on Deepgram speaker labels, then restart the mic before calibrating.'
        : 'Turn on Deepgram speaker labels before calibrating.', '#c60', 12_000)
      setGlassesNotice(micOn ? 'Calibrate: turn on Deepgram labels, restart mic' : 'Calibrate: turn on Deepgram speaker labels', 8_000)
    }
    return
  }
  await setCalibrating(true)
  calibratingNow = true
  showCalibrateStatus('Listening for your voice — say "this is me" within ~10s.', '#2a2', 12_000)
  setGlassesNotice(micOn ? 'Calibrating: say "this is me"' : 'Calibrating: tap for mic, say "this is me"', 12_000)
}

calibrateBtn.addEventListener('click', async () => {
  await beginCalibration()
})

showDebugOverlayInput.addEventListener('change', async () => {
  showDebugOverlay = showDebugOverlayInput.checked
  await setShowDebugOverlay(showDebugOverlay)
  void paint()
})

wearerSpeakerSelect.addEventListener('change', async () => {
  const id = Number.parseInt(wearerSpeakerSelect.value, 10)
  wearerSpeakerId = Number.isFinite(id) ? id : DEFAULT_WEARER_SPEAKER_ID
  await setWearerSpeakerId(wearerSpeakerId)
  wearerStatus.style.color = '#2a2'
  wearerStatus.textContent = wearerSpeakerId < 0
    ? 'Auto-detect: no filter applied; suggestions consider all speech.'
    : `S${wearerSpeakerId + 1} = you when the fallback is used.`
  window.setTimeout(() => { wearerStatus.textContent = '' }, 5000)
  void paint()
})

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

function renderModeList(): void {
  modeList.innerHTML = MODES.map(
    m => `
    <label style="display: flex; gap: .75rem; align-items: flex-start; padding: .6rem .75rem; background: ${m.id === currentMode ? '#fef991' : '#eee'}; border-radius: 4px; cursor: pointer;">
      <input type="radio" name="mode" value="${m.id}" ${m.id === currentMode ? 'checked' : ''} style="margin-top: .2rem;" />
      <div style="flex: 1;">
        <div><span style="margin-right: .5rem;">${m.glyph}</span><strong>${escapeHtml(m.label)}</strong></div>
        <div style="color: #555; font-size: .85em; margin-top: .15rem;">${escapeHtml(m.description)}</div>
      </div>
    </label>
  `,
  ).join('')
  modeList.querySelectorAll<HTMLInputElement>('input[name="mode"]').forEach(input => {
    input.addEventListener('change', async () => {
      currentMode = input.value as ModeId
      await setMode(currentMode)
      renderModeList()
      await paint()
    })
  })
}

// --- glasses display ---

function trunc(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s
}

// Width budget per line on the 576-px greyscale display, derived from the
// existing trunc-to-38 the v0.2 build used. Two lines per suggestion is the
// sweet spot — enough room to land a question without dropping context.
const LINE_WIDTH = 38
const SUGGESTION_MAX_LINES = 2

// Per-mode prefix glyph for suggestions — gives the user a visual cue of
// which coach they're hearing without re-reading the header. Numbers stay
// for accessibility ordering.
const MODE_BULLET: Record<ModeId, string> = {
  date: '★',
  'argue-calm': '◇',
  'sales-close': '▶',
  sting: '▲',
  listen: '●',
  interview: '▣',
  trivia: '◈',
  custom: '◆',
}

function emphasizeFirstWord(s: string): string {
  // Cheap proxy for "imperative-verb emphasis": uppercase the first word.
  // The LLM's suggestion templates put the action verb first in every
  // mode prompt, so this lands the eye on the right word without any
  // English-NLP gymnastics.
  const m = /^(\S+)(\s.*)?$/.exec(s.trim())
  if (!m) return s
  const [, first, rest] = m
  return `${first!.toUpperCase()}${rest ?? ''}`
}

function renderGlasses(): string {
  const mode: Mode = modeById(currentMode)
  const micGlyph = micOn ? '●' : '○'
  const battery = batteryHeaderSuffix(cachedBatteryLevel)
  // Header is fixed-width-ish: mode label left, mic state center, battery right.
  const header = `${mode.glyph} ${mode.label.toUpperCase()}  ${micGlyph} ${micOn ? 'LIVE' : 'mic off'}${battery ? `  ${battery}` : ''}`
  if (!agreedToPrivacy) {
    return [
      header,
      '',
      'Cue needs your consent before',
      'turning on the mic. Open Cue',
      'on your phone first to review',
      'and accept the privacy notice.',
    ].join('\n')
  }
  if (!micOn) {
    const idleLines: string[] = [
      header,
      '',
      `Mode: ${mode.label}`,
      mode.description.length > 64 ? trunc(mode.description, 64) : mode.description,
      '',
    ]
    if (autoPausedReason) {
      idleLines.push(autoPausedReason)
      idleLines.push('')
    }
    if (glassesNotice) {
      idleLines.push(glassesNotice)
      idleLines.push('')
    }
    idleLines.push(isRealMode ? '◎ live ready' : '◌ demo: add keys on phone')
    idleLines.push('[tap] start mic  [hold] menu')
    idleLines.push('[2x] cycle mode')
    return idleLines.join('\n')
  }
  // Live view.
  const lines: string[] = [header, '']
  const cost = renderSessionCost()
  if (cost) lines.push(cost)
  if (transportAlert) lines.push(`ERR ${transportAlert}`)
  if (glassesNotice) lines.push(glassesNotice)
  // Rolling conversation: short [S1]/[S2] tags when labels are on (chunk-
  // local; new turn on speaker change so mid-line switches stay readable).
  // Wearer's turns marked "(you)" when attributed.
  pruneTurns(conversation, Date.now())
  const recent = conversation.slice(-MAX_DISPLAYED_TURNS)
  if (recent.length > 0) {
    for (const turn of recent) {
      const label = turn.label === undefined ? null : turn.label
      const prefix = label ? `[${label}${turn.wearer ? ' (you)' : ''}] ` : turn.wearer ? '[ME] ' : ''
      lines.push(trunc(prefix + turn.text, 76))
    }
  } else if (lastTranscript) {
    // Mock mode + early frames before any conversation turn lands.
    lines.push(trunc(lastTranscript, 100))
  } else {
    lines.push(proactiveActive ? 'Fresh topics:' : 'Listening…')
  }
  // Diagnostic stats — gated on showDebugOverlay. Default OFF; toggle
  // on via phone-side "Show diagnostic overlay on glasses." Same info
  // as before: audio frames flowing, chunk success rate, last error.
  if (!answerDetail && showDebugOverlay && isRealMode && transport) {
    const s = transport.stats()
    lines.push(`audio frames=${s.framesReceived} chunks=${s.chunksFlushed}/${s.chunksOk}ok`)
    if (even) {
      const a = even.getAudioStats()
      lines.push(`mic=${even.getMicSource() ?? 'none'} self=${a.self} other=${a.other} unk=${a.unknown} dropped=${a.dropped}`)
      lines.push(`dir ${summarizeDirections(even.getDirectionStats())}`)
      lines.push(`who ${summarizeAttribution(attributionStats)}`)
    }
    if (s.lastError) {
      lines.push(`err: ${s.lastError}`)
    }
  }
  if (answerDetail) {
    const fixed = lines.filter(Boolean).slice(0, 3)
    const answers = suggestions.length ? suggestions.join(' ') : '(waiting for an answer)'
    return [...fixed, ...displayRows(answers, ANSWER_DETAIL[answerDetail].rows), '[tap] toggle mic'].join('\n')
  }
  lines.push('')
  lines.push('—'.repeat(20))
  if (suggestions.length > 0) {
    const bullet = MODE_BULLET[currentMode] ?? '·'
    suggestions.slice(0, 3).forEach((s, i) => {
      const label = mode.emphasizeFirstWord ? emphasizeFirstWord(s) : s.trim()
      const prefix = `${i + 1}.${bullet} `
      const wrapped = wrapWords(label, LINE_WIDTH - prefix.length, SUGGESTION_MAX_LINES)
      wrapped.forEach((ln, j) => {
        lines.push(j === 0 ? `${prefix}${ln}` : `${' '.repeat(prefix.length)}${ln}`)
      })
    })
  } else {
    lines.push('(suggestions appear here)')
  }
  lines.push('')
  lines.push(mode.proactiveSupported ? '[ring 2x] topics  [tap] mic' : '[tap] toggle mic')
  return lines.join('\n')
}

async function paint(force = false, onAck?: () => void): Promise<void> {
  if (!even) return
  const tag = !agreedToPrivacy ? 'gate' : !micOn ? 'idle' : proactiveActive ? 'proactive' : 'live'
  // eslint-disable-next-line no-console
  console.log(`[cue:state] mode=${currentMode} mic=${micOn ? 'on' : 'off'} stage=${tag} suggestions=${suggestions.length}`)
  const raw = renderGlasses()
  const framed = answerDetail ? displayFrame(raw.split('\n')) : raw
  // simulator-test: log the exact payload handed to the serializing bridge wrapper
  sim?.logSimDisplay(framed)
  void even.render(framed, force, onAck).catch(() => {
    status.textContent = 'Display unavailable. Reopen Cue if it does not recover.'
  })
}

function updateBillingStats(active: CueTransport | null, session: SessionMetrics): void {
  const stats = active?.stats()
  session.audioMinutes = (stats?.audioMs ?? 0) / 60_000
  session.diarizedMinutes = (stats?.diarizedMs ?? 0) / 60_000
  session.sttRequests = stats?.chunksFlushed ?? 0
  session.sttFailures = session.sttRequests - (stats?.chunksOk ?? 0)
}

function renderSessionCost(): string | undefined {
  if (!sessionTransport || !metrics) return
  updateBillingStats(sessionTransport, metrics)
  const usd = metrics.estimatedUsd()
  const amount = formatCost(usd, metrics.estimateIncomplete())
  capReached ||= costLimitReached(usd, sessionCostCap)
  const label = capReached ? `Cost cap reached: ${amount}` : `Cost: ${amount}`
  if (metricsCostLive.textContent !== label) metricsCostLive.textContent = label
  return label
}

// --- mock-mode driver ---

function startMockTimer(): void {
  stopMockTimer()
  // Fire one immediately so the user sees something on tap-to-start.
  void runMockTick()
  mockTimer = window.setInterval(() => void runMockTick(), MOCK_TICK_MS)
}

function stopMockTimer(): void {
  if (mockTimer !== null) {
    window.clearInterval(mockTimer)
    mockTimer = null
  }
}

async function runMockTick(): Promise<void> {
  if (!micOn) return
  if (proactiveActive) return // ring-tap-driven topics override the reactive cycle until cleared
  const next = nextMockExchange(currentMode)
  lastTranscript = next.transcript
  suggestions = next.suggestions
  await paint()
}

async function showProactiveTopics(): Promise<void> {
  if (!micOn) return
  const mode = modeById(currentMode)
  if (!mode.proactiveSupported) return
  proactiveActive = true
  lastTranscript = '' // hide transcript area while showing fresh topics
  suggestions = nextMockProactiveTopics(currentMode)
  await paint()
  // Auto-clear after 12s and resume reactive cycle.
  window.setTimeout(() => {
    proactiveActive = false
    void paint()
  }, 12_000)
}

// --- input handlers ---

async function toggleMic(): Promise<void> {
  if (!agreedToPrivacy || micTransition) return
  micTransition = true
  try {
    if (micOn) {
      await stopSession()
      return
    }
    sessionId += 1
    micOn = true
    suggestions = []
    lastTranscript = ''
    liveTranscript = ''
    conversation.length = 0
    rollingSummary.reset()
    recentSuggestionsRing.length = 0
    proactiveActive = false
    consecutiveChunkFailures = 0
    transportAlert = null
    transcriptRevision = 0
    attemptedRevision = 0
    candidateQuestion = false
    questionText = ''
    sessionOthersOnly = othersOnly.checked
    sessionSpeakerLabels = speakerLabels.checked
    sessionCostCap = costCap
    capReached = false
    metricsCostLive.textContent = 'No live session.'
    suggestionInFlight = false
    // User re-engaged after auto-pause — clear the stale notice.
    autoPausedReason = ''
    lastTranscriptAt = Date.now()
    lastChunkAt = Date.now()
    lastChunkText = ''
    // v0.4.3: start a new session record; reset counters
    sessionStartedAt = Date.now()
    metrics = new SessionMetrics()
    displayFailuresAtStart = even?.getDisplayFailures?.() ?? 0
    sessionSuggestionCount = 0
    // Reset the LLM transcript window so the new session starts fresh
    liveTranscript = ''
    if (transport?.ready && even) {
      sessionTransport = transport
      await startRealSession(sessionTransport)
    } else {
      resetMock()
      startMockTimer()
    }
    if (micOn) startMicTick()
  } finally {
    micTransition = false
    await paint()
  }
}

async function stopSession(): Promise<void> {
  micOn = false
  const endedAt = Date.now()
  sessionId += 1
  stopMockTimer()
  stopMicTick()
  sim?.endSimPump()
  const active = sessionTransport
  if (active) await Promise.all([even?.stopMic(), active.endMicSession()])
  sessionTransport = null
  if (metrics) {
    updateBillingStats(active, metrics)
    const failures = (even?.getDisplayFailures?.() ?? 0) - displayFailuresAtStart
    const record = metrics.snapshot(failures, metricsTranscript.checked ? liveTranscript : '', currentMode, endedAt)
    const amount = formatCost(record.estimatedUsd, record.estimateIncomplete)
    if (active) metricsCostLive.textContent = `Last session: ${amount}`
    metrics = null
    try {
      await saveMetrics(record)
      if (metricsSummary.checked) setGlassesNotice(`Session: ${Math.round(record.durationMs / 60_000)} min | ${active ? amount : 'demo'}`, 6500)
    } catch {
      setGlassesNotice('Session metrics could not be saved.', 6000)
    }
  }
  if (sessionStartedAt > 0 && liveTranscript.trim()) {
    await appendSessionRecord({
      startedAt: sessionStartedAt, endedAt: Date.now(), mode: currentMode,
      transcript: liveTranscript, suggestionCount: sessionSuggestionCount,
    })
    await renderSessionHistory()
  }
  sessionStartedAt = 0
  await paint()
  if (sim) await sim.onSimSessionEnded()
}

function startMicTick(): void {
  stopMicTick()
  micTickTimer = window.setInterval(() => void micTick(), MIC_TICK_MS)
}

function stopMicTick(): void {
  if (micTickTimer !== null) {
    window.clearInterval(micTickTimer)
    micTickTimer = null
  }
}

async function micTick(): Promise<void> {
  if (!micOn) return
  const now = Date.now()
  if (sessionTransport && even) {
    const frames = even.getAudioStats().frames
    if (frames !== audioFramesSeen) {
      audioFramesSeen = frames
      lastAudioAt = now
    } else if (now - lastAudioAt > 12_000) {
      autoPausedReason = 'Mic interrupted. Tap to restart.'
      await toggleMic()
      return
    }
  }
  // Idle auto-pause: no non-empty transcript for idleAutoPauseMs.
  // 0 disables — user can opt out via phone settings.
  if (idleAutoPauseMs > 0 && now - lastTranscriptAt > idleAutoPauseMs) {
    autoPausedReason = `Auto-paused after ${Math.round(idleAutoPauseMs / 60_000)} min idle`
    await toggleMic() // turns mic off + repaints
    return
  }
  // Refresh battery cache (cheap — usually returns the pushed value).
  if (even) {
    try { cachedBatteryLevel = await even.getBatteryLevel() } catch { /* ignore */ }
  }
  // Silence-driven suggestion trigger — sentence-final fires on transcript
  // arrival; this catches the case where the user simply stops talking.
  if (isRealMode) void maybeRequestSuggestions()
  await paint()
}

// --- real (Worker-backed) session ---

async function startRealSession(active: CueTransport): Promise<void> {
  if (!even) return
  liveTranscript = ''
  rollingSummary.reset()
  lastSuggestionAt = 0
  attributionStats = emptyAttributionStats()
  // Transport now uses chunked HTTP POST instead of WebSocket (the WebView
  // blocks outbound WS handshakes — see transport.ts header comment).
  // startMicSession throws on worker-unreachable / probe-failed; per-chunk
  // network blips during the session come back via the onError callback.
  try {
    await active.startMicSession(onTranscriptFrame, msg => {
      if (!micOn) return
      // Per-chunk transport error mid-session. Don't kill the session — the
      // next chunk still has a chance — but do NOT let it fail silently.
      // eslint-disable-next-line no-console
      console.warn('[cue] transcribe error:', msg)
      consecutiveChunkFailures += 1
      if (consecutiveChunkFailures >= CHUNK_FAIL_ALERT_AT || /HTTP (401|403|429)\b/.test(msg)) {
        transportAlert = shortTransportAlert(msg)
        if (status) {
          status.style.color = '#c00'
          status.textContent = `Transcription failing — ${msg}`
        }
        void paint()
      }
    }, sessionSpeakerLabels)
  } catch {
    micOn = false
    sessionTransport = null
    status.textContent = 'Worker unavailable. Check phone setup.'
    status.style.color = '#c00'
    setGlassesNotice('Worker unavailable. Check phone setup.', 6000)
    await paint()
    return
  }
  // Ask the SDK to start the mic. PCM frames flow into transport via
  // sendAudioFrame; transport buffers and POSTs every CHUNK_MS.
  // simulator-test: the simulator never answers bridge.audioControl(true), so
  // awaiting it would hang the session. Fixture frames are pumped straight into
  // the transport below, so the hardware mic is not needed in that mode.
  const ok = sim
    ? true
    : await even.startMic((frame, role) => {
        if (micOn) active.sendAudioFrame(frame, role)
      }, { dropSelf: dropSelfAudio })
  if (!ok) {
    await stopSession()
    setGlassesNotice('Mic unavailable. Check permissions.', 6000)
    await paint()
    return
  }
  // simulator-test: pump fixture PCM + speakerRole through the same path
  // (not a bypass). Real glasses audio is unused in that mode.
  if (sim) {
    sim.beginSimPump((frame, role) => {
      if (micOn) {
        audioFramesSeen += 1
        lastAudioAt = Date.now()
        active.sendAudioFrame(frame, role)
      }
    })
  }
  lastAudioAt = Date.now()
  audioFramesSeen = 0
  lastTranscript = '(listening — say something)'
  await paint()
}

function onTranscriptFrame(e: TranscriptEvent): void {
  // A frame arrived, so the pipeline is healthy again — clear any failure
  // banner. Recovery must be as visible as the failure was.
  if (consecutiveChunkFailures > 0 || transportAlert !== null) {
    consecutiveChunkFailures = 0
    transportAlert = null
    if (status) {
      status.style.color = ''
      status.textContent = 'Listening.'
    }
  }
  // v0.4.0: prefer per-speaker utterances when available so we can show
  // [A]/[B] labels and exclude the wearer's own words from the suggestion
  // prompt. Falls back to whole-chunk text when the worker / Deepgram
  // didn't return utterances (older worker or single-speaker chunk).
  const raw = e.utterances && e.utterances.length > 0
    ? e.utterances.map(u => ({ speaker: u.speaker, text: u.text, startMs: u.startMs, endMs: u.endMs }))
    : (e.text.trim().length > 0 ? [{ speaker: 0, text: e.text.trim(), startMs: undefined, endMs: undefined }] : [])

  // v0.4.2 calibrate-me: if the user just tapped "Calibrate me" on the
  // phone, anchor the FIRST non-empty speaker we see as wearer + clear
  // the one-shot flag. Persists to storage so it survives reload. Only
  // matters for utterances the speaker tag cannot place.
  if (calibratingNow && raw.length > 0 && sessionSpeakerLabels && !sessionOthersOnly) {
    const firstSpeaker = raw[0].speaker
    wearerSpeakerId = firstSpeaker
    calibratingNow = false
    void setWearerSpeakerId(firstSpeaker)
    void setCalibrating(false)
    // Reflect in the UI immediately
    if (wearerSpeakerSelect) wearerSpeakerSelect.value = String(firstSpeaker)
    if (calibrateStatus) {
      calibrateStatus.style.color = '#2a2'
      calibrateStatus.textContent = `Got it: S${firstSpeaker + 1} is your fallback label.`
      window.setTimeout(() => { calibrateStatus.textContent = '' }, 5_000)
    }
    setGlassesNotice(`Got it: S${firstSpeaker + 1} is your fallback label`, 5_000)
  }

  // v0.8.0: who spoke each utterance. The Even speaker tag over the
  // utterance's span decides when it can; the picker's Deepgram id is the
  // fallback, since those ids restart at 0 in every chunk.
  const turns = raw.map(u => {
    const verdict = (autoWearer || sessionOthersOnly) ? attribute(u, e.roles ?? [], e.chunkMs ?? 0) : null
    if (verdict) tallyAttribution(attributionStats, verdict)
    const other = sessionOthersOnly && confirmedOther(u, e.roles ?? [])
    const usePicker = sessionSpeakerLabels && !sessionOthersOnly
    const wearer = !other && (verdict?.wearer ?? (usePicker && wearerSpeakerId >= 0 && u.speaker === wearerSpeakerId))
    // Me vs Them for the LLM context. "them" only when something attributed
    // the turn to another speaker (G2 tag says not-wearer, confirmed-other,
    // or the calibrated picker names a different id); otherwise unknown.
    const side: SpeakerSide = wearer ? 'me'
      : other || verdict?.wearer === false ? 'them'
      : usePicker && wearerSpeakerId >= 0 && u.speaker !== wearerSpeakerId ? 'them'
      : 'unknown'
    return { speaker: u.speaker, text: u.text, wearer, other, side }
  })
  rollingSummary.setLabelOptions({ speakerLabels: sessionSpeakerLabels })
  for (const t of turns) rollingSummary.addTurn({ side: t.side, speaker: t.speaker, text: t.text })
  maybeRollSummary()

  // Deepgram numbers speakers within each batch; don't merge across batches.
  // Short S1–S9 tags; speaker change starts a new turn (no mid-line merge).
  for (const t of turns) {
    const label = sessionSpeakerLabels
      ? captionSpeakerTag(t.speaker)
      : sessionOthersOnly && t.other ? 'OTHER' : null
    appendTurn(conversation, t.speaker, t.text, Date.now(), t.wearer, undefined, label)
  }

  // Build the rolling LLM-context buffer EXCLUDING the wearer's lines
  // (so suggestions are responses TO the other person, not echoes of
  // what the wearer just said). In others-only mode, prefer word-level
  // drop-self (HandsFree adapted) before question detection, with
  // full-text fallback when the filtered remnant does not parse.
  if (e.isFinal) {
    const otherLines = turns
      .filter(t => sessionOthersOnly ? t.other : !t.wearer)
      .map(t => t.text)
      .join(' ')
    if (otherLines.trim().length > 0) {
      const sensitivity = selectedSensitivity()
      const forQuestion = sessionOthersOnly
        ? chooseQuestionText(otherLines, e.words, e.roles ?? [], sensitivity)
        : { text: otherLines, fallback: false, filtered: false, dropped: 0, kept: 0, full: otherLines }
      const contextText = forQuestion.text
      liveTranscript = trimToSentences(`${liveTranscript} ${contextText}`, TRANSCRIPT_WINDOW_CHARS)
      lastChunkText = contextText
      lastChunkAt = Date.now()
      transcriptRevision += 1
      questionText = contextText.slice(-500)
      candidateQuestion = isQuestion(questionText, sensitivity)
      if (candidateQuestion && metrics) metrics.questionsDetected++
    }
    // Idle auto-pause is "any speech," not "other-only" — we don't want
    // a wearer-only chunk to be considered idle.
    if (e.text.trim().length > 0) lastTranscriptAt = Date.now()
    void maybeRequestSuggestions()
  }
  // Keep lastTranscript for the (now-deprecated) single-line fallback,
  // but renderGlasses now reads from `conversation` directly.
  lastTranscript = e.text
  const capturedAt = e.capturedAt
  const ownerMetrics = micOn ? metrics : null
  void paint(false, () => {
    if (ownerMetrics && metrics === ownerMetrics && capturedAt !== undefined) ownerMetrics.stt.add(performance.now() - capturedAt)
  })
}

// Fire-and-forget rolling summary. Serialized inside RollingSummary; failures
// are silent (previous summary kept, retried later) so the glasses never show
// summary noise. Skipped once the session cost cap is reached.
function maybeRollSummary(): void {
  const active = sessionTransport
  if (!active || !micOn || capReached) return
  const owner = sessionId
  const requestMetrics = metrics
  rollingSummary.maybeSummarize(async input => {
    const t = performance.now()
    if (requestMetrics) { requestMetrics.llmRequests++; requestMetrics.summaryRequests++ }
    const r = await active.requestSuggestions({
      mode: 'custom',
      transcript: input,
      customPrompt: SUMMARY_SYSTEM_PROMPT,
      maxTokens: SUMMARY_MAX_TOKENS,
    })
    if (requestMetrics) requestMetrics.answer(performance.now() - t, r.ok ? r.usage : undefined, true)
    if (owner !== sessionId) return { ok: false }
    if (!r.ok) return { ok: false }
    return { ok: true, text: r.suggestions.join('\n') }
  })
}

async function maybeRequestSuggestions(): Promise<void> {
  const active = sessionTransport
  if (!active || !micOn || attemptedRevision === transcriptRevision) return
  const owner = sessionId
  const mode = currentMode
  const fire = shouldRequestSuggestion(
    {
      lastChunkText,
      lastChunkAt,
      lastSuggestionAt,
      inFlight: suggestionInFlight,
      transcriptLen: liveTranscript.length,
    },
    Date.now(),
    questionOnly.checked || sessionOthersOnly ? { ...DEFAULT_TRIGGER, minTranscriptChars: 1 } : DEFAULT_TRIGGER,
  )
  if (!fire) return
  attemptedRevision = transcriptRevision
  suggestionInFlight = true
  lastSuggestionAt = Date.now()
  const requestMetrics = metrics
  const askedText = questionText
  let detected = candidateQuestion
  try {
    const onlyQuestions = questionOnly.checked || sessionOthersOnly
    if (onlyQuestions && !detected) {
      if (!questionClassifier.checked || questionScore(askedText) === 0) return
      const t = performance.now()
      if (requestMetrics) requestMetrics.llmRequests++
      const classification = await active.requestSuggestions({ mode: 'custom', transcript: askedText, customPrompt: CLASSIFIER_PROMPT })
      if (classification.ok) requestMetrics?.answer(performance.now() - t, classification.usage, true)
      if (owner !== sessionId || mode !== currentMode) return
      if (!classification.ok) {
        setGlassesNotice('Question AI unavailable. Using local rules.', 4500)
        return
      }
      if (classifierAnswer(classification.suggestions) !== true) return
      detected = true
      if (requestMetrics) requestMetrics.questionsDetected++
    }
    const customPrompt = mode === 'custom' ? await getCustomPrompt() : undefined
    if (owner !== sessionId || mode !== currentMode) return
    const requestedAt = performance.now()
    sessionSuggestionCount += 1
    if (requestMetrics) requestMetrics.llmRequests++
    const result = await active.requestSuggestions({
      mode,
      transcript: buildSuggestionTranscript({
        summary: rollingSummary.summary(),
        recentLabeled: rollingSummary.recentLabeled(),
        question: onlyQuestions ? askedText : undefined,
        fallback: onlyQuestions ? askedText : liveTranscript,
      }),
      customPrompt,
      detail: answerDetail ?? undefined,
      // v0.4.2: send recent suggestions so worker can dedupe — no LLM
      // re-emitting the same advice 3 times in a row. Trivia opts out: a
      // repeated question deserves the same answer.
      recentSuggestions: modeById(currentMode).dedupeSuggestions ? recentSuggestionsRing.slice() : [],
    })
    if (result.ok) requestMetrics?.answer(performance.now() - requestedAt, result.usage)
    if (owner !== sessionId || mode !== currentMode) return
    if (result.ok) {
      if (detected && requestMetrics && !result.suggestions.every(s => /no question heard/i.test(s))) requestMetrics.questionsAnswered++
      suggestions = result.suggestions
      // Track the new suggestions for next-call dedupe.
      for (const s of result.suggestions) {
        recentSuggestionsRing.push(s)
      }
      while (recentSuggestionsRing.length > RECENT_SUGGESTIONS_CAP) {
        recentSuggestionsRing.shift()
      }
    } else {
      suggestions = [`(LLM error: ${result.error.slice(0, 40)})`]
    }
    await paint()
  } catch {
    if (owner === sessionId && mode === currentMode) {
      suggestions = ['Answer unavailable. Try again.']
      void paint()
    }
  } finally {
    if (owner === sessionId) suggestionInFlight = false
  }
}

// Rolling buffer of recent LLM suggestions, sent with each /suggest call
// so the worker can instruct the LLM "don't repeat these." Capped to a
// reasonable history; older suggestions roll off naturally.
const RECENT_SUGGESTIONS_CAP = 12
const recentSuggestionsRing: string[] = []

async function selectMode(mode: ModeId): Promise<void> {
  currentMode = mode
  await setMode(currentMode)
  renderModeList()
  await paint()
}

async function cycleMode(): Promise<void> {
  await selectMode(nextMode(currentMode))
}

// Tap-and-hold menu. Mode switches work mid-session (the next suggestion
// uses the new prompt); the two commands say why when they cannot run.
function onMenuSelect(itemID: number): void {
  const action = menuActionFor(itemID)
  if (!action) return
  if (action.kind === 'mode') { void selectMode(action.mode); return }
  if (action.kind === 'calibrate') { void beginCalibration(); return }
  if (!micOn) { setGlassesNotice('Fresh topics need the mic on', 4_000); return }
  if (!modeById(currentMode).proactiveSupported) { setGlassesNotice('Fresh topics: Date or Custom only', 4_000); return }
  void showProactiveTopics()
}

function onTap(_src: InputSource): void {
  if (!agreedToPrivacy) return // require phone-side opt-in first
  if (!micOn) {
    void toggleMic()
    return
  }
  // Mic on: tap toggles mic off (so the user can pause quickly).
  void toggleMic()
}

function onDoubleTap(source: InputSource): void {
  if (micTransition) return
  if (!agreedToPrivacy) {
    if (even) void even.exitApp()
    return
  }
  if (!micOn) {
    // Idle: cycle mode regardless of source.
    void cycleMode()
    return
  }
  // Mic on, ring 2x = proactive topics; glasses 2x = exit (stops mic too).
  if (source === 'ring') {
    void showProactiveTopics()
    return
  }
  if (even) {
    const runtime = even
    micTransition = true
    void stopSession().then(() => runtime.exitApp()).catch(() => {
      setGlassesNotice('Could not exit Cue.', 4000)
    }).finally(() => { micTransition = false })
  }
}

function onSwipe(_dir: SwipeDir): void {
  // Reserved for v0.2+ — could let the user scroll back through the
  // transcript buffer or page through more suggestions.
}

// --- privacy modal handlers ---

privacyAccept.addEventListener('click', async () => {
  agreedToPrivacy = true
  await setPrivacyAgreed()
  privacyModal.style.display = 'none'
  await paint()
})
privacyDecline.addEventListener('click', () => {
  privacyModal.style.display = 'none'
  status.textContent = 'Privacy notice declined. You can re-open Cue anytime to accept.'
})

// --- form handlers ---

saveCustomBtn.addEventListener('click', async () => {
  await setCustomPrompt(customPromptInput.value)
  saveCustomBtn.textContent = 'Saved ✓'
  window.setTimeout(() => { saveCustomBtn.textContent = 'Save custom prompt' }, 2000)
})

// Wire fetch log accessors + handlers (must come BEFORE bootstrap so
// renderFetchLog has a target element when the first chunk fires).
const fetchLogEl = document.querySelector<HTMLDivElement>('#fetch-log')!
const fetchLogClearBtn = document.querySelector<HTMLButtonElement>('#fetch-log-clear')!
const fetchLogRefreshBtn = document.querySelector<HTMLButtonElement>('#fetch-log-refresh')!
fetchLogClearBtn.addEventListener('click', () => { fetchLog.length = 0; renderFetchLog() })
fetchLogRefreshBtn.addEventListener('click', () => renderFetchLog())
setTransportLogger(pushFetchLog)
renderFetchLog()

// v0.4.3 — Session history panel (past mic sessions)
const sessionHistoryEl = document.querySelector<HTMLDivElement>('#session-history')!
const metricsPanel = document.createElement('section')
metricsPanel.innerHTML = `
  <h2>Session metrics</h2>
  <p>Stored on this phone. Exports omit conversation text unless you opt in.</p>
  <label>Cost warning, USD <input id="cost-cap" type="text" inputmode="decimal" placeholder="Off"></label>
  <p id="cost-cap-status">Blank turns the warning off. Applies to the next session; does not stop billing.</p>
  <p id="metrics-cost-live">No live session.</p>
  <label><input id="metrics-transcript" type="checkbox"> Retain transcript tails for metrics export (off by default)</label><br>
  <label><input id="metrics-summary" type="checkbox"> Show end-of-session summary on glasses</label><br>
  <button id="metrics-json" type="button">Export JSON</button>
  <button id="metrics-csv" type="button">Export CSV</button>
  <button id="metrics-clear" type="button">Clear metrics</button>
  <p id="metrics-status" role="status"></p>
  <textarea id="metrics-output" aria-label="Metrics export text" readonly hidden></textarea>
`
sessionHistoryEl.after(metricsPanel)
const questionPanel = document.createElement('section')
questionPanel.innerHTML = `
  <h2>Question detection</h2>
  <label><input id="question-only" type="checkbox"> Answer questions only</label><br>
  <label>Sensitivity <select id="question-sensitivity"><option value="low">Punctuation only</option>
  <option value="medium" selected>Balanced</option><option value="high">More inclusive</option></select></label><br>
  <label><input id="question-classifier" type="checkbox"> Ask the AI about borderline questions (extra paid calls)</label>
  <label>Answer detail <select id="answer-detail"><option value="">Coach defaults</option>
  <option value="short">Short</option><option value="medium">Medium</option><option value="detailed">Detailed</option></select></label>
  <br><label><input id="speaker-labels" type="checkbox"> Deepgram speaker labels (S1/S2; off by default; labels can reset between audio chunks)</label><br>
  <label><input id="others-only" type="checkbox"> Only answer questions from confirmed other speakers</label>
  <p>Speaker changes apply to the next session. Confirmed-other mode needs timed G2 <code>other</code> tags; it drops self-tagged words before question detection (full text fallback if the remnant does not parse). Untagged / phone-mic speech is skipped.</p>
`
metricsPanel.after(questionPanel)
const questionOnly = questionPanel.querySelector<HTMLInputElement>('#question-only')!
const questionClassifier = questionPanel.querySelector<HTMLInputElement>('#question-classifier')!
const questionSensitivity = questionPanel.querySelector<HTMLSelectElement>('#question-sensitivity')!
const answerDetailInput = questionPanel.querySelector<HTMLSelectElement>('#answer-detail')!
const speakerLabels = questionPanel.querySelector<HTMLInputElement>('#speaker-labels')!
const othersOnly = questionPanel.querySelector<HTMLInputElement>('#others-only')!
let answerDetail: AnswerDetail | null = null
function selectedSensitivity(): QuestionSensitivity {
  const value = questionSensitivity.value
  return value === 'low' || value === 'high' ? value : 'medium'
}
const QUESTION_SETTINGS = 'cue:questions:v1'
questionPanel.addEventListener('change', () => {
  answerDetail = isAnswerDetail(answerDetailInput.value) ? answerDetailInput.value : null
  void even?.setStorage(QUESTION_SETTINGS, JSON.stringify({
    only: questionOnly.checked, classifier: questionClassifier.checked, sensitivity: selectedSensitivity(), detail: answerDetail,
    speakerLabels: speakerLabels.checked, othersOnly: othersOnly.checked,
  }))
  void paint()
})
const metricsSummary = metricsPanel.querySelector<HTMLInputElement>('#metrics-summary')!
const metricsTranscript = metricsPanel.querySelector<HTMLInputElement>('#metrics-transcript')!
const metricsCostLive = metricsPanel.querySelector<HTMLElement>('#metrics-cost-live')!
const costCapInput = metricsPanel.querySelector<HTMLInputElement>('#cost-cap')!
const costCapStatus = metricsPanel.querySelector<HTMLElement>('#cost-cap-status')!
const COST_CAP_SETTING = 'cue:cost-cap:v1'
let costCap: number | null = null
costCapInput.addEventListener('change', () => {
  const cap = parseCostCap(costCapInput.value)
  if (cap === null && costCapInput.value.trim() !== '') {
    costCapInput.setAttribute('aria-invalid', 'true')
    costCapStatus.textContent = 'Enter $0.0001 to $1000 (up to four decimals) or leave blank.'
    return
  }
  costCapInput.removeAttribute('aria-invalid')
  costCap = cap
  costCapStatus.textContent = cap === null ? 'Warning off for the next session.' : 'Warning saved for the next session. Billing will continue.'
  void even?.setStorage(COST_CAP_SETTING, cap?.toString() ?? '').then(success => {
    if (!success) costCapStatus.textContent = 'Warning updated for this launch, but could not be saved.'
  }).catch(() => { costCapStatus.textContent = 'Warning updated for this launch, but could not be saved.' })
})
const metricsStatus = metricsPanel.querySelector<HTMLElement>('#metrics-status')!
const metricsOutput = metricsPanel.querySelector<HTMLTextAreaElement>('#metrics-output')!
for (const format of ['json', 'csv'] as const) {
  metricsPanel.querySelector(`#metrics-${format}`)!.addEventListener('click', () => {
    void (async () => {
      const rows = await loadMetrics()
      const include = metricsTranscript.checked
      const content = exportMetrics(rows, include, format)
      metricsOutput.value = content
      metricsOutput.hidden = false
      metricsStatus.textContent = `${rows.length} sessions. Copy the text if download is unavailable.`
      const href = URL.createObjectURL(new Blob([content], { type: format === 'json' ? 'application/json' : 'text/csv' }))
      const link = document.createElement('a')
      link.href = href
      link.download = `cue-metrics.${format}`
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(href), 5000)
    })().catch(() => { metricsStatus.textContent = 'Download unavailable. Use the export text if shown.' })
  })
}
metricsPanel.querySelector('#metrics-clear')!.addEventListener('click', () => {
  void clearMetrics().then(() => {
    metricsOutput.value = ''
    metricsOutput.hidden = true
    metricsStatus.textContent = 'Metrics cleared.'
  }).catch(() => { metricsStatus.textContent = 'Could not clear metrics.' })
})
const sessionHistoryClearBtn = document.querySelector<HTMLButtonElement>('#session-history-clear')!
const sessionHistoryRefreshBtn = document.querySelector<HTMLButtonElement>('#session-history-refresh')!
sessionHistoryClearBtn.addEventListener('click', async () => {
  if (!confirm('Delete all past session records? This cannot be undone.')) return
  await clearSessionHistory()
  await renderSessionHistory()
})
sessionHistoryRefreshBtn.addEventListener('click', () => { void renderSessionHistory() })

function fmtSessionDuration(start: number, end: number): string {
  const s = Math.round((end - start) / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const rs = s % 60
  return rs === 0 ? `${m}m` : `${m}m ${rs}s`
}

function fmtSessionDate(ts: number): string {
  const d = new Date(ts)
  const today = new Date()
  const sameDay = d.toDateString() === today.toDateString()
  if (sameDay) return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

async function renderSessionHistory(): Promise<void> {
  if (!sessionHistoryEl) return
  const records = await loadSessionHistory()
  if (records.length === 0) {
    sessionHistoryEl.innerHTML = '<div style="color: #7b7b7b; padding: .5rem;">No past sessions yet. Sessions are saved when you toggle mic off after capturing some transcript.</div>'
    return
  }
  sessionHistoryEl.innerHTML = records
    .map(r => {
      const preview = r.transcript.length > 200 ? `${r.transcript.slice(0, 200)}…` : r.transcript
      return `<div style="padding: .5rem; border-bottom: 1px solid #f0f0f0;">
        <div style="display: flex; gap: .5rem; align-items: center; color: #555;">
          <strong>${escapeHtml(r.mode)}</strong>
          <span>${fmtSessionDate(r.startedAt)}</span>
          <span>· ${fmtSessionDuration(r.startedAt, r.endedAt)}</span>
          <span>· ${r.suggestionCount} suggestion${r.suggestionCount === 1 ? '' : 's'}</span>
        </div>
        <div style="margin-top: .25rem; color: #232323; line-height: 1.4;">${escapeHtml(preview)}</div>
      </div>`
    })
    .join('')
}

// Initial render + re-render after each mic session ends.
void renderSessionHistory()

saveIdleBtn.addEventListener('click', async () => {
  const raw = Number.parseInt(idleAutoPauseInput.value, 10)
  const min = Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_IDLE_AUTO_PAUSE_MIN
  await setIdleAutoPauseMin(min)
  idleAutoPauseMs = min * 60_000
  idleAutoPauseInput.value = String(min)
  idleStatus.style.color = '#2a2'
  idleStatus.textContent = min === 0
    ? 'Saved. Auto-pause disabled.'
    : `Saved. Mic will auto-pause after ${min} min idle.`
  window.setTimeout(() => { idleStatus.textContent = '' }, 4000)
})

saveWorkerBtn.addEventListener('click', async () => {
  const url = workerUrlInput.value.trim()
  const token = workerTokenInput.value.trim()
  if ((url || token) && (!isAllowedWorker(url) || !token)) {
    workerStatus.style.color = '#c00'
    workerStatus.textContent = 'Enter an allowed Worker URL and token, or clear both fields.'
    setGlassesNotice('Check Worker setup on phone.', 5000)
    return
  }
  await setWorkerUrl(url)
  await setWorkerToken(token)
  // Re-initialize transport so the next mic session uses the new config.
  rebuildTransport(workerUrlInput.value, workerTokenInput.value)
  workerStatus.style.color = '#2a2'
  workerStatus.textContent = !isRealMode
    ? 'Saved (URL + token incomplete — mock mode will run).'
    : directKeys.deepgramKey && directKeys.llmKey
      ? 'Saved. Your API keys above take precedence; the Worker is the fallback.'
      : 'Saved. Real STT + LLM via your Worker on next mic session.'
  window.setTimeout(() => { workerStatus.textContent = '' }, 4000)
  // Force an immediate glasses repaint so the ◎ live / ◌ mock indicator
  // reflects the new state without waiting for the next user gesture.
  void paint()
})

saveKeysBtn.addEventListener('click', async () => {
  const provider = llmProviderSelect.value === 'openai' ? 'openai' as const : 'anthropic' as const
  const keys = { deepgramKey: deepgramKeyInput.value.trim(), llmProvider: provider, llmKey: llmKeyInput.value.trim() }
  const clearing = !keys.deepgramKey && !keys.llmKey
  saveKeysBtn.disabled = true
  keysStatus.style.color = '#555'
  keysStatus.textContent = clearing ? 'Clearing keys...' : 'Checking provider connections...'
  try {
    const error = clearing ? null : await validateDirectKeys(keys)
    if (error) {
      keysStatus.style.color = '#c00'
      keysStatus.textContent = error
      setGlassesNotice('Key check failed. See phone settings.', 6000)
      return
    }
    await setDirectKeys(keys)
    directKeys = keys
    rebuildTransport(await getWorkerUrl(), await getWorkerToken())
    keysStatus.style.color = '#2a2'
    keysStatus.textContent = clearing ? 'Keys cleared. Worker or demo mode is ready.' : 'Both connections verified. Live mode is ready.'
    setGlassesNotice(clearing ? 'Provider keys cleared.' : 'Provider keys verified.', 4000)
  } catch {
    keysStatus.style.color = '#c00'
    keysStatus.textContent = 'Could not save keys. Try again.'
    setGlassesNotice('Could not save keys. See phone.', 6000)
  } finally {
    saveKeysBtn.disabled = false
  }
})

// --- bootstrap ---

async function bootstrap(): Promise<void> {
  // eslint-disable-next-line no-console
  console.log('[cue] bootstrap start')
  status.textContent = 'Connecting to glasses…'
  even = await connectEvenRuntime(`Cue v${__APP_VERSION__}\n\nLoading…`, CUE_MENU)

  if (even) {
    setStorageBridge({ getStorage: even.getStorage, setStorage: even.setStorage })
    try {
      const q = JSON.parse(await even.getStorage(QUESTION_SETTINGS) || '{}')
      questionOnly.checked = q.only === true
      questionClassifier.checked = q.classifier === true
      if (q.sensitivity === 'low' || q.sensitivity === 'high') questionSensitivity.value = q.sensitivity
      answerDetail = isAnswerDetail(q.detail) ? q.detail : null
      answerDetailInput.value = answerDetail ?? ''
      speakerLabels.checked = q.speakerLabels === true
      othersOnly.checked = q.othersOnly === true
    } catch { /* Malformed settings fall back to balanced, local detection. */ }
    try {
      costCap = parseCostCap(await even.getStorage(COST_CAP_SETTING) || '')
      costCapInput.value = costCap?.toString() ?? ''
    } catch { /* No cost cap with unavailable storage. */ }
  }

  // Hydrate state.
  agreedToPrivacy = await hasAgreedToPrivacy()
  // In dev mode (Vite dev server), auto-accept the privacy gate so the
  // simulator regression test and developer workflow aren't blocked by
  // the phone-side modal. Production .ehpk installs run with
  // import.meta.env.DEV === false and require explicit user opt-in.
  if (!agreedToPrivacy && import.meta.env.DEV) {
    agreedToPrivacy = true
    await setPrivacyAgreed()
    // eslint-disable-next-line no-console
    console.log('[cue:state] dev-mode auto-accepted privacy (production requires real opt-in)')
  }
  const persistedMode = await getMode()
  if (persistedMode) currentMode = persistedMode
  customPromptInput.value = await getCustomPrompt()
  const wUrl = await getWorkerUrl()
  const wTok = await getWorkerToken()
  workerUrlInput.value = wUrl
  workerTokenInput.value = wTok
  directKeys = await getDirectKeys()
  llmProviderSelect.value = directKeys.llmProvider
  llmKeyInput.value = directKeys.llmKey
  deepgramKeyInput.value = directKeys.deepgramKey
  const idleMin = await getIdleAutoPauseMin()
  idleAutoPauseInput.value = String(idleMin)
  idleAutoPauseMs = idleMin * 60_000
  // Hydrate v0.4.0 toggles.
  showDebugOverlay = await getShowDebugOverlay()
  showDebugOverlayInput.checked = showDebugOverlay
  dropSelfAudio = await getDropSelfAudio()
  dropSelfAudioInput.checked = dropSelfAudio
  autoWearer = await getAutoWearer()
  autoWearerInput.checked = autoWearer
  wearerSpeakerId = await getWearerSpeakerId()
  wearerSpeakerSelect.value = String(wearerSpeakerId)
  calibratingNow = await getCalibrating()
  // Set up transport if both Worker URL + token are configured. If they're
  // unset or change later, mock mode runs.
  rebuildTransport(wUrl, wTok)
  renderModeList()

  if (!agreedToPrivacy) {
    privacyModal.style.display = 'flex'
  }

  if (!even) {
    status.textContent = 'Running outside the Even runtime — browser preview only.'
    return
  }
  status.textContent = agreedToPrivacy
    ? 'Glasses connected. Use them to start a session.'
    : 'Glasses connected. Accept the privacy notice to enable mic.'

  even.onTap(onTap)
  even.onSwipe(onSwipe)
  even.onDoubleTap(onDoubleTap)
  even.onForeground(() => { void paint(true) })
  even.onMenuSelect(onMenuSelect)

  // One-shot battery read so the idle screen shows the glyph before the
  // first mic-tick. The tick keeps it fresh while mic is on; without this
  // call the battery glyph is invisible on every cold-start idle render.
  try { cachedBatteryLevel = await even.getBatteryLevel() } catch { /* ignore */ }

  const harness = await loadSimHarness()
  if (harness) {
    const runtime = even
    await harness.installSimHarness({
      even: runtime,
      applyQuestionSettings: async s => {
        speakerLabels.checked = s.speakerLabels
        othersOnly.checked = s.othersOnly
        await runtime.setStorage(QUESTION_SETTINGS, JSON.stringify({
          only: questionOnly.checked,
          classifier: questionClassifier.checked,
          sensitivity: selectedSensitivity(),
          detail: answerDetail,
          speakerLabels: s.speakerLabels,
          othersOnly: s.othersOnly,
        }))
      },
      readQuestionSettings: () => ({
        speakerLabels: speakerLabels.checked,
        othersOnly: othersOnly.checked,
      }),
      rebuildTransport: (url, token) => {
        workerUrlInput.value = url
        workerTokenInput.value = token
        rebuildTransport(url, token)
        isRealMode = !!transport?.ready
      },
    })
    agreedToPrivacy = true
  }

  await paint()
}

void bootstrap().catch(err => {
  // eslint-disable-next-line no-console
  console.error('[cue] bootstrap threw:', err?.message ?? err, err?.stack)
  status.textContent = 'Cue could not connect. Open Even in the foreground and reopen Cue.'
})
