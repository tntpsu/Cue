/// <reference types="vitest/globals" />
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface FakeRuntime {
  render: (text: string, force?: boolean, onAck?: () => void) => Promise<void>
  onTap: (h: (src: string) => void) => void
  onSwipe: (h: (dir: string, src: string) => void) => void
  onDoubleTap: (h: (src: string) => void) => void
  onForeground: (h: () => void) => void
  onMenuSelect: (h: (id: number) => void) => void
  startMic: (h: (frame: Uint8Array, role: string) => void) => Promise<boolean>
  stopMic: () => Promise<void>
  exitApp: () => Promise<void>
  getStorage: (k: string) => Promise<string>
  setStorage: (k: string, v: string) => Promise<boolean>
  getBatteryLevel: () => Promise<number | undefined>
  getMicSource: () => 'glasses' | 'phone' | null
  getAudioStats: () => { frames: number; self: number; other: number; unknown: number; dropped: number }
  getDirectionStats: () => Map<number | 'none', { self: number; other: number; unknown: number }>
}

interface FakeBridge {
  runtime: FakeRuntime
  invokeTap: (src?: string) => void
  invokeDoubleTap: (src?: string) => void
  invokeForeground: () => void
  lastRender: () => string
  micActive: () => boolean
  /** Pump one PCM frame to whatever handler main.ts registered via even.startMic. */
  pumpFrame: (frame: Uint8Array, role?: string) => void
  /** Pump a sequence of N frames each `bytes` long, all tagged `role` (default: untagged, as on the phone mic). */
  pumpFrames: (count: number, bytes: number, role?: string) => void
  /** Raw Even storage, for persistence and privacy assertions. */
  storage: Record<string, string>
  invokeMenu: (id: number) => void
}

function createFakeBridge(initialBattery: number | undefined = 80): FakeBridge {
  let tapHandler: ((src: string) => void) | null = null
  let doubleTapHandler: ((src: string) => void) | null = null
  let foregroundHandler: (() => void) | null = null
  let frameHandler: ((frame: Uint8Array, role: string) => void) | null = null
  let lastRendered = ''
  let mic = false
  let frames = 0
  let menuHandler: ((id: number) => void) | null = null
  const battery = initialBattery
  const storage: Record<string, string> = {}

  const runtime: FakeRuntime = {
    render: async (text, force, onAck) => {
      if (!force && text === lastRendered) return
      lastRendered = text
      onAck?.()
    },
    onTap: h => { tapHandler = h },
    onSwipe: () => {},
    onDoubleTap: h => { doubleTapHandler = h },
    onForeground: h => { foregroundHandler = h },
    onMenuSelect: h => { menuHandler = h },
    startMic: async (h: (frame: Uint8Array, role: string) => void) => {
      mic = true
      frames = 0
      frameHandler = h
      return true
    },
    stopMic: async () => { mic = false; frameHandler = null },
    exitApp: async () => {},
    getStorage: async k => storage[k] ?? '',
    setStorage: async (k, v) => { storage[k] = v; return true },
    getBatteryLevel: async () => battery,
    getMicSource: () => (mic ? 'glasses' : null),
    getAudioStats: () => ({ frames, self: 0, other: 0, unknown: 0, dropped: 0 }),
    getDirectionStats: () => new Map(),
  }
  return {
    runtime,
    storage,
    invokeMenu: (id: number) => menuHandler?.(id),
    invokeTap: (src = 'glasses') => tapHandler?.(src),
    invokeDoubleTap: (src = 'glasses') => doubleTapHandler?.(src),
    invokeForeground: () => foregroundHandler?.(),
    lastRender: () => lastRendered,
    micActive: () => mic,
    pumpFrame: (frame: Uint8Array, role = 'unknown') => {
      if (!frameHandler) return
      frames++
      frameHandler(frame, role)
    },
    pumpFrames: (count: number, bytes: number, role = 'unknown') => {
      for (let i = 0; i < count; i++) {
        // Deterministic non-zero bytes so any byte-count assertion is meaningful.
        const f = new Uint8Array(bytes)
        for (let j = 0; j < bytes; j++) f[j] = (i + j) & 0xff
        if (frameHandler) {
          frames++
          frameHandler(f, role)
        }
      }
    },
  }
}

