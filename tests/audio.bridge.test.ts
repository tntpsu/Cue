// End-to-end audio pipeline tests. Drives synthetic PCM through a fake
// bridge into transport.sendAudioFrame, mocks the Worker /healthz +
// /transcribe + /suggest responses, and asserts that the conversation
// renders correctly on the glasses.
//
// What this covers that transport.test.ts can't:
//   - The full main.ts state machine (toggleMic → startRealSession →
//     even.startMic frame handler → transport.sendAudioFrame).
//   - Diarization rendering: utterances flow into onTranscriptFrame,
//     appendTurn into the conversation buffer, [A]/[B] labels appear.
//   - Wearer-id filter: wearer's lines stay rendered with "(you)" but
//     are excluded from the /suggest transcript field.
//   - Trailing flush on mic-off catching the partial chunk.
//   - Calibrate-me anchoring wearer to the first detected speaker.
//
// The "PCM" is plain Uint8Array — transport.ts only counts bytes for
// chunking, never decodes. Diarization comes from the mocked worker
// response shape, not from real audio.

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
}

function createFakeBridge(initialBattery: number | undefined = 80): FakeBridge {
  let tapHandler: ((src: string) => void) | null = null
  let doubleTapHandler: ((src: string) => void) | null = null
  let foregroundHandler: (() => void) | null = null
  let frameHandler: ((frame: Uint8Array, role: string) => void) | null = null
  let lastRendered = ''
  let mic = false
  let frames = 0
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
    onMenuSelect: () => {},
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

const ORIGINAL_FETCH = globalThis.fetch

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
  document.body.innerHTML = ''
  vi.doUnmock('../src/even')
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// CHUNK_BYTES from transport.ts: 16000 sample-rate × 2 bytes × 2.5s = 80_000.
const CHUNK_BYTES = 80_000
const isTranscribe = (url: string) => new URL(url).pathname === '/transcribe'

describe('Cue preflight (virtual time, fake glasses and providers)', () => {
  const liveStorage = {
    'cue:privacy-agreed:v1': '1',
    'cue:worker-url:v1': 'https://cue-worker.tullaipsu.workers.dev',
    'cue:worker-token:v1': 'local-fixture-only',
    'cue:questions:v1': JSON.stringify({ only: true }),
  }
  const transcript = (text: string) => Response.json({ ok: true, text, utterances: [] })

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  it('runs for an hour, answering only fresh scripted questions and exporting metrics', async () => {
    let chunks = 0
    const calls: FakeFetchOpts['calls'] = []
    installFakeFetch({
      calls,
      transcribe: () => transcript(++chunks % 12 === 1 ? `What time is meeting ${Math.ceil(chunks / 12)}?` : ''),
    })
    await bootMocked(liveStorage)
    vi.useFakeTimers()
    fake.invokeTap()
    await vi.advanceTimersByTimeAsync(100)
    const pcm = new Uint8Array(CHUNK_BYTES)
    for (let i = 0; i < 720; i++) {
      fake.pumpFrame(pcm)
      await vi.advanceTimersByTimeAsync(5_000)
    }
    expect(fake.micActive()).toBe(true)
    expect(calls!.filter(c => c.url.endsWith('/suggest'))).toHaveLength(60)
    fake.invokeTap()
    await vi.advanceTimersByTimeAsync(100)
    const [metrics] = JSON.parse(await fake.runtime.getStorage('cue:metrics:v1'))
    expect(metrics.durationMs).toBeGreaterThanOrEqual(3_600_000)
    expect(metrics).toMatchObject({ sttRequests: 720, sttFailures: 0, questionsDetected: 60, questionsAnswered: 60, transcript: '' })
    expect(metrics.stt.samples).toBeGreaterThan(0)
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    document.querySelector<HTMLButtonElement>('#metrics-json')!.click()
    await vi.advanceTimersByTimeAsync(10)
    const exported = JSON.parse(document.querySelector<HTMLTextAreaElement>('#metrics-output')!.value)
    expect(exported.sessions[0]).toMatchObject({ questionsAnswered: 60 })
    expect(exported.sessions[0]).not.toHaveProperty('transcript')
    // No question was answered twice: every /suggest call carried a new meeting number.
    const asked = calls!.filter(c => c.url.endsWith('/suggest')).map(c => {
      const t = String((c.body as { transcript?: string })?.transcript ?? '')
      return [...t.matchAll(/meeting (\d+)\?/g)].at(-1)?.[1]
    })
    expect(new Set(asked).size).toBe(60)
  }, 30_000)

  it('warns during a network drop and clears the warning when captions recover', async () => {
    let online = false
    installFakeFetch({ transcribe: () => {
      if (!online) throw new TypeError('Load failed')
      return transcript('What is the recovery code?')
    } })
    await bootMocked(liveStorage)
    vi.useFakeTimers()
    fake.invokeTap()
    await vi.advanceTimersByTimeAsync(100)
    fake.pumpFrame(new Uint8Array(CHUNK_BYTES))
    await vi.advanceTimersByTimeAsync(4_100)
    fake.pumpFrame(new Uint8Array(CHUNK_BYTES))
    await vi.advanceTimersByTimeAsync(4_000)
    expect(fake.lastRender()).toContain('ERR no connection')
    online = true
    fake.pumpFrame(new Uint8Array(CHUNK_BYTES))
    await vi.advanceTimersByTimeAsync(10)
    expect(fake.lastRender()).toContain('What is the recovery code?')
    expect(fake.lastRender()).not.toContain('ERR no connection')
    expect(fake.micActive()).toBe(true)
  })

  it('applies retry cooldown to a dropped network request', async () => {
    let attempts = 0
    installFakeFetch({ transcribe: () => {
      attempts++
      throw new TypeError('Load failed')
    } })
    await bootMocked(liveStorage)
    vi.useFakeTimers()
    fake.invokeTap()
    await vi.advanceTimersByTimeAsync(100)
    fake.pumpFrame(new Uint8Array(CHUNK_BYTES))
    await vi.advanceTimersByTimeAsync(100)
    expect(attempts).toBe(1)
    fake.pumpFrame(new Uint8Array(CHUNK_BYTES))
    await vi.advanceTimersByTimeAsync(100)
    expect(attempts).toBe(1)
  })

  it('stops on loss of mic frames and can start again when the wearer taps', async () => {
    installFakeFetch({ transcribe: () => transcript('') })
    await bootMocked(liveStorage)
    vi.useFakeTimers()
    fake.invokeTap()
    await vi.advanceTimersByTimeAsync(100)
    expect(fake.micActive()).toBe(true)
    await vi.advanceTimersByTimeAsync(14_000)
    expect(fake.micActive()).toBe(false)
    expect(fake.lastRender()).toContain('Mic interrupted. Tap to restart.')
    fake.invokeForeground()
    fake.invokeTap()
    await vi.advanceTimersByTimeAsync(100)
    expect(fake.micActive()).toBe(true)
    expect(fake.lastRender()).not.toContain('Mic interrupted')
  })
})

describe('Cue audio pipeline (fake bridge + mocked worker)', () => {
  it('shows a soft cap on the glasses and phone without stopping live requests', async () => {
    const calls: FakeFetchOpts['calls'] = []
    installFakeFetch({ calls, utterancesQueue: [
      [{ speaker: 0, text: 'What time is the meeting?' }],
      [{ speaker: 0, text: 'Where are we meeting later tonight?' }],
    ] })
    await bootMocked({
      'cue:privacy-agreed:v1': '1',
      'cue:worker-url:v1': 'https://cue-worker.tullaipsu.workers.dev',
      'cue:worker-token:v1': 'test-bearer',
      'cue:cost-cap:v1': '0.0001',
      'cue:questions:v1': JSON.stringify({ detail: 'detailed' }),
    })
    vi.useFakeTimers()
    fake.invokeTap('glasses')
    await vi.advanceTimersByTimeAsync(100)
    fake.pumpFrame(new Uint8Array(CHUNK_BYTES))
    await vi.advanceTimersByTimeAsync(5000)
    expect(fake.lastRender()).toContain('Cost cap reached:')
    expect(document.querySelector('#metrics-cost-live')?.textContent).toContain('(partial)')
    expect(fake.micActive()).toBe(true)
    fake.pumpFrame(new Uint8Array(CHUNK_BYTES))
    await vi.advanceTimersByTimeAsync(5000)
    expect(calls!.filter(c => isTranscribe(c.url))).toHaveLength(2)
    expect(calls!.filter(c => c.url.endsWith('/suggest'))).toHaveLength(2)
    fake.invokeTap('glasses')
    await vi.advanceTimersByTimeAsync(100)
    expect(document.querySelector('#metrics-cost-live')?.textContent).toContain('Last session:')
    expect(fake.lastRender()).not.toContain('Cost cap reached:')
  })
  it('does not pay for the same transcript again while the room is quiet', async () => {
    const calls: Array<{ url: string; method: string }> = []
    installFakeFetch({ calls, utterancesQueue: [[{ speaker: 0, text: 'What would you like to talk about?' }]] })
    await bootMocked({ 'cue:worker-url:v1': 'https://cue-worker.tullaipsu.workers.dev',
      'cue:worker-token:v1': 'secret' })
    vi.useFakeTimers()
    try {
      fake.invokeTap('glasses')
      await vi.advanceTimersByTimeAsync(100)
      fake.pumpFrame(new Uint8Array(80_000))
      await vi.advanceTimersByTimeAsync(10_000)
      expect(calls.filter(c => c.url.endsWith('/suggest'))).toHaveLength(1)
    } finally { vi.useRealTimers() }
  })
  it('probes /healthz on mic-on when worker is configured', async () => {
    const calls: FakeFetchOpts['calls'] = []
    installFakeFetch({ calls })
    await bootMocked({
      'cue:privacy-agreed:v1': '1',
      'cue:worker-url:v1': 'https://cue-worker.tullaipsu.workers.dev',
      'cue:worker-token:v1': 'test-bearer',
    })
    fake.invokeTap('glasses')
    await new Promise(r => setTimeout(r, 50))
    const probed = calls!.some(c => c.url.endsWith('/healthz'))
    expect(probed).toBe(true)
  })

  it('chunks PCM into a /transcribe POST after CHUNK_BYTES bytes accumulate', async () => {
    const calls: FakeFetchOpts['calls'] = []
    installFakeFetch({
      calls,
      utterancesQueue: [
        [{ speaker: 0, text: 'how was your day' }],
      ],
    })
    await bootMocked({
      'cue:privacy-agreed:v1': '1',
      'cue:worker-url:v1': 'https://cue-worker.tullaipsu.workers.dev',
      'cue:worker-token:v1': 'test-bearer',
    })
    fake.invokeTap('glasses')
    await new Promise(r => setTimeout(r, 50))
    // 100KB > CHUNK_BYTES (80KB), so the threshold-flush fires once.
    fake.pumpFrames(10, 10_000)
    await new Promise(r => setTimeout(r, 50))
    const transcribeCalls = calls!.filter(c => isTranscribe(c.url))
    expect(transcribeCalls).toHaveLength(1)
    expect(transcribeCalls[0]!.bytes).toBeGreaterThanOrEqual(CHUNK_BYTES)
    expect(transcribeCalls[0]!.url).toContain('diarize=0')
  })

  it('renders [S1]/[S2] labels when Deepgram speaker labels are enabled', async () => {
    installFakeFetch({
      utterancesQueue: [
        [
          { speaker: 0, text: 'how was your day' },
          { speaker: 1, text: 'pretty good thanks' },
        ],
      ],
    })
    await bootMocked({
      'cue:privacy-agreed:v1': '1',
      'cue:worker-url:v1': 'https://cue-worker.tullaipsu.workers.dev',
      'cue:worker-token:v1': 'test-bearer',
      'cue:questions:v1': JSON.stringify({ speakerLabels: true }),
    })
    fake.invokeTap('glasses')
    await new Promise(r => setTimeout(r, 50))
    fake.pumpFrames(10, 10_000)
    // Wait long enough for fetch + onTranscript + paint to settle.
    await new Promise(r => setTimeout(r, 80))
    const out = fake.lastRender()
    expect(out).toMatch(/\[S1\] how was your day/)
    expect(out).toMatch(/\[S2\] pretty good/)
  })

  it('omits Deepgram labels by default', async () => {
    installFakeFetch({
      utterancesQueue: [[{ speaker: 0, text: 'how was your day' }, { speaker: 1, text: 'pretty good' }]],
    })
    await bootMocked({
      'cue:privacy-agreed:v1': '1',
      'cue:worker-url:v1': 'https://cue-worker.tullaipsu.workers.dev',
      'cue:worker-token:v1': 'test-bearer',
    })
    fake.invokeTap('glasses')
    await new Promise(r => setTimeout(r, 50))
    fake.pumpFrames(10, 10_000)
    await new Promise(r => setTimeout(r, 80))
    expect(fake.lastRender()).not.toMatch(/\[S[12]\]/)
  })

  // Frames pumped without a role are untagged, as on the phone mic, so the
  // picker's Deepgram id decides here. The v0.8.0 tests below cover the tag.
  it('marks the wearer with "(you)" and excludes wearer text from /suggest transcript', async () => {
    const calls: FakeFetchOpts['calls'] = []
    installFakeFetch({
      calls,
      utterancesQueue: [
        [
          { speaker: 0, text: 'I had a long day' },              // wearer
          { speaker: 1, text: 'tell me about the meeting' },     // other
        ],
      ],
    })
    await bootMocked({
      'cue:privacy-agreed:v1': '1',
      'cue:worker-url:v1': 'https://cue-worker.tullaipsu.workers.dev',
      'cue:worker-token:v1': 'test-bearer',
      'cue:wearer-speaker-id:v1': '0',  // I am speaker A
      'cue:questions:v1': JSON.stringify({ speakerLabels: true }),
    })
    fake.invokeTap('glasses')
    await new Promise(r => setTimeout(r, 50))
    fake.pumpFrames(10, 10_000)
    // Wait for transcribe + the silence-driven /suggest fire (sentence-final).
    await new Promise(r => setTimeout(r, 200))

    const out = fake.lastRender()
    expect(out).toMatch(/\[S1 \(you\)\] I had a long day/)
    expect(out).toMatch(/\[S2\] tell me about the meeting/)

    // /suggest payload now carries Me:/Them: labeled context so the LLM
    // knows what the wearer already said (was: wearer text excluded).
    const suggestCalls = calls!.filter(c => c.url.endsWith('/suggest'))
    expect(suggestCalls.length).toBeGreaterThanOrEqual(1)
    const lastSuggest = suggestCalls[suggestCalls.length - 1]!
    const transcript = (lastSuggest.body as { transcript: string }).transcript
    expect(transcript).toMatch(/Me: I had a long day/)
    expect(transcript).toMatch(/Them \[S2\]: tell me about the meeting/)
  })

  it('flushes a trailing partial chunk when mic is toggled off', async () => {
    const calls: FakeFetchOpts['calls'] = []
    installFakeFetch({
      calls,
      utterancesQueue: [
        [{ speaker: 0, text: 'short utterance before stop' }],
      ],
    })
    await bootMocked({
      'cue:privacy-agreed:v1': '1',
      'cue:worker-url:v1': 'https://cue-worker.tullaipsu.workers.dev',
      'cue:worker-token:v1': 'test-bearer',
    })
    fake.invokeTap('glasses')
    await new Promise(r => setTimeout(r, 50))
    // Pump less than CHUNK_BYTES but more than MIN_CHUNK_BYTES (16000).
    // 2 frames × 10000 = 20000 bytes — below threshold so no auto-flush
    // happens, but trailing flush on mic-off should send it.
    fake.pumpFrames(2, 10_000)
    await new Promise(r => setTimeout(r, 30))
    const before = calls!.filter(c => isTranscribe(c.url)).length
    expect(before).toBe(0) // no auto-flush yet
    // Tap again — mic off → trailing flush.
    fake.invokeTap('glasses')
    await new Promise(r => setTimeout(r, 80))
    const after = calls!.filter(c => isTranscribe(c.url)).length
    expect(after).toBe(1)
  })

  it('v0.8.0: the Even speaker tag marks the wearer with no picker set', async () => {
    const calls: FakeFetchOpts['calls'] = []
    installFakeFetch({
      calls,
      utterancesQueue: [
        [
          // Deepgram timing inside the 2.5 s chunk: first half self-tagged, second half other.
          { speaker: 0, text: 'I had a long day', start: 0.1, end: 1.1 },
          { speaker: 1, text: 'tell me about the meeting', start: 1.4, end: 2.4 },
        ],
      ],
    })
    await bootMocked({
      'cue:privacy-agreed:v1': '1',
      'cue:worker-url:v1': 'https://cue-worker.tullaipsu.workers.dev',
      'cue:worker-token:v1': 'test-bearer',
      'cue:wearer-speaker-id:v1': '-1',  // picker unset: only the tag can say who is who
      'cue:questions:v1': JSON.stringify({ speakerLabels: true }),
    })
    fake.invokeTap('glasses')
    await new Promise(r => setTimeout(r, 50))
    // 10_000 bytes = 312.5 ms per frame; the chunk flushes at 80_000 bytes.
    fake.pumpFrames(4, 10_000, 'self')
    fake.pumpFrames(6, 10_000, 'other')
    await new Promise(r => setTimeout(r, 200))

    const out = fake.lastRender()
    expect(out).toMatch(/\[S1 \(you\)\] I had a long day/)
    expect(out).toMatch(/\[S2\] tell me about the meeting/)
    const suggestCalls = calls!.filter(c => c.url.endsWith('/suggest'))
    expect(suggestCalls.length).toBeGreaterThanOrEqual(1)
    const transcript = (suggestCalls[suggestCalls.length - 1]!.body as { transcript: string }).transcript
    expect(transcript).toMatch(/Me: I had a long day/)
    expect(transcript).toMatch(/Them \[S2\]: tell me about the meeting/)
  })

  it('v0.8.0: the tag beats a wrong picker, and ids that restart per chunk do not confuse it', async () => {
    const calls: FakeFetchOpts['calls'] = []
    installFakeFetch({
      calls,
      utterancesQueue: [
        // Chunk 1: the other person spoke first, so they are speaker 0 here.
        [{ speaker: 0, text: 'how was the meeting', start: 0.1, end: 2.3 }],
        // Chunk 2: the wearer spoke first, so the wearer is speaker 0 here.
        [{ speaker: 0, text: 'it ran long again', start: 0.1, end: 2.3 }],
      ],
    })
    await bootMocked({
      'cue:privacy-agreed:v1': '1',
      'cue:worker-url:v1': 'https://cue-worker.tullaipsu.workers.dev',
      'cue:worker-token:v1': 'test-bearer',
      'cue:wearer-speaker-id:v1': '0',  // picker says A is me: wrong for chunk 1
      'cue:questions:v1': JSON.stringify({ speakerLabels: true }),
    })
    fake.invokeTap('glasses')
    await new Promise(r => setTimeout(r, 50))
    fake.pumpFrames(8, 10_000, 'other')
    await new Promise(r => setTimeout(r, 120))
    fake.pumpFrames(8, 10_000, 'self')
    await new Promise(r => setTimeout(r, 200))

    const out = fake.lastRender()
    expect(out).toMatch(/\[S1\] how was the meeting/)
    expect(out).toMatch(/\[S1 \(you\)\] it ran long again/)
    const suggestCalls = calls!.filter(c => c.url.endsWith('/suggest'))
    expect(suggestCalls.length).toBeGreaterThanOrEqual(1)
    const transcript = (suggestCalls[suggestCalls.length - 1]!.body as { transcript: string }).transcript
    expect(transcript).toMatch(/how was the meeting/)
    expect(transcript).not.toMatch(/it ran long again/)
  })

  it('v0.8.0: with the tag setting off, self-tagged frames change nothing', async () => {
    const calls: FakeFetchOpts['calls'] = []
    installFakeFetch({
      calls,
      utterancesQueue: [[{ speaker: 0, text: 'I had a long day today', start: 0.1, end: 2.3 }]],
    })
    await bootMocked({
      'cue:privacy-agreed:v1': '1',
      'cue:worker-url:v1': 'https://cue-worker.tullaipsu.workers.dev',
      'cue:worker-token:v1': 'test-bearer',
      'cue:wearer-speaker-id:v1': '-1',
      'cue:auto-wearer:v1': '0',
      'cue:questions:v1': JSON.stringify({ speakerLabels: true }),
    })
    fake.invokeTap('glasses')
    await new Promise(r => setTimeout(r, 50))
    fake.pumpFrames(10, 10_000, 'self')
    await new Promise(r => setTimeout(r, 200))

    expect(fake.lastRender()).toMatch(/\[S1\] I had a long day today/)
    const suggestCalls = calls!.filter(c => c.url.endsWith('/suggest'))
    expect(suggestCalls.length).toBeGreaterThanOrEqual(1)
    const transcript = (suggestCalls[suggestCalls.length - 1]!.body as { transcript: string }).transcript
    expect(transcript).toMatch(/I had a long day today/)
  })

  it('answers only timed other-speaker questions even with Deepgram labels off', async () => {
    const calls: FakeFetchOpts['calls'] = []
    installFakeFetch({
      calls,
      utterancesQueue: [
        [{ speaker: 0, text: 'Did I answer?', start: 0.1, end: 2.3 }],
        [{ speaker: 0, text: 'Is this untagged?', start: 0.1, end: 2.3 }],
        [{ speaker: 0, text: 'What time is the meeting?', start: 0.1, end: 2.3 }],
      ],
    })
    await bootMocked({
      'cue:privacy-agreed:v1': '1',
      'cue:worker-url:v1': 'https://cue-worker.tullaipsu.workers.dev',
      'cue:worker-token:v1': 'test-bearer',
      'cue:wearer-speaker-id:v1': '0',
      'cue:questions:v1': JSON.stringify({ othersOnly: true, speakerLabels: false }),
    })
    fake.invokeTap('glasses')
    await vi.waitFor(() => expect(fake.micActive()).toBe(true))
    for (const [index, role] of ['self', 'unknown', 'other'].entries()) {
      fake.pumpFrames(8, 10_000, role)
      await vi.waitFor(() => expect(calls!.filter(c => c.url.endsWith('/transcribe?diarize=0'))).toHaveLength(index + 1))
    }
    await vi.waitFor(() => expect(calls!.filter(c => c.url.endsWith('/suggest'))).toHaveLength(1))
    expect(calls!.find(c => c.url.endsWith('/suggest'))?.body).toMatchObject({ transcript: expect.stringContaining('Question to answer:\nWhat time is the meeting?') })
    expect(fake.lastRender()).toContain('[OTHER] What time is the meeting?')
    expect(fake.lastRender()).not.toContain('[S1]')
  })

  it('calibrate-me anchors wearer to first detected speaker', async () => {
    installFakeFetch({
      utterancesQueue: [
        [
          { speaker: 1, text: 'this is me speaking' },  // first speech → wearer
        ],
      ],
    })
    await bootMocked({
      'cue:privacy-agreed:v1': '1',
      'cue:worker-url:v1': 'https://cue-worker.tullaipsu.workers.dev',
      'cue:worker-token:v1': 'test-bearer',
      'cue:calibrating:v1': '1',  // user just tapped Calibrate me
      'cue:wearer-speaker-id:v1': '-1', // none yet
      'cue:questions:v1': JSON.stringify({ speakerLabels: true }),
    })
    fake.invokeTap('glasses')
    await new Promise(r => setTimeout(r, 50))
    fake.pumpFrames(10, 10_000)
    await new Promise(r => setTimeout(r, 100))

    // Speaker B's line should now be marked "(you)".
    expect(fake.lastRender()).toMatch(/\[S2 \(you\)\] this is me speaking/)
    // And the wearer-speaker-id should have been persisted.
    expect(await fake.runtime.getStorage('cue:wearer-speaker-id:v1')).toBe('1')
  })

  it('others-only drops self-tagged words before question detection, with full-text fallback', async () => {
    const calls: FakeFetchOpts['calls'] = []
    installFakeFetch({
      calls,
      utterancesQueue: [
        [{ speaker: 0, text: 'I think what time is the meeting?', start: 0.1, end: 2.3 }],
      ],
      wordsQueue: [[
        { word: 'I', start: 0.1, end: 0.3 },
        { word: 'think', start: 0.35, end: 0.7 },
        { word: 'what', start: 1.0, end: 1.2 },
        { word: 'time', start: 1.25, end: 1.5 },
        { word: 'is', start: 1.55, end: 1.7 },
        { word: 'the', start: 1.75, end: 1.9 },
        { word: 'meeting?', start: 1.95, end: 2.3 },
      ]],
    })
    await bootMocked({
      'cue:privacy-agreed:v1': '1',
      'cue:worker-url:v1': 'https://cue-worker.tullaipsu.workers.dev',
      'cue:worker-token:v1': 'test-bearer',
      'cue:questions:v1': JSON.stringify({ othersOnly: true, speakerLabels: false }),
    })
    fake.invokeTap('glasses')
    await vi.waitFor(() => expect(fake.micActive()).toBe(true))
    // First ~800 ms self (covers "I think"), rest other (the question).
    fake.pumpFrames(3, 10_000, 'self')
    fake.pumpFrames(5, 10_000, 'other')
    await vi.waitFor(() => expect(calls!.filter(c => c.url.endsWith('/suggest'))).toHaveLength(1))
    expect(calls!.find(c => c.url.endsWith('/suggest'))?.body).toMatchObject({
      transcript: expect.stringMatching(/what time is the meeting/i),
    })
    expect(JSON.stringify(calls!.find(c => c.url.endsWith('/suggest'))?.body)).not.toMatch(/"I think/)
  })
})


// ---------------------------------------------------------------------------
// Pre-push coverage: the "untested" checklist from the v0.8.8 field-test prep.
// Everything here runs against the real main.ts on the fake bridge; nothing
// reaches a network or a microphone.
// ---------------------------------------------------------------------------

const WORKER = 'https://cue-worker.tullaipsu.workers.dev'
const LIVE = {
  'cue:privacy-agreed:v1': '1',
  'cue:worker-url:v1': WORKER,
  'cue:worker-token:v1': 'local-fixture-only',
}
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel)!

function setValue(sel: string, value: string): void {
  const el = $<HTMLInputElement | HTMLSelectElement>(sel)
  el.value = value
  el.dispatchEvent(new Event('change'))
}

describe('first-run setup (keys and Worker) never opens the mic', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  function installProviderFetch(llmStatus: number, hosts: string[]): void {
    globalThis.fetch = (async (input: string | URL) => {
      const url = new URL(typeof input === 'string' ? input : input.toString())
      hosts.push(url.host)
      if (url.host === 'api.deepgram.com') return json({ results: { channels: [{ alternatives: [{ transcript: '' }] }] } })
      if (url.host === 'api.openai.com') {
        return llmStatus === 200 ? json({ choices: [{ message: { content: 'OK' } }] }) : json({ error: { message: 'bad key' } }, llmStatus)
      }
      throw new TypeError('unexpected host ' + url.host)
    }) as unknown as typeof fetch
  }

  it('verifies valid keys against both providers, saves them, and never starts the mic', async () => {
    const hosts: string[] = []
    installProviderFetch(200, hosts)
    await bootMocked({ 'cue:privacy-agreed:v1': '1' })
    const startMic = vi.spyOn(fake.runtime, 'startMic')
    setValue('#llm-provider', 'openai')
    setValue('#llm-key', 'sk-test-fixture-key')
    setValue('#deepgram-key', 'dg-test-fixture-key')
    $<HTMLButtonElement>('#save-keys').click()
    await vi.waitFor(() => expect($('#keys-status').textContent).toContain('Both connections verified'))
    expect(hosts).toEqual(['api.deepgram.com', 'api.openai.com'])
    expect(startMic).not.toHaveBeenCalled()
    expect(fake.micActive()).toBe(false)
    expect(fake.storage['cue:direct-keys:v2'] ?? fake.storage['cue:llm-key:v1']).toBeTruthy()
    expect(fake.lastRender()).toContain('Provider keys verified.')
    expect(fake.lastRender()).not.toContain('LIVE')
  })

  it('rejects an invalid key with a visible error, stores nothing, and never starts the mic', async () => {
    const hosts: string[] = []
    installProviderFetch(401, hosts)
    await bootMocked({ 'cue:privacy-agreed:v1': '1' })
    const startMic = vi.spyOn(fake.runtime, 'startMic')
    setValue('#llm-provider', 'openai')
    setValue('#llm-key', 'sk-test-wrong-key')
    setValue('#deepgram-key', 'dg-test-fixture-key')
    $<HTMLButtonElement>('#save-keys').click()
    await vi.waitFor(() => expect($('#keys-status').style.color).toBe('rgb(204, 0, 0)'))
    expect($('#keys-status').textContent).toMatch(/OpenAI|key/i)
    expect($('#keys-status').textContent).not.toContain('sk-test-wrong-key')
    expect(fake.lastRender()).toContain('Key check failed. See phone settings.')
    expect(fake.storage['cue:direct-keys:v2'] ?? '').not.toContain('sk-test-wrong-key')
    expect(fake.storage['cue:llm-key:v1'] ?? '').toBe('')
    expect(startMic).not.toHaveBeenCalled()
    expect(fake.micActive()).toBe(false)
  })

  it('refuses a Worker URL outside the whitelist without any request', async () => {
    const calls: FakeFetchOpts['calls'] = []
    installFakeFetch({ calls })
    await bootMocked({ 'cue:privacy-agreed:v1': '1' })
    setValue('#worker-url', 'https://evil.example.com')
    setValue('#worker-token', 'tok')
    $<HTMLButtonElement>('#save-worker').click()
    await vi.waitFor(() => expect($('#worker-status').textContent).toContain('Enter an allowed Worker URL'))
    expect(calls).toHaveLength(0)
    expect(fake.storage['cue:worker-url:v1'] ?? '').toBe('')
  })

  it('an unreachable Worker fails the mic tap cleanly without opening the mic', async () => {
    let probes = 0
    globalThis.fetch = (async (input: string | URL) => {
      if (String(input).endsWith('/healthz')) probes++
      throw new TypeError('Load failed')
    }) as unknown as typeof fetch
    await bootMocked({ 'cue:privacy-agreed:v1': '1' })
    const startMic = vi.spyOn(fake.runtime, 'startMic')
    setValue('#worker-url', WORKER)
    setValue('#worker-token', 'local-fixture-only')
    $<HTMLButtonElement>('#save-worker').click()
    await vi.waitFor(() => expect($('#worker-status').textContent).toContain('Saved'))
    expect(probes).toBe(0) // saving does not touch the network
    fake.invokeTap()
    await vi.waitFor(() => expect(fake.lastRender()).toContain('Worker unavailable. Check phone setup.'))
    expect(probes).toBe(1)
    expect(startMic).not.toHaveBeenCalled()
    expect(fake.micActive()).toBe(false)
    expect($('#status').textContent).toContain('Worker unavailable')
  })
})

