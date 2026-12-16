// Simulator-test harness (Vite `--mode simulator-test`, used by
// scripts/simulator-ci.sh). Installs a Worker fetch mock that returns
// diarized fixtures, pumps synthetic PCM + Even speakerRole spans through
// the real transport path, and logs display / fetch / settings lines for
// scripts/regression-speakers.mjs. Production and normal `npm run dev`
// never activate this path.

import { SIM_CHUNKS, type SimChunk, type SimChunkName } from './sim-fixtures'
import { WORKER_ORIGINS } from './setup'
import type { SpeakerRole } from './audio-role'
import type { EvenRuntime } from './even'

export const SIM_WORKER_URL = WORKER_ORIGINS[0] ?? 'https://cue-worker.tullaipsu.workers.dev'
export const SIM_WORKER_TOKEN = 'sim-harness-bearer'
export const CAPTION_LINE_MAX = 76

const PHASE_KEY = 'cue:sim-phase:v1'

export interface SimScenario {
  id: string
  settings: { speakerLabels: boolean; othersOnly: boolean }
  chunks: SimChunkName[]
  expect?: {
    displayIncludes?: string[]
    displayExcludes?: string[]
    suggestCount?: number
    diarize?: boolean
  }
}

/** Content scenarios a–d + f. Settings persistence (e) is a reload round-trip. */
export const SIM_SCENARIOS: SimScenario[] = [
  {
    id: 'labels-off-default',
    settings: { speakerLabels: false, othersOnly: false },
    chunks: ['labelsOffPlain'],
    expect: { displayExcludes: ['[S1]', '[S2]'], diarize: false, suggestCount: 1 },
  },
  {
    id: 'labels-on-captions',
    settings: { speakerLabels: true, othersOnly: false },
    chunks: ['twoSpeakers'],
    expect: { displayIncludes: ['[S1]', '[S2]'], diarize: true, suggestCount: 1 },
  },
  {
    id: 'mid-line-speaker-change',
    settings: { speakerLabels: true, othersOnly: false },
    chunks: ['midLineChange'],
    expect: { displayIncludes: ['[S1]', '[S2]'], diarize: true },
  },
  {
    id: 'others-only-wearer-skipped',
    settings: { speakerLabels: false, othersOnly: true },
    chunks: ['wearerQuestion'],
    expect: { displayExcludes: ['[S1]'], suggestCount: 0, diarize: false },
  },
  {
    id: 'others-only-other-answered',
    settings: { speakerLabels: false, othersOnly: true },
    chunks: ['otherQuestion'],
    expect: {
      displayIncludes: ['[OTHER]', 'What time is the meeting?'],
      suggestCount: 1,
      diarize: false,
    },
  },
  {
    id: 'others-only-word-filter',
    settings: { speakerLabels: false, othersOnly: true },
    chunks: ['mixedSelfThenOtherQuestion'],
    expect: { suggestCount: 1, diarize: false },
  },
  {
    id: 'others-only-filter-fallback',
    settings: { speakerLabels: false, othersOnly: true },
    chunks: ['fallbackNonQuestionRemnant'],
    expect: { suggestCount: 0, diarize: false },
  },
]

export function isSimulatorTestMode(): boolean {
  try {
    return import.meta.env.MODE === 'simulator-test'
  } catch {
    return false
  }
}

function log(msg: string): void {
  // eslint-disable-next-line no-console
  console.log(`[cue:sim] ${msg}`)
}

export function logSimDisplay(text: string): void {
  if (!isSimulatorTestMode()) return
  const lines = text.split('\n')
  const max = lines.reduce((m, l) => Math.max(m, l.length), 0)
  // eslint-disable-next-line no-console
  console.log(`[cue:display] lines=${lines.length} maxLen=${max} text=${JSON.stringify(text)}`)
}

const FRAME_BYTES = 10_000
const FRAMES_PER_CHUNK = 8