interface FakeFetchOpts {
  transcribe?: () => Response | Promise<Response>
  /** Per-call utterances to return in order. After exhausted, returns text-only. */
  utterancesQueue?: Array<Array<{ speaker: number; text: string; confidence?: number; start?: number; end?: number }>>
  /** Optional Deepgram word timings, parallel to utterancesQueue. */
  wordsQueue?: Array<Array<{ word: string; start: number; end: number }>>
  /** Suggestions to return on /suggest. Defaults to a static triple. */
  suggestions?: string[]
  /** Captures every transcribe + suggest call so tests can assert. */
  calls?: Array<{ url: string; method: string; body?: unknown; bytes?: number }>
}

function installFakeFetch(opts: FakeFetchOpts): void {
  const transcribeQueue = opts.utterancesQueue ? [...opts.utterancesQueue] : []
  const wordsQueue = opts.wordsQueue ? [...opts.wordsQueue] : []
  const suggestions = opts.suggestions ?? ['Ask follow-up.', 'Mirror back.', 'Pivot to next topic.']
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString()
    const method = init?.method ?? 'GET'
    if (url.endsWith('/healthz')) {
      opts.calls?.push({ url, method })
      return new Response('ok', { status: 200 })
    }
    if (new URL(url).pathname === '/transcribe') {
      const body = init?.body as Blob | undefined
      const bytes = body ? body.size : 0
      opts.calls?.push({ url, method, bytes })
      if (opts.transcribe) return opts.transcribe()
      const utts = transcribeQueue.shift() ?? []
      const words = wordsQueue.shift()
      const joined = utts.map(u => u.text).join(' ').trim()
      return new Response(
        JSON.stringify({
          ok: true,
          text: joined || 'sample transcript',
          utterances: utts.map(u => ({ ...u, confidence: u.confidence ?? 0.9 })),
          ...(words ? { words } : {}),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    if (url.endsWith('/suggest')) {
      const body = init?.body ? JSON.parse(init.body as string) : null
      opts.calls?.push({ url, method, body })
      return new Response(
        JSON.stringify({ ok: true, suggestions }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    return new Response('not found', { status: 404 })
  }) as unknown as typeof fetch
}

let fake: FakeBridge

async function bootMocked(initialStorage: Record<string, string> = {}): Promise<void> {
  vi.resetModules()
  fake = createFakeBridge()

  // Pre-populate both bridge storage and localStorage fallback so
  // bootstrap reads are robust to ordering.
  for (const [k, v] of Object.entries(initialStorage)) {
    await fake.runtime.setStorage(k, v)
  }
  const lsStore = { ...initialStorage }
  globalThis.localStorage = {
    getItem: (k: string) => lsStore[k] ?? null,
    setItem: (k: string, v: string) => { lsStore[k] = v },
    removeItem: (k: string) => { delete lsStore[k] },
    clear: () => { for (const k of Object.keys(lsStore)) delete lsStore[k] },
    key: (i: number) => Object.keys(lsStore)[i] ?? null,
    get length() { return Object.keys(lsStore).length },
  } as Storage

  vi.doMock('../src/even', () => ({
    connectEvenRuntime: vi.fn(() => Promise.resolve(fake.runtime)),
  }))

  document.body.innerHTML = '<div id="app"></div>'
  // @ts-expect-error — define is normally injected by Vite at build time
  globalThis.__APP_VERSION__ = '0.0.0-test'

  await import('../src/main')
  await new Promise(r => setTimeout(r, 60))
}

const BASE = {
  'cue:privacy-agreed:v1': '1',
  'cue:worker-url:v1': 'https://cue-worker.tullaipsu.workers.dev',
  'cue:worker-token:v1': 'test-bearer',
  'cue:wearer-speaker-id:v1': '-1',
}
const status = () => document.querySelector<HTMLParagraphElement>('#calibrate-status')!.textContent ?? ''
const clickCalibrate = () => document.querySelector<HTMLButtonElement>('#calibrate-me')!.click()
const settle = (ms = 60) => new Promise(r => setTimeout(r, ms))
const tick = async (el: HTMLInputElement, on: boolean) => { el.checked = on; el.dispatchEvent(new Event('change')); await settle() }
const labelsBox = () => document.querySelector<HTMLInputElement>('#speaker-labels')!
const othersBox = () => document.querySelector<HTMLInputElement>('#others-only')!
async function startMic() { fake.invokeTap('glasses'); await vi.waitFor(() => expect(fake.micActive()).toBe(true)); await settle() }

afterEach(() => { document.body.innerHTML = ''; vi.restoreAllMocks(); vi.doUnmock('../src/even') })

describe('Calibrate me never arms silently when it cannot save', () => {
  it('idle, Deepgram speaker labels off (default): phone button does not arm and explains', async () => {
    installFakeFetch({})
    await bootMocked({ ...BASE })
    clickCalibrate()
    await settle()
    expect(status()).toContain('Turn on Deepgram speaker labels before calibrating')
    expect(status()).not.toContain('Listening for your voice')
    expect(fake.lastRender()).toContain('Calibrate: turn on Deepgram speaker labels')
    expect(await fake.runtime.getStorage('cue:calibrating:v1')).not.toBe('1')
  })

  it('idle, glasses hold-menu Calibrate me with labels off: does not arm and explains', async () => {
    installFakeFetch({})
    await bootMocked({ ...BASE })
    fake.invokeMenu(20)
    await settle()
    expect(status()).toContain('Turn on Deepgram speaker labels before calibrating')
    expect(fake.lastRender()).toContain('Calibrate: turn on Deepgram speaker labels')
    expect(await fake.runtime.getStorage('cue:calibrating:v1')).not.toBe('1')
  })

  it('idle, confirmed-other mode on: does not arm and explains', async () => {
    installFakeFetch({})
    await bootMocked({ ...BASE })
    await tick(labelsBox(), true)
    await tick(othersBox(), true)
    clickCalibrate()
    await settle()
    expect(status()).toContain("Calibrate me isn't used in confirmed-other mode (uses G2 speaker tag).")
    expect(fake.lastRender()).toContain('Calibrate n/a: confirmed-other uses G2 tag')
    expect(await fake.runtime.getStorage('cue:calibrating:v1')).not.toBe('1')
  })

  it('mic running with speaker labels off for this session: does not arm, says restart mic', async () => {
    installFakeFetch({})
    await bootMocked({ ...BASE })
    await startMic()
    await tick(labelsBox(), true) // toggled after mic start; session still has labels off
    clickCalibrate()
    await settle()
    expect(status()).toContain('restart the mic before calibrating')
    expect(fake.lastRender()).toContain('Calibrate: turn on Deepgram labels, restart mic')
    expect(await fake.runtime.getStorage('cue:calibrating:v1')).not.toBe('1')
  })

  it('mic running in confirmed-other mode: does not arm', async () => {
    installFakeFetch({})
    await bootMocked({ ...BASE, 'cue:questions:v1': JSON.stringify({ othersOnly: true, speakerLabels: true }) })
    await startMic()
    fake.invokeMenu(20)
    await settle()
    expect(status()).toContain('confirmed-other mode')
    expect(fake.lastRender()).toContain('Calibrate n/a: confirmed-other uses G2 tag')
    expect(await fake.runtime.getStorage('cue:calibrating:v1')).not.toBe('1')
  })

  it('labels on, confirmed-other off: arms and anchors wearer on next utterance', async () => {
    installFakeFetch({ utterancesQueue: [[{ speaker: 1, text: 'this is me speaking' }]] })
    await bootMocked({ ...BASE, 'cue:questions:v1': JSON.stringify({ speakerLabels: true }) })
    await startMic()
    clickCalibrate()
    await settle()
    expect(status()).toContain('Listening for your voice')
    expect(fake.lastRender()).toContain('Calibrating: say "this is me"')
    expect(await fake.runtime.getStorage('cue:calibrating:v1')).toBe('1')
    fake.pumpFrames(10, 10_000)
    await vi.waitFor(async () => expect(await fake.runtime.getStorage('cue:wearer-speaker-id:v1')).toBe('1'))
    expect(fake.lastRender()).toMatch(/\[S2 \(you\)\] this is me speaking/)
    expect(status()).toContain('Got it: S2 is your fallback label.')
  })

  it('idle with labels on: arms, and the armed flag survives starting the mic', async () => {
    installFakeFetch({})
    await bootMocked({ ...BASE })
    await tick(labelsBox(), true)
    clickCalibrate()
    await settle()
    expect(status()).toContain('Listening for your voice')
    expect(fake.lastRender()).toContain('Calibrating: tap for mic, say "this is me"')
    expect(await fake.runtime.getStorage('cue:calibrating:v1')).toBe('1')
  })
})