describe('settings survive a reload (fresh main.ts boot over the same storage)', () => {
  beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}) })

  it('re-hydrates question, detail, labels, cost cap, idle and Worker settings', async () => {
    installFakeFetch({})
    await bootMocked({ 'cue:privacy-agreed:v1': '1' })
    setValue('#cost-cap', '0.25')
    setValue('#idle-auto-pause-min', '3')
    $<HTMLButtonElement>('#save-idle').click()
    setValue('#worker-url', WORKER)
    setValue('#worker-token', 'local-fixture-only')
    $<HTMLButtonElement>('#save-worker').click()
    const persisted = JSON.stringify({ only: true, detail: 'medium', speakerLabels: true, othersOnly: true, sensitivity: 'high' })
    await vi.waitFor(() => expect(fake.storage['cue:worker-token:v1']).toBe('local-fixture-only'))
    const snapshot = { ...fake.storage, 'cue:questions:v1': persisted }
    expect(snapshot['cue:cost-cap:v1']).toBe('0.25')

    await bootMocked(snapshot)
    expect($<HTMLInputElement>('#cost-cap').value).toBe('0.25')
    expect($<HTMLInputElement>('#idle-auto-pause-min').value).toBe('3')
    expect($<HTMLInputElement>('#worker-url').value).toBe(WORKER)
    expect($<HTMLSelectElement>('#answer-detail').value).toBe('medium')
    const checked = [...document.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].filter(c => c.checked).map(c => c.id)
    expect(checked).toEqual(expect.arrayContaining(['speaker-labels', 'others-only']))
    expect(fake.lastRender()).toContain('live ready')
  })
})

