import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTransport, secondsToMs } from '../src/transport'
import { parseWords } from '../src/speaker-filter'

const ORIGINAL_FETCH = globalThis.fetch
afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
  vi.restoreAllMocks()
})

describe('secondsToMs', () => {
  it('maps finite pairs and rejects garbage', () => {
    expect(secondsToMs(1.2, 3.4)).toEqual({ startMs: 1200, endMs: 3400 })
    expect(secondsToMs('x', 1)).toEqual({})
    expect(secondsToMs(1, Number.NaN)).toEqual({})
  })
})

describe('Worker transport word parsing', () => {
  it('forwards words[] and respects diarize=0 on the URL', async () => {
    const calls: string[] = []
    globalThis.fetch = vi.fn(async (url: string) => {
      calls.push(url)
      if (url.endsWith('/healthz')) return new Response('ok')
      return Response.json({
        ok: true,
        text: 'hello there',
        diarized: false,
        utterances: [{ speaker: 0, text: 'hello there', start: 0.1, end: 1.2 }],
        words: [
          { punctuated_word: 'hello', start: 0.1, end: 0.5 },
          { word: 'there', start: 0.6, end: 1.2 },
        ],
      })
    }) as unknown as typeof fetch

    const t = createTransport('https://cue-worker.tullaipsu.workers.dev', 'secret')
    const captions: unknown[] = []
    await t.startMicSession(e => captions.push(e), vi.fn(), false)
    t.sendAudioFrame(new Uint8Array(80_000))
    await t.endMicSession()

    expect(calls.some(u => u.includes('/transcribe?diarize=0'))).toBe(true)
    expect(captions).toHaveLength(1)
    const ev = captions[0] as { words?: Array<{ word: string; startMs: number }> }
    expect(ev.words).toEqual([
      { word: 'hello', startMs: 100, endMs: 500 },
      { word: 'there', startMs: 600, endMs: 1200 },
    ])
  })

  it('omits words when the Worker returns none (legacy)', async () => {
    globalThis.fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/healthz')) return new Response('ok')
      return Response.json({ ok: true, text: 'hi', utterances: [{ speaker: 0, text: 'hi' }] })
    }) as unknown as typeof fetch
    const t = createTransport('https://cue-worker.tullaipsu.workers.dev', 'secret')
    const captions: unknown[] = []
    await t.startMicSession(e => captions.push(e), vi.fn(), true)
    t.sendAudioFrame(new Uint8Array(80_000))
    await t.endMicSession()
    expect((captions[0] as { words?: unknown }).words).toBeUndefined()
  })
})

describe('parseWords edge cases', () => {
  it('skips malformed entries and empty arrays', () => {
    expect(parseWords([{ word: 1, start: 0, end: 1 }])).toBeUndefined()
    expect(parseWords([{ word: 'a', start: 0, end: Number.POSITIVE_INFINITY }])).toBeUndefined()
  })
})
