import { describe, expect, it } from 'vitest'
import { compareCaptionLatency, SessionMetrics, type MetricsRecord } from '../src/metrics'

function session(opts: {
  diarized: boolean
  latenciesMs: number[]
}): MetricsRecord {
  const m = new SessionMetrics()
  m.audioMinutes = 1
  m.diarizedMinutes = opts.diarized ? 1 : 0
  for (const ms of opts.latenciesMs) m.stt.add(ms)
  return m.snapshot(0, '', 'trivia')
}

describe('compareCaptionLatency', () => {
  it('reports p50/p95 for labels-on vs labels-off cohorts from mocked streams', () => {
    // Mocked Deepgram-shaped caption latencies: diarize on adds ~200 ms in this fixture.
    const off = session({ diarized: false, latenciesMs: [2600, 2700, 2800, 2900, 3000, 3100, 3200, 4000] })
    const on = session({ diarized: true, latenciesMs: [2800, 2900, 3000, 3100, 3200, 3300, 3400, 4200] })
    const cmp = compareCaptionLatency([off, on])
    expect(cmp.labelsOff).toMatchObject({ sessions: 1, samples: 8, p50Ms: 2900, p95Ms: 4000 })
    expect(cmp.labelsOn).toMatchObject({ sessions: 1, samples: 8, p50Ms: 3100, p95Ms: 4200 })
    // Methodology: SessionMetrics.stt bins caption ack latency (first frame of
    // chunk → display ack). compareCaptionLatency medians per-session p50/p95
    // across cohorts split by diarizedMinutes. Real G2 numbers come from two
    // field runs of the same script with labels on then off (see FIELD_TEST.md).
    expect(cmp.labelsOn.p50Ms! - cmp.labelsOff.p50Ms!).toBe(200)
  })

  it('returns null percentiles when a cohort has no samples', () => {
    const cmp = compareCaptionLatency([session({ diarized: false, latenciesMs: [2500] })])
    expect(cmp.labelsOn).toEqual({ sessions: 0, samples: 0, p50Ms: null, p95Ms: null })
    expect(cmp.labelsOff.samples).toBe(1)
  })
})
