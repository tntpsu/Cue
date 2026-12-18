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
  'cue:wearer-speaker-id:v1': '0',
  'cue:questions:v1': JSON.stringify({ speakerLabels: true }),
}
const settle = (ms = 60) => new Promise(r => setTimeout(r, ms))

interface DirectCall { host: string; maxTokens?: number; system: string; user: string }
const directCalls: DirectCall[] = []
interface Seen { transcript: string; customPrompt?: string; maxTokens?: number }
/** Fake fetch returning alternating wearer (S1) / other (S2) utterances per chunk. */
function installFetch(opts: { summaryFails?: boolean; summaryDelayMs?: number } = {}) {
  const suggests: Seen[] = []
  let chunk = 0
  directCalls.length = 0
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString()
    if (url.endsWith('/healthz')) return new Response('ok', { status: 200 })
    if (new URL(url).pathname === '/transcribe') {
      const i = chunk++
      const speaker = i % 2
      const text = speaker === 0 ? 'wearer line ' + i + ' about hiking plans?' : 'other line ' + i + ' about the weekend trip?'
      return new Response(JSON.stringify({ ok: true, text, utterances: [{ speaker, text, confidence: 0.9 }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    const host = new URL(url).host
    if (host === 'api.deepgram.com') {
      const i = chunk++
      const speaker = i % 2
      const text = speaker === 0 ? 'wearer line ' + i + ' about hiking plans?' : 'other line ' + i + ' about the weekend trip?'
      return new Response(JSON.stringify({
        results: { channels: [{ alternatives: [{ transcript: text }] }], utterances: [{ speaker, transcript: text, confidence: 0.9, start: 0.1, end: 2 }] },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (host === 'api.openai.com' || host === 'api.anthropic.com') {
      const raw = JSON.parse(init!.body as string) as { max_tokens?: number; messages: Array<{ role: string; content: string }> }
      const sys = raw.messages.find(m => m.role === 'system')?.content ?? ''
      const user = raw.messages.find(m => m.role === 'user')?.content ?? ''
      const summaryCall = sys.includes('compress an earlier part')
      directCalls.push({ host, maxTokens: raw.max_tokens, system: sys, user })
      const content = summaryCall
        ? '- Me: talked about hiking plans\n- Them: mentioned the weekend trip'
        : '1. Ask about the trail.\n2. Mention snacks.'
      return new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 50, completion_tokens: 20 } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (url.endsWith('/suggest')) {
      const body = JSON.parse(init!.body as string) as Seen
      suggests.push(body)
      const isSummary = typeof body.customPrompt === 'string' && body.customPrompt.includes('compress an earlier part')
      if (isSummary) {
        if (opts.summaryDelayMs) await new Promise(r => setTimeout(r, opts.summaryDelayMs))
        if (opts.summaryFails) { return new Response('nope', { status: 500 }) }
        return new Response(JSON.stringify({ ok: true, suggestions: ['- Me: talked about hiking plans', '- Them: mentioned the weekend trip'] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify({ ok: true, suggestions: ['Ask about the trail.', 'Mention snacks.'] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response('not found', { status: 404 })
  }) as unknown as typeof fetch
  return suggests
}

async function pumpChunk(waitMs = 120) {
  fake.pumpFrames(10, 10_000)
  await settle(waitMs)
}
const isSummary = (s: Seen) => typeof s.customPrompt === 'string' && s.customPrompt.includes('compress an earlier part')

afterEach(async () => {
  if (fake?.micActive()) { fake.invokeTap('glasses'); await vi.waitFor(() => expect(fake.micActive()).toBe(false)) }
  await settle(200)
  document.body.innerHTML = ''; vi.restoreAllMocks(); vi.doUnmock('../src/even') })

vi.setConfig({ testTimeout: 40_000 })
describe('Me-vs-Them context and rolling summary reach the LLM', () => {
  it('sends labeled Me:/Them: recent turns, then a rolling summary once older turns roll off', async () => {
    const suggests = installFetch()
    await bootMocked({ ...BASE })
    fake.invokeTap('glasses')
    await vi.waitFor(() => expect(fake.micActive()).toBe(true))
    for (let i = 0; i < 4; i++) await pumpChunk()
    const early = suggests.filter(s => !isSummary(s))
    expect(early.length).toBeGreaterThan(0)
    expect(early[early.length - 1]!.transcript).toMatch(/Me: wearer line 0/)
    expect(early[early.length - 1]!.transcript).toMatch(/Them \[S2\]: other line 1/)
    expect(suggests.filter(isSummary)).toHaveLength(0)

    for (let i = 0; i < 10; i++) await pumpChunk(i % 3 === 2 ? 3_200 : 120)
    await vi.waitFor(() => expect(suggests.filter(isSummary).length).toBeGreaterThan(0))
    const sum = suggests.filter(isSummary)[0]!
    expect(sum.maxTokens).toBe(160)
    expect(sum.transcript).toMatch(/Older turns:\n(Me:|Them)/)
    await settle(100)
    await pumpChunk()
    await vi.waitFor(() => {
      const later = suggests.filter(s => !isSummary(s))
      expect(later[later.length - 1]!.transcript).toContain('Earlier conversation summary (Me = wearer, Them = other speakers):')
    })
    const later = suggests.filter(s => !isSummary(s))
    const t = later[later.length - 1]!.transcript
    expect(t).toContain('- Them: mentioned the weekend trip')
    expect(t).toMatch(/Recent conversation \(Me = wearer, Them = other speakers\):\n/)
    expect(t).toMatch(/Me: wearer line/)
  })

  it('summary failure is silent: suggestions still flow and glasses show no summary error', async () => {
    const suggests = installFetch({ summaryFails: true })
    await bootMocked({ ...BASE })
    fake.invokeTap('glasses')
    await vi.waitFor(() => expect(fake.micActive()).toBe(true))
    for (let i = 0; i < 14; i++) await pumpChunk(i % 3 === 2 ? 3_200 : 120)
    await vi.waitFor(() => expect(suggests.filter(isSummary).length).toBeGreaterThan(0))
    const normal = suggests.filter(s => !isSummary(s))
    expect(normal.length).toBeGreaterThan(1)
    for (const s of normal) expect(s.transcript).not.toContain('Earlier conversation summary')
    expect(suggests.filter(isSummary).length).toBeGreaterThan(0)
    expect(fake.lastRender()).toMatch(/ask about the trail\./i)
    expect(fake.lastRender()).not.toMatch(/summary/i)
    expect(fake.lastRender()).not.toMatch(/LLM error/)
  })

  it('restarting the mic resets the rolling summary', async () => {
    const suggests = installFetch()
    await bootMocked({ ...BASE })
    fake.invokeTap('glasses')
    await vi.waitFor(() => expect(fake.micActive()).toBe(true))
    for (let i = 0; i < 14; i++) await pumpChunk(i % 3 === 2 ? 3_200 : 120)
    await vi.waitFor(() => expect(suggests.filter(isSummary).length).toBeGreaterThan(0))
    await settle(100)
    fake.invokeTap('glasses') // mic off
    await vi.waitFor(() => expect(fake.micActive()).toBe(false))
    await settle(100)
    const before = suggests.length
    fake.invokeTap('glasses') // mic on again
    await vi.waitFor(() => expect(fake.micActive()).toBe(true))
    for (let i = 0; i < 3; i++) await pumpChunk()
    const fresh = suggests.slice(before).filter(s => !isSummary(s))
    expect(fresh.length).toBeGreaterThan(0)
    for (const s of fresh) expect(s.transcript).not.toContain('Earlier conversation summary')
    expect(fresh[fresh.length - 1]!.transcript).not.toContain('wearer line 0 ')
  })

  it('direct-key mode: the provider receives the rolling summary and recent Me:/Them: turns, summary capped at 160 tokens', async () => {
    installFetch()
    await bootMocked({
      'cue:privacy-agreed:v1': '1',
      'cue:wearer-speaker-id:v1': '0',
      'cue:questions:v1': JSON.stringify({ speakerLabels: true }),
      'cue:direct-keys:v2': JSON.stringify({ deepgramKey: 'dg-test-fixture-key', llmProvider: 'openai', llmKey: 'sk-test-fixture-key' }),
    })
    fake.invokeTap('glasses')
    await vi.waitFor(() => expect(fake.micActive()).toBe(true))
    for (let i = 0; i < 14; i++) await pumpChunk(i % 3 === 2 ? 3_200 : 120)
    await vi.waitFor(() => expect(directCalls.some(c => c.system.includes('compress an earlier part'))).toBe(true))
    expect(directCalls.every(c => c.host === 'api.openai.com')).toBe(true)
    const sums = directCalls.filter(c => c.system.includes('compress an earlier part'))
    expect(sums[0]!.maxTokens).toBe(160)
    expect(sums[0]!.user).toMatch(/Older turns:\n(Me:|Them)/)
    await vi.waitFor(() => {
      const normal = directCalls.filter(c => !c.system.includes('compress an earlier part'))
      expect(normal[normal.length - 1]!.user).toContain('Earlier conversation summary (Me = wearer, Them = other speakers):')
    })
    const normal = directCalls.filter(c => !c.system.includes('compress an earlier part'))
    const last = normal[normal.length - 1]!
    expect(last.maxTokens).toBe(200)
    expect(last.user).toContain('- Them: mentioned the weekend trip')
    expect(last.user).toMatch(/Me: wearer line/)
    expect(last.user).toMatch(/Them \[S2\]: other line/)
  })
})