describe('network drop, cooldown backoff and recovery', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  it('backs off 2s, 4s, 8s, 16s, then caps at 30s while the network stays down', async () => {
    const attemptsAt: number[] = []
    installFakeFetch({ transcribe: () => { attemptsAt.push(Date.now()); throw new TypeError('Load failed') } })
    await bootMocked(LIVE)
    vi.useFakeTimers()
    fake.invokeTap()
    await vi.advanceTimersByTimeAsync(100)
    const pcm = new Uint8Array(CHUNK_BYTES)
    for (let t = 0; t < 95_000; t += 250) {
      fake.pumpFrame(pcm)
      await vi.advanceTimersByTimeAsync(250)
    }
    const gaps = attemptsAt.slice(1).map((t, i) => t - attemptsAt[i]!)
    expect(gaps.length).toBeGreaterThanOrEqual(5)
    const expected = [2000, 4000, 8000, 16000, 30000]
    expected.forEach((min, i) => {
      expect(gaps[i]!).toBeGreaterThanOrEqual(min)
      expect(gaps[i]!).toBeLessThan(min + 1000)
    })
    expect(fake.lastRender()).toContain('ERR no connection')
    expect($('#status').textContent).toContain('Transcription failing')
    expect(fake.micActive()).toBe(true)
  })

  it('recovers on the next good chunk and resets the backoff', async () => {
    let online = false
    const attemptsAt: number[] = []
    installFakeFetch({ transcribe: () => {
      attemptsAt.push(Date.now())
      if (!online) throw new TypeError('Load failed')
      return Response.json({ ok: true, text: 'Are we back online?', utterances: [] })
    } })
    await bootMocked(LIVE)
    vi.useFakeTimers()
    fake.invokeTap()
    await vi.advanceTimersByTimeAsync(100)
    const pcm = new Uint8Array(CHUNK_BYTES)
    for (let t = 0; t < 10_000; t += 250) { fake.pumpFrame(pcm); await vi.advanceTimersByTimeAsync(250) }
    expect(fake.lastRender()).toContain('ERR no connection')
    online = true
    for (let t = 0; t < 10_000; t += 250) { fake.pumpFrame(pcm); await vi.advanceTimersByTimeAsync(250) }
    expect(fake.lastRender()).not.toContain('ERR no connection')
    expect(fake.lastRender()).toContain('Are we back online?')
    expect($('#status').textContent).not.toContain('Transcription failing')
    // After recovery a fresh drop starts the ladder again at 2 s, not 30 s.
    online = false
    const before = attemptsAt.length
    for (let t = 0; t < 4_000; t += 250) { fake.pumpFrame(pcm); await vi.advanceTimersByTimeAsync(250) }
    const after = attemptsAt.slice(before)
    expect(after.length).toBeGreaterThanOrEqual(2)
    expect(after[1]! - after[0]!).toBeLessThan(3000)
  })
})