export interface SimHarnessApi {
  even: EvenRuntime
  applyQuestionSettings: (s: { speakerLabels: boolean; othersOnly: boolean }) => Promise<void>
  readQuestionSettings: () => { speakerLabels: boolean; othersOnly: boolean }
  rebuildTransport: (workerUrl: string, token: string) => void
}

let installed = false
let scenarioIndex = 0
let chunkQueue: SimChunk[] = []
let roleQueue: SpeakerRole[][] = []
let pumpTimer: number | null = null
let originalFetch: typeof fetch | null = null
let suggestCount = 0
let harnessApi: SimHarnessApi | null = null
let pumping = false

function fetchLog(method: string, url: string): void {
  // eslint-disable-next-line no-console
  console.log(`[cue:fetch] ${method} ${url}`)
}

function chunkPayload(chunk: SimChunk, diarize: boolean): object {
  return {
    ok: true,
    text: chunk.text,
    utterances: chunk.utterances,
    words: chunk.words,
    diarized: diarize,
  }
}

function installFetchMock(): void {
  if (originalFetch) return
  originalFetch = globalThis.fetch.bind(globalThis)
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = init?.method ?? 'GET'
    fetchLog(method, url)
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return originalFetch!(input, init)
    }
    if (WORKER_ORIGINS.includes(parsed.origin) || parsed.origin === SIM_WORKER_URL) {
      if (parsed.pathname.endsWith('/healthz')) {
        return new Response('ok', { status: 200 })
      }
      if (parsed.pathname.endsWith('/transcribe')) {
        const diarize = parsed.searchParams.get('diarize') !== '0'
        const next = chunkQueue.shift()
        const body = next
          ? chunkPayload(next, diarize)
          : { ok: true, text: '', utterances: [], words: [], diarized: diarize }
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (parsed.pathname.endsWith('/suggest')) {
        suggestCount += 1
        log(`suggest#${suggestCount}`)
        return new Response(
          JSON.stringify({ ok: true, suggestions: ['Sim answer one.', 'Sim answer two.'] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
    }
    return originalFetch!(input, init)
  }) as typeof fetch
}

function stopPump(): void {
  if (pumpTimer !== null) {
    window.clearInterval(pumpTimer)
    pumpTimer = null
  }
  pumping = false
}

function pumpNextChunk(
  sendFrame: (frame: Uint8Array, role: SpeakerRole) => void,
  roles: SpeakerRole[],
): void {
  for (let i = 0; i < FRAMES_PER_CHUNK; i++) {
    const frame = new Uint8Array(FRAME_BYTES)
    for (let j = 0; j < FRAME_BYTES; j++) frame[j] = (i + j) & 0xff
    sendFrame(frame, roles[i] ?? 'unknown')
  }
}

export function beginSimPump(sendFrame: (frame: Uint8Array, role: SpeakerRole) => void): void {
  if (!isSimulatorTestMode() || pumping) return
  pumping = true
  stopPump()
  pumping = true
  const rolesList = roleQueue.slice()
  let i = 0
  const finish = () => {
    stopPump()
    const id = SIM_SCENARIOS[scenarioIndex]?.id ?? '?'
    log(`pump done chunks=${rolesList.length} suggests=${suggestCount}`)
    // eslint-disable-next-line no-console
    console.log(`[cue:sim] scenario-complete id=${id} suggests=${suggestCount}`)
  }
  const tick = () => {
    if (i >= rolesList.length) {
      finish()
      return
    }
    pumpNextChunk(sendFrame, rolesList[i]!)
    i += 1
    if (i >= rolesList.length) {
      window.setTimeout(finish, 700)
    }
  }
  tick()
  if (rolesList.length > 1) {
    pumpTimer = window.setInterval(() => {
      if (i >= rolesList.length) {
        stopPump()
        return
      }
      tick()
    }, 450)
  }
}

export function endSimPump(): void {
  stopPump()
}

async function prepareScenario(index: number): Promise<SimScenario> {
  const scenario = SIM_SCENARIOS[index]
  if (!scenario) throw new Error(`no sim scenario at ${index}`)
  suggestCount = 0
  chunkQueue = scenario.chunks.map(name => SIM_CHUNKS[name] as SimChunk)
  roleQueue = scenario.chunks.map(name => [...SIM_CHUNKS[name].roles] as SpeakerRole[])
  if (harnessApi) await harnessApi.applyQuestionSettings(scenario.settings)
  log(`scenario=${scenario.id} labels=${scenario.settings.speakerLabels} othersOnly=${scenario.settings.othersOnly} chunks=${scenario.chunks.join(',')}`)
  // eslint-disable-next-line no-console
  console.log(`[cue:sim] expect ${JSON.stringify(scenario.expect ?? {})}`)
  return scenario
}

export async function onSimSessionEnded(): Promise<void> {
  if (!isSimulatorTestMode() || !harnessApi) return
  endSimPump()
  scenarioIndex += 1
  if (scenarioIndex < SIM_SCENARIOS.length) {
    await prepareScenario(scenarioIndex)
    return
  }
  log('all scenarios finished')
  // eslint-disable-next-line no-console
  console.log('[cue:sim] all-scenarios-done')
  // Scenario e: persist labels on, reload, then off.
  await harnessApi.even.setStorage(PHASE_KEY, 'verify-on')
  await harnessApi.applyQuestionSettings({ speakerLabels: true, othersOnly: false })
  await harnessApi.even.setStorage(
    'cue:questions:v1',
    JSON.stringify({ speakerLabels: true, othersOnly: false }),
  )
  log('persisting speakerLabels=true; reloading')
  // eslint-disable-next-line no-console
  console.log('[cue:sim] persisting speakerLabels=true')
  window.setTimeout(() => { location.reload() }, 200)
}

async function handleSettingsPhase(api: SimHarnessApi): Promise<boolean> {
  const phase = await api.even.getStorage(PHASE_KEY)
  const hydrated = api.readQuestionSettings()
  // eslint-disable-next-line no-console
  console.log(`[cue:sim] hydrated speakerLabels=${hydrated.speakerLabels} othersOnly=${hydrated.othersOnly}`)

  if (phase === 'verify-on') {
    if (!hydrated.speakerLabels) {
      log('settings round-trip FAILED: expected labels on after reload')
      // eslint-disable-next-line no-console
      console.log('[cue:sim] settings-roundtrip-fail expected=true')
    }
    await api.even.setStorage(PHASE_KEY, 'verify-off')
    await api.applyQuestionSettings({ speakerLabels: false, othersOnly: false })
    await api.even.setStorage(
      'cue:questions:v1',
      JSON.stringify({ speakerLabels: false, othersOnly: false }),
    )
    log('persisting speakerLabels=false; reloading')
    // eslint-disable-next-line no-console
    console.log('[cue:sim] persisting speakerLabels=false')
    window.setTimeout(() => { location.reload() }, 200)
    return true
  }
  if (phase === 'verify-off') {
    if (hydrated.speakerLabels) {
      log('settings round-trip FAILED: expected labels off after reload')
      // eslint-disable-next-line no-console
      console.log('[cue:sim] settings-roundtrip-fail expected=false')
    } else {
      // eslint-disable-next-line no-console
      console.log('[cue:sim] settings-roundtrip-ok')
    }
    await api.even.setStorage(PHASE_KEY, '')
    return true
  }
  return false
}

export async function installSimHarness(api: SimHarnessApi): Promise<void> {
  if (!isSimulatorTestMode() || installed) return
  installed = true
  harnessApi = api
  installFetchMock()

  await api.even.setStorage('cue:privacy-agreed:v1', '1')
  await api.even.setStorage('cue:worker-url:v1', SIM_WORKER_URL)
  await api.even.setStorage('cue:worker-token:v1', SIM_WORKER_TOKEN)
  api.rebuildTransport(SIM_WORKER_URL, SIM_WORKER_TOKEN)

  log(`ready worker=${SIM_WORKER_URL}`)

  const inPhase = await handleSettingsPhase(api)
  if (inPhase) return

  scenarioIndex = 0
  await prepareScenario(0)
}