describe('mic permission, interruption and stopping mid-transcription', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  it('mic permission denied: no session, a glasses notice, and no uploads', async () => {
    const calls: FakeFetchOpts['calls'] = []
    installFakeFetch({ calls })
    await bootMocked(LIVE)
    fake.runtime.startMic = async () => false
    fake.invokeTap()
    await vi.waitFor(() => expect(fake.lastRender()).toContain('Mic unavailable. Check permissions.'))
    expect(fake.micActive()).toBe(false)
    expect(fake.lastRender()).not.toContain('LIVE')
    expect(calls!.filter(c => isTranscribe(c.url))).toHaveLength(0)
    // The next tap retries cleanly once permission is granted.
    fake.runtime.startMic = async (h) => { void h; return true }
    fake.invokeTap()
    await vi.waitFor(() => expect(fake.lastRender()).toContain('LIVE'))
  })

  it('stopping while a transcription is in flight ends cleanly and the late reply never repaints the session', async () => {
    let release: (r: Response) => void = () => {}
    const calls: FakeFetchOpts['calls'] = []
    installFakeFetch({ calls, transcribe: () => new Promise<Response>(r => { release = r }) })
    await bootMocked(LIVE)
    vi.useFakeTimers()
    fake.invokeTap()
    await vi.advanceTimersByTimeAsync(100)
    fake.pumpFrame(new Uint8Array(CHUNK_BYTES))
    await vi.advanceTimersByTimeAsync(50)
    expect(calls!.filter(c => isTranscribe(c.url))).toHaveLength(1)
    fake.invokeTap() // stop while the POST is pending
    await vi.advanceTimersByTimeAsync(100)
    expect(fake.micActive()).toBe(false)
    release(Response.json({ ok: true, text: 'What is the late answer?', utterances: [] }))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(fake.micActive()).toBe(false)
    expect(fake.lastRender()).not.toContain('LIVE')
    expect(calls!.filter(c => c.url.endsWith('/suggest'))).toHaveLength(0)
    // A new session starts clean (no stale late transcript on screen).
    fake.invokeTap()
    await vi.advanceTimersByTimeAsync(100)
    expect(fake.micActive()).toBe(true)
    expect(fake.lastRender()).not.toContain('late answer')
  })

  it('idle auto-pause stops the mic after the configured quiet minutes', async () => {
    installFakeFetch({ transcribe: () => Response.json({ ok: true, text: '', utterances: [] }) })
    await bootMocked({ ...LIVE, 'cue:idle-auto-pause-min:v1': '1' })
    vi.useFakeTimers()
    fake.invokeTap()
    await vi.advanceTimersByTimeAsync(100)
    for (let t = 0; t < 70_000; t += 2_500) {
      fake.pumpFrame(new Uint8Array(CHUNK_BYTES))
      await vi.advanceTimersByTimeAsync(2_500)
    }
    expect(fake.micActive()).toBe(false)
    expect(fake.lastRender()).toContain('Auto-paused after 1 min idle')
  })
})

describe('cost display resets with each session', () => {
  beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}) })

  it('cap warning shows on glasses and phone, then a new session starts at zero without it', async () => {
    installFakeFetch({ utterancesQueue: [[{ speaker: 0, text: 'What time is the meeting?' }]] })
    await bootMocked({ ...LIVE, 'cue:cost-cap:v1': '0.0001' })
    vi.useFakeTimers()
    fake.invokeTap()
    await vi.advanceTimersByTimeAsync(100)
    fake.pumpFrame(new Uint8Array(CHUNK_BYTES))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(fake.lastRender()).toContain('Cost cap reached:')
    expect($('#metrics-cost-live').textContent).toContain('Cost cap reached:')
    fake.invokeTap()
    await vi.advanceTimersByTimeAsync(100)
    expect($('#metrics-cost-live').textContent).toContain('Last session:')
    fake.invokeTap()
    await vi.advanceTimersByTimeAsync(1_100)
    expect(fake.lastRender()).toContain('Cost: $0.0000 est.')
    expect(fake.lastRender()).not.toContain('Cost cap reached')
    expect($('#metrics-cost-live').textContent).toContain('Cost: $0.0000 est.')
  })
})

describe('metrics export and transcript privacy', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    URL.createObjectURL ??= (() => 'blob:x') as typeof URL.createObjectURL
    URL.revokeObjectURL ??= (() => {}) as typeof URL.revokeObjectURL
  })

  async function oneSession(text: string): Promise<void> {
    installFakeFetch({ transcribe: () => Response.json({ ok: true, text, utterances: [] }) })
    fake.invokeTap()
    await vi.advanceTimersByTimeAsync(100)
    fake.pumpFrame(new Uint8Array(CHUNK_BYTES))
    await vi.advanceTimersByTimeAsync(5_000)
    fake.invokeTap()
    await vi.advanceTimersByTimeAsync(200)
  }

  async function exportAs(format: 'json' | 'csv'): Promise<string> {
    $<HTMLButtonElement>('#metrics-' + format).click()
    await vi.advanceTimersByTimeAsync(20)
    return $<HTMLTextAreaElement>('#metrics-output').value
  }

  it('keeps transcripts out of storage and both exports until opted in, then clears them', async () => {
    await bootMocked(LIVE)
    vi.useFakeTimers()
    await oneSession('Where did you grow up exactly?')
    expect(fake.storage['cue:metrics:v1']).not.toContain('grow up')
    const json1 = JSON.parse(await exportAs('json'))
    expect(json1.sessions).toHaveLength(1)
    expect(JSON.stringify(json1)).not.toContain('grow up')
    expect(json1.sessions[0]).not.toHaveProperty('transcript')
    const csv1 = await exportAs('csv')
    expect(csv1.split(/\r?\n/)).toHaveLength(2)
    expect(csv1.split(/\r?\n/)[0]).not.toContain('transcript')
    expect(csv1).not.toContain('grow up')

    $<HTMLInputElement>('#metrics-transcript').click() // opt in
    await oneSession('What is your favorite trail?')
    expect(fake.storage['cue:metrics:v1']).toContain('favorite trail')
    expect(await exportAs('json')).toContain('favorite trail')
    const csv2 = await exportAs('csv')
    expect(csv2.split(/\r?\n/)[0]).toContain('transcript')
    expect(csv2).toContain('favorite trail')

    $<HTMLButtonElement>('#metrics-clear').click()
    await vi.advanceTimersByTimeAsync(20)
    expect(JSON.parse(fake.storage['cue:metrics:v1']!)).toEqual([])
    expect($<HTMLTextAreaElement>('#metrics-output').value).toBe('')
    expect($<HTMLTextAreaElement>('#metrics-output').hidden).toBe(true)
  })

  it('session history clear removes stored transcripts', async () => {
    await bootMocked(LIVE)
    vi.useFakeTimers()
    await oneSession('Do you want to grab coffee later?')
    expect(fake.storage['cue:session-history:v1'] ?? '').toContain('grab coffee')
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    $<HTMLButtonElement>('#session-history-clear').click()
    await vi.advanceTimersByTimeAsync(20)
    expect(fake.storage['cue:session-history:v1'] ?? '[]').not.toContain('grab coffee')
  })
})
